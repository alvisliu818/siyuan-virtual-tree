/**
 * 部署前关闭思源,部署后按原命令行重新启动。
 *
 * 为什么要等到进程完全退出:
 * - 思源在正常退出时会执行一次「sync before exit」;直接杀进程会跳过退出同步;
 * - 插件目录里的 pyright / node-pty 常驻子进程会锁住自己的目录,进程不退出
 *   就会在部署时出现 EBUSY;
 * - 思源默认把窗口关闭解释成「最小化到托盘」,单纯 WM_CLOSE 不会退出进程,
 *   所以这里通过 Electron 远程调试端口(CDP)触发窗口的正常退出流程,然后等待
 *   SiYuan.exe / SiYuan-Kernel.exe 全部退出,再留一段落盘时间才返回。
 *
 * 不强制结束进程:超时后抛错并中止部署,由用户手动处理,避免打断退出同步。
 * 只在 Windows 桌面端启用;其他平台返回 skipped。
 */
const {execFileSync} = require("child_process");
const path = require("path");

function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function psSingleQuote(value) {
    return "'" + String(value ?? "").replace(/'/g, "''") + "'";
}

function runPowerShell(script, timeout) {
    // 有些宿主(IDE / agent 运行时)的 PATH 里没有 System32,直接 spawn “powershell.exe”
    // 会报 ENOENT。这里显式用绝对路径,找不到再退回 PATH 查找。
    const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const abs = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const bin = require("fs").existsSync(abs) ? abs : "powershell.exe";
    return execFileSync(
        bin,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {encoding: "utf8", timeout, windowsHide: true},
    ).trim();
}

function parseLastJson(text) {
    const lines = String(text || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        try {
            return JSON.parse(lines[i]);
        } catch {
            // PowerShell 可能混入其他输出,继续往前找 JSON 行
        }
    }
    throw new Error(`无法解析关闭结果:${String(text || "").slice(0, 400)}`);
}

function parseHelperError(error) {
    const stderr = String(error?.stderr || "").trim();
    const stdout = String(error?.stdout || "").trim();
    for (const text of [stderr, stdout]) {
        if (!text) continue;
        try {
            const parsed = JSON.parse(text.split(/\r?\n/).filter(Boolean).pop());
            if (parsed?.error) return parsed.error;
        } catch {
            // 不是 JSON 就继续尝试下一种输出
        }
    }
    return String(error?.message || error);
}

/**
 * 读取思源主进程信息,并解析启动时的调试端口 / 内核端口。
 * 不在这里关窗,避免把「准备」和「等待」混在一起。
 */
function prepareSiYuanClose(timeoutMs) {
    const script = `
$ErrorActionPreference = 'Stop'
$main = Get-CimInstance Win32_Process -Filter "Name='SiYuan.exe'" |
    Where-Object {
        $_.CommandLine -and
        $_.CommandLine -notmatch '--type=' -and
        $_.CommandLine -notmatch 'langserver\\.index\\.js'
    } |
    Select-Object -First 1
if (-not $main) {
    [pscustomobject]@{ status = 'not-running' } | ConvertTo-Json -Compress
    exit 0
}
$debugPort = $null
$kernelPort = $null
if ($main.CommandLine -match '--remote-debugging-port=(\\d+)') { $debugPort = $Matches[1] }
if ($main.CommandLine -match '--port=(\\d+)') { $kernelPort = $Matches[1] }
[pscustomobject]@{
    status = 'ready'
    pid = $main.ProcessId
    executablePath = $main.ExecutablePath
    commandLine = $main.CommandLine
    debugPort = $debugPort
    kernelPort = $kernelPort
} | ConvertTo-Json -Compress
`;
    return parseLastJson(runPowerShell(script, timeoutMs));
}

function waitForSiYuanExit(timeoutMs, settleMs) {
    const script = `
$ErrorActionPreference = 'Stop'
$deadline = (Get-Date).AddMilliseconds(${timeoutMs})
$startedAt = Get-Date
while ($true) {
    $alive = @(Get-Process -Name 'SiYuan', 'SiYuan-Kernel' -ErrorAction SilentlyContinue)
    if ($alive.Count -eq 0) { break }
    if ((Get-Date) -ge $deadline) {
        [pscustomobject]@{
            status = 'timeout'
            alive = $alive.Count
        } | ConvertTo-Json -Compress
        exit 2
    }
    Start-Sleep -Milliseconds 500
}
Start-Sleep -Milliseconds ${settleMs}
[pscustomobject]@{
    status = 'closed'
    waitedMs = [int]((Get-Date) - $startedAt).TotalMilliseconds
} | ConvertTo-Json -Compress
`;
    return parseLastJson(runPowerShell(script, timeoutMs + 30000));
}

/**
 * 关闭思源并等待退出同步完成。返回:
 * {supported, wasRunning, executablePath, commandLine, waitedMs}
 */
function closeSiYuanForDeploy() {
    if (process.platform !== "win32") {
        return {supported: false, wasRunning: false};
    }
    const timeoutMs = positiveInt(process.env.SYFI_CLOSE_TIMEOUT_MS, 180000);
    const settleMs = positiveInt(process.env.SYFI_SYNC_SETTLE_MS, 3000);
    const prepared = prepareSiYuanClose(15000);
    if (prepared.status === "not-running") {
        return {supported: true, wasRunning: false};
    }
    if (prepared.status !== "ready") {
        throw new Error(`无法读取思源进程信息:${prepared.status || "?"}`);
    }
    if (!prepared.debugPort) {
        throw new Error(
            "思源没有启用远程调试端口(--remote-debugging-port),无法触发正常退出同步。" +
            "请用带调试端口的快捷方式启动(项目里的思源主库.vbs 已带 --remote-debugging-port=9221)",
        );
    }

    try {
        execFileSync(
            process.execPath,
            [
                path.join(__dirname, "siyuan-cdp-close.js"),
                String(prepared.debugPort),
                String(prepared.kernelPort || 6806),
            ],
            {encoding: "utf8", timeout: 15000, windowsHide: true},
        );
    } catch (error) {
        throw new Error(`触发思源正常退出失败:${parseHelperError(error)}`);
    }

    const result = waitForSiYuanExit(timeoutMs, settleMs);
    if (result.status === "timeout") {
        throw new Error(
            `等待思源退出超时(仍有 ${result.alive || "?"} 个进程);未部署,避免打断退出同步`,
        );
    }
    if (result.status !== "closed") {
        throw new Error(`未知的关闭状态:${result.status || "?"}`);
    }
    return {
        supported: true,
        wasRunning: true,
        pid: prepared.pid,
        executablePath: prepared.executablePath,
        commandLine: prepared.commandLine,
        waitedMs: result.waitedMs,
    };
}

/**
 * 按关闭前抓到的命令行重新启动思源。使用 Start-Process 保留原来的
 * --workspace / --port / --remote-debugging-port,避免重启后换工作空间。
 */
function restartSiYuan(state) {
    if (!state?.wasRunning || !state.executablePath || !state.commandLine) {
        return {started: false, reason: "没有可用的启动命令"};
    }
    if (process.platform !== "win32") {
        return {started: false, reason: "仅支持 Windows 桌面端自动重启"};
    }
    const executablePath = String(state.executablePath);
    let args = String(state.commandLine);
    if (args.startsWith('"')) {
        const end = args.indexOf('"', 1);
        args = end > 0 ? args.slice(end + 1).trim() : "";
    } else {
        const space = args.indexOf(" ");
        args = space > 0 ? args.slice(space + 1).trim() : "";
    }
    const dir = path.dirname(executablePath);
    const script = `
# 宿主(IDE/WorkBuddy 等 Electron 应用)的终端可能带 ELECTRON_RUN_AS_NODE=1;
# 不清掉的话重启出来的 SiYuan.exe 会按纯 Node 模式秒退，窗口不会出现。
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$p = Start-Process -FilePath ${psSingleQuote(executablePath)} \
    -ArgumentList ${psSingleQuote(args)} \
    -WorkingDirectory ${psSingleQuote(dir)} \
    -PassThru
Write-Output $p.Id
`;
    const out = runPowerShell(script, 20000);
    const pid = Number(String(out).split(/\r?\n/).filter(Boolean).pop());
    if (!Number.isFinite(pid) || pid <= 0) {
        throw new Error(`重启思源后没有拿到进程 ID:${String(out).slice(0, 200)}`);
    }
    return {started: true, pid};
}

module.exports = {closeSiYuanForDeploy, restartSiYuan};
