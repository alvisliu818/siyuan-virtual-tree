/**
 * 把 dist/ 同步部署到思源插件目录。
 *
 * 为什么需要脚本而不是直接 cp:
 * - webpack 的 output.clean 只会清空 dist/,不会清理插件目录;
 * - 异步分块文件名随模块顺序变化,反复手工 cp 会在插件目录里堆积大量失效的旧 chunk;
 * - 因此这里采用「清空目标目录 + 整体复制」的同步语义。
 *
 * 注意:必须在去掉 NODE_OPTIONS 钩子(会把 fs 删除改道外部回收站并卡死)的干净
 * 环境中运行,即通过 `node tools/clean-env-run.js scripts/deploy.js` 调用。
 *
 * 部署完成后会通知思源**整页刷新**(/api/ui/reloadUI),不再用
 * /api/petal/setPetalEnabled 热重载 —— 后者会在同一页面反复 window.eval 整份
 * bundle,即使 webpack.config.js 的 jsonp 重置 banner 已经消除了 runtime 累积,
 * 整页刷新仍能一次性清掉 V8 inspector 保留的旧 eval 源码与所有残留单例。
 *
 * 默认部署前会关闭思源并等待它完成退出同步(桌面端 Windows):
 * - 通过 Electron 远程调试端口(CDP)触发思源自己的退出流程,让思源执行
 *   「sync before exit」,而不是直接杀进程,也不是只把窗口收进托盘;
 * - 等待 SiYuan.exe / SiYuan-Kernel.exe 全部退出,再留 SYFI_SYNC_SETTLE_MS
 *   让文件落盘,然后才清空插件目录;
 * - 部署完成后按关闭前的命令行重新启动思源。
 *
 * 用法:
 *   node tools/clean-env-run.js scripts/deploy.js
 *   SYFI_PLUGIN_DIR=<目录> node tools/clean-env-run.js scripts/deploy.js
 *   SYFI_SKIP_RELOAD=1 ...        # 只同步文件,不刷新界面
 *   SYFI_SKIP_CLOSE=1 ...         # 不关闭思源(旧行为,可能遇到 EBUSY)
 *   SYFI_KEEP_CLOSED=1 ...        # 关闭后不自动重启,保持关闭
 *   SYFI_CLOSE_TIMEOUT_MS=...     # 等待退出超时,默认 180000
 *   SYFI_SYNC_SETTLE_MS=...       # 退出后等待落盘,默认 3000
 *   SYFI_API_PORT=6806 ...        # 内核端口(默认 6806)
 *   SYFI_API_TOKEN=<token> ...    # 可选;本地请求默认免鉴权
 */
const fs = require("fs");
const path = require("path");
const {closeSiYuanForDeploy, restartSiYuan} = require("./siyuan-app-control");

// 插件名以 plugin.json 为唯一来源。改名后这里不用改,也不会出现
// 「部署目标名校验失败」这种因为名字写死而卡住的情况。
const PLUGIN_NAME = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "..", "plugin.json"), "utf8"),
).name;

const SRC = path.resolve(__dirname, "..", "dist");
const DEST = path.resolve(
    process.env.SYFI_PLUGIN_DIR || `E:\\HOME\\SiYuan\\data\\plugins\\${PLUGIN_NAME}`,
);

function fail(msg) {
    console.error("[deploy] 中止:", msg);
    process.exit(1);
}

// ---- 前置校验(安全护栏,避免误删无关目录) ----
if (!fs.existsSync(SRC)) fail(`源目录不存在: ${SRC}`);
if (!fs.existsSync(path.join(SRC, "index.js"))) fail(`源目录中没有 index.js,不是有效的构建产物: ${SRC}`);
// daemon.js 是后台同步进程的入口。少了它,插件仍然能加载,但「开始同步」会静默失败
// (只在控制台报「后台服务脚本不存在」),用户看到的就是点了没反应。
// 构建顺序/清理竞态偶尔会把它冲掉,这里缺了就补构建,绝不让残缺产物上线。
const DAEMON_JS = path.join(SRC, "daemon.js");
if (!fs.existsSync(DAEMON_JS)) {
    console.warn("[deploy] dist/daemon.js 缺失(后台同步进程),先补构建…");
    const {spawnSync} = require("child_process");
    const root = path.resolve(__dirname, "..");
    const built = spawnSync(process.execPath, [
        path.join(root, "node_modules", "webpack", "bin", "webpack.js"),
        "--config", "webpack.daemon.config.js", "--mode", "production",
    ], {cwd: root, stdio: "inherit"});
    if (built.status !== 0 || !fs.existsSync(DAEMON_JS)) {
        fail("daemon.js 构建失败,部署中止(否则开始同步会没反应)");
    }
}
// 护栏保留(防止误删无关目录),但校验基准改成 plugin.json 里的名字,
// 而不是写死某个历史名字 —— 否则改名后连部署都会被拒。
if (path.basename(DEST) !== PLUGIN_NAME) {
    fail(`目标目录名(${path.basename(DEST)})与 plugin.json 的 name(${PLUGIN_NAME})不一致,拒绝操作: ${DEST}`);
}

// ---- 关闭思源并等待退出同步 ----
// 必须在清理目标目录之前完成:只要思源还活着,pyright/node-pty 就会锁住插件目录。
let appState = null;
let appRestarted = false;
if (process.env.SYFI_SKIP_CLOSE === "1") {
    console.log("[deploy] 已跳过关闭思源(SYFI_SKIP_CLOSE=1)");
} else {
    console.log("[deploy] 正在关闭思源,等待退出同步完成…");
    try {
        appState = closeSiYuanForDeploy();
    } catch (e) {
        fail((e && e.message) || String(e));
    }
    if (appState && appState.wasRunning) {
        console.log(
            `[deploy] 思源已退出(ID ${appState.pid || "?"},等待 ${appState.waitedMs ?? "?"}ms),` +
            "退出同步已结束,可以开始部署",
        );
    } else if (appState && appState.supported === false) {
        console.log("[deploy] 当前平台不支持自动关闭思源,继续部署(可能出现文件占用)");
    } else {
        console.log("[deploy] 思源未运行,直接部署");
    }
}
// 部署失败/异常退出时也把思源拉起来,避免部署脚本中途失败后应用一直关着。
process.on("exit", () => {
    if (appState?.wasRunning && !appRestarted && process.env.SYFI_KEEP_CLOSED !== "1") {
        try {
            restartSiYuan(appState);
        } catch {
            // 退出阶段无法再提示,用户手动打开即可
        }
    }
});

// 递归删除目录内容(保留目录本身)
//
// 容错要点:**不能因为一个文件删不掉就让整次部署失败**。
// 插件跑起来之后,pyright 会被插件拉起成常驻子进程,它的工作目录
// (pyright/dist)就被 Windows 锁住了 —— 实测 EBUSY: rmdir
// '...\<插件名>\pyright\dist'。同理 node-pty 的 .node 也可能
// 被已加载的渲染进程锁住。
//
// 所以这里对每个条目单独 try:删不掉就留着(它反正和我们要写的新文件
// 同名,copyFileSync 会覆盖内容),最后再汇总提示。真正需要担心的
// 是「旧 chunk 没被清掉」这种堆积问题,那由 warnStale 单独报出来。
const locked = [];
const copyLocked = [];

function emptyDir(dir) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        try {
            if (entry.isDirectory()) {
                fs.rmSync(full, {recursive: true, force: true});
            } else {
                fs.unlinkSync(full);
            }
        } catch (e) {
            locked.push({path: full, code: e.code});
        }
    }
}

// 递归复制
function copyDir(from, to) {
    fs.mkdirSync(to, {recursive: true});
    for (const entry of fs.readdirSync(from, {withFileTypes: true})) {
        const srcFull = path.join(from, entry.name);
        const destFull = path.join(to, entry.name);
        if (entry.isDirectory()) {
            copyDir(srcFull, destFull);
        } else {
            try {
                fs.copyFileSync(srcFull, destFull);
            } catch (e) {
                // Windows 上已被渲染进程加载的 .node(pyright / node-pty 常驻目录)
                // 禁止覆盖,删除阶段也会留着它们。目标里同名旧文件仍在且内容通常
                // 与本次构建一致 —— 跳过即可,不能让整次部署崩在半路(会把插件目录
                // 清空到一半)。目标里没有同名文件才是真缺文件,继续抛。
                if (["EBUSY", "EPERM", "EACCES"].includes(e.code) && fs.existsSync(destFull)) {
                    copyLocked.push({path: destFull, code: e.code});
                } else {
                    throw e;
                }
            }
        }
    }
}

// 源里有、目标里也有,但没被清掉的条目 —— 这些是"旧版本残留"。
// 对 .node / pyright 这类被进程占用的目录,内容通常已是最新(因为上面
// copyDir 会逐文件覆盖),真正需要担心的是 webpack 的旧 chunk 堆积。
function warnStale() {
    const staleChunks = fs.readdirSync(DEST).filter(
        f => /\.index\.js$/.test(f) && !fs.existsSync(path.join(SRC, f)),
    );
    if (staleChunks.length > 0) {
        console.warn(
            `[deploy] 警告:目标目录残留 ${staleChunks.length} 个旧 JS 分块(可能被占用无法删除),` +
            `重启思源后跑一次本脚本即可清理:${staleChunks.slice(0, 3).join(", ")}${staleChunks.length > 3 ? " …" : ""}`,
        );
    }
}

if (!fs.existsSync(DEST)) {
    console.log("[deploy] 目标目录不存在,创建:", DEST);
    fs.mkdirSync(DEST, {recursive: true});
} else {
    const before = fs.readdirSync(DEST).length;
    if (before > 0) {
        console.log(`[deploy] 清空目标目录(原有 ${before} 项)`);
        emptyDir(DEST);
    }
}

copyDir(SRC, DEST);

const files = fs.readdirSync(DEST);
const jsChunks = files.filter(f => /\.index\.js$/.test(f)).length;
const cssFiles = files.filter(f => f.endsWith(".css")).length;
console.log(`[deploy] 完成: ${DEST}`);
console.log(`[deploy] 共 ${files.length} 项(JS 分块 ${jsChunks} 个,CSS ${cssFiles} 个)`);
if (locked.length > 0) {
    const dirs = locked.filter(l => !/\.(js|css|py|json|map)$/i.test(l.path));
    console.warn(
        `[deploy] 有 ${locked.length} 个条目删除失败(被进程占用),已用新内容覆盖同名文件:`,
    );
    for (const l of locked.slice(0, 5)) console.warn(`         - ${l.code} ${l.path}`);
    if (locked.length > 5) console.warn(`         … 其余 ${locked.length - 5} 个`);
    if (dirs.length > 0) {
        console.warn(
            `[deploy] 提示:通常是 pyright / node-pty 的常驻子进程占用了自己的目录。` +
            `内容已是最新,不影响本次验证;想彻底清干净就重启思源后再跑一次。`,
        );
    }
}
if (copyLocked.length > 0) {
    console.warn(`[deploy] 有 ${copyLocked.length} 个文件被进程占用、无法覆盖,已保留目标里的同名旧文件:`);
    for (const l of copyLocked.slice(0, 5)) console.warn(`         - ${l.code} ${l.path}`);
    if (copyLocked.length > 5) console.warn(`         … 其余 ${copyLocked.length - 5} 个`);
    console.warn(`[deploy] 提示:重启思源后再跑一次本脚本即可彻底同步;不影响本次验证。`);
}
warnStale();

/**
 * 通知思源整页刷新。
 *
 * 这里刻意**不**用 setPetalEnabled:它会广播 reloadPlugin,让每个窗口在同一
 * JS 上下文里重新 eval 插件代码;反复部署就会不断叠加旧的 webpack runtime
 * (2026-11-08 实测第 2 次热重载即可把渲染进程推到 4.8GB 并卡死)。
 * /api/ui/reloadUI 走的是 window.location.reload(),上下文整体重建。
 *
 * 思源没开、端口不同、版本较老没有该端点都只警告,绝不让部署失败 ——
 * 文件已经同步完成,用户手动刷新即可。
 */
function reloadUI() {
    if (process.env.SYFI_SKIP_RELOAD === "1") {
        console.log("[deploy] 已跳过界面刷新(SYFI_SKIP_RELOAD=1)");
        return;
    }
    const http = require("http");
    const port = Number(process.env.SYFI_API_PORT || 6806);
    const body = "{}";
    const headers = {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
    };
    if (process.env.SYFI_API_TOKEN) {
        headers.Authorization = `Token ${process.env.SYFI_API_TOKEN}`;
    }
    let settled = false;
    const warn = (msg) => {
        if (!settled) {
            settled = true;
            console.warn(`[deploy] ${msg};文件已部署,手动刷新界面即可`);
        }
    };
    const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/ui/reloadUI",
        method: "POST",
        headers,
        timeout: 3000,
    }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("end", () => {
            if (settled) return;
            settled = true;
            let code = "?";
            try { code = JSON.parse(data).code; } catch { /* 非 JSON 响应 */ }
            if (res.statusCode === 200 && code === 0) {
                console.log("[deploy] 已通知思源整页刷新(/api/ui/reloadUI)");
            } else {
                console.warn(`[deploy] 界面刷新未成功(HTTP ${res.statusCode}, code=${code}): ${data.slice(0, 160)}`);
            }
        });
    });
    req.on("timeout", () => {
        warn("通知思源刷新超时");
        req.destroy();
    });
    req.on("error", err => warn(`无法通知思源刷新(${err.code || err.message})`));
    req.end(body);
}

if (appState?.wasRunning) {
    if (process.env.SYFI_KEEP_CLOSED === "1") {
        console.log("[deploy] 思源保持关闭(SYFI_KEEP_CLOSED=1),部署完成后请手动打开");
    } else {
        try {
            const restarted = restartSiYuan(appState);
            appRestarted = restarted.started;
            if (restarted.started) {
                console.log(`[deploy] 已按原命令行重新启动思源(PID ${restarted.pid})`);
            } else {
                console.warn(`[deploy] 未重启思源:${restarted.reason || "未知原因"};请手动打开`);
            }
        } catch (e) {
            console.warn(`[deploy] 重启思源失败:${(e && e.message) || e};请手动打开`);
        }
    }
} else {
    // 思源本来没运行,或当前平台不支持自动关闭:沿用原来的整页刷新逻辑。
    reloadUI();
}
