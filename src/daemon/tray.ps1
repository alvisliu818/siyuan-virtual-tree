param(
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$Token,
    [string]$Icon = "",
    [string]$Exe = "",
    [string]$Workspace = "",
    [int]$DaemonPid = 0,
    [int]$KernelPort = 0,
    [string]$LinkScript = "",
    [string]$Hotkey = "Ctrl+Alt+L"
)

# 虚拟文档树 · 后台服务托盘
# 由 daemon.js 用 powershell -File 拉起；每 5 秒探一次 /health，连续 3 次失败就退出。
# 只依赖 Windows 自带的 WinForms，不引入任何第三方组件。

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$baseUrl = "http://127.0.0.1:$Port"
$headers = @{ "x-syfe-token" = $Token }
$script:misses = 0

# ===== 思源文档链接：全局快捷键 + 子进程命令窗口 =====
# 托盘注册一个隐藏窗口收 WM_HOTKEY；命令窗口由 tray-doc-link.ps1 单独进程承载，
# 这样开关窗口不影响托盘常驻。
Add-Type -TypeDefinition @'
using System;
using System.Windows.Forms;
using System.Runtime.InteropServices;
public class SyfeHotKeyWindow : Form {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    public event EventHandler HotKey;
    public bool Register(uint mods, uint vk) { return RegisterHotKey(this.Handle, 0x5359, mods, vk); }
    public void Unregister() { UnregisterHotKey(this.Handle, 0x5359); }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0312) {
            EventHandler h = HotKey;
            if (h != null) h(this, EventArgs.Empty);
        }
        base.WndProc(ref m);
    }
}
'@ -ReferencedAssemblies System.Windows.Forms

function Open-DocLink([string]$mode) {
    if (-not $LinkScript -or -not (Test-Path -LiteralPath $LinkScript)) {
        [System.Windows.Forms.MessageBox]::Show("找不到 tray-doc-link.ps1，请重新构建插件后再试。", "思源文档链接") | Out-Null
        return
    }
    $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -KernelPort {1} -Mode {2}' -f $LinkScript, $KernelPort, $mode
    if ($Workspace) { $argLine += (' -Workspace "{0}"' -f $Workspace) }
    if ($Exe) { $argLine += (' -Exe "{0}"' -f $Exe) }
    if ($Icon) { $argLine += (' -Icon "{0}"' -f $Icon) }
    Start-Process -FilePath "powershell.exe" -ArgumentList $argLine -WindowStyle Hidden | Out-Null
}

function Get-Health {
    try {
        return Invoke-RestMethod -Uri "$baseUrl/health" -Headers $headers -TimeoutSec 3
    } catch {
        return $null
    }
}

function Format-Uptime([double]$ms) {
    if ($ms -lt 0) { return "未知" }
    $ts = [TimeSpan]::FromMilliseconds($ms)
    if ($ts.TotalHours -ge 1) { return "{0:0}小时{1:0}分" -f [Math]::Floor($ts.TotalHours), $ts.Minutes }
    if ($ts.TotalMinutes -ge 1) { return "{0:0}分{1:0}秒" -f [Math]::Floor($ts.TotalMinutes), $ts.Seconds }
    return "{0:0}秒" -f $ts.TotalSeconds
}

$iconObj = [System.Drawing.SystemIcons]::Application
try {
    if ($Icon -and (Test-Path -LiteralPath $Icon)) {
        $bmp = New-Object System.Drawing.Bitmap([string]$Icon)
        $iconObj = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    }
} catch {
}

# 托盘名带上工作空间目录名,多开工作空间时能一眼区分。
# NotifyIcon.Text 上限 63 个字符,超长时截断工作空间名而不是丢掉整个人工可读前缀。
$workspaceName = ""
try {
    if ($Workspace) {
        $ws = ($Workspace.Trim() -replace "[\\/]+$", "")
        if ($ws) {
            $workspaceName = [System.IO.Path]::GetFileName($ws)
            if (-not $workspaceName) { $workspaceName = $ws }
        }
    }
} catch {
    $workspaceName = ""
}
$trayName = "虚拟文档树 · 后台服务"
if ($workspaceName) {
    $trayName = "$trayName · $workspaceName"
}
if ($trayName.Length -gt 63) {
    $trayName = $trayName.Substring(0, 62) + "…"
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $iconObj
$notify.Text = $trayName
$notify.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem
$statusItem.Text = "状态：检测中…"
$statusItem.Enabled = $false
[void]$menu.Items.Add($statusItem)

$detailItem = New-Object System.Windows.Forms.ToolStripMenuItem
$detailItem.Text = "端口 / 版本：—"
$detailItem.Enabled = $false
[void]$menu.Items.Add($detailItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$linkItem = New-Object System.Windows.Forms.ToolStripMenuItem
$linkText = "思源文档链接…"
if ($Hotkey) { $linkText = "$linkText    $Hotkey" }
$linkItem.Text = $linkText
$linkItem.add_Click({ Open-DocLink "existing" })
[void]$menu.Items.Add($linkItem)

$newLinkItem = New-Object System.Windows.Forms.ToolStripMenuItem
$newLinkItem.Text = "新建思源文档…"
$newLinkItem.add_Click({ Open-DocLink "new" })
[void]$menu.Items.Add($newLinkItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$openItem = New-Object System.Windows.Forms.ToolStripMenuItem
$openItem.Text = "打开思源"
$openItem.add_Click({
    if ($Exe -and (Test-Path -LiteralPath $Exe)) {
        # 思源是单实例应用：已经在跑时再启动会把窗口拉到前台
        Start-Process -FilePath $Exe | Out-Null
    }
})
[void]$menu.Items.Add($openItem)

$stopItem = New-Object System.Windows.Forms.ToolStripMenuItem
$stopItem.Text = "停止后台服务"
$stopItem.add_Click({
    try {
        Invoke-RestMethod -Uri "$baseUrl/shutdown" -Headers $headers -Method Post -TimeoutSec 3 | Out-Null
    } catch {
    }
    $notify.Visible = $false
    $notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($stopItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem
$exitItem.Text = "退出托盘（后台继续运行）"
$exitItem.add_Click({
    $notify.Visible = $false
    $notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($exitItem)

$notify.ContextMenuStrip = $menu
$notify.add_MouseDoubleClick({
    if ($Exe -and (Test-Path -LiteralPath $Exe)) {
        Start-Process -FilePath $Exe | Out-Null
    }
})

# 全局快捷键：默认 Ctrl+Alt+L 打开「链接已有文档」；被别的软件占用时静默失败，托盘菜单仍可用
$script:hotMods = 0
$script:hotVk = 0
if ($Hotkey) {
    foreach ($part in $Hotkey.Split("+")) {
        $key = $part.Trim()
        switch ($key.ToLower()) {
            "ctrl" { $script:hotMods = $script:hotMods -bor 0x0002 }
            "control" { $script:hotMods = $script:hotMods -bor 0x0002 }
            "alt" { $script:hotMods = $script:hotMods -bor 0x0001 }
            "shift" { $script:hotMods = $script:hotMods -bor 0x0004 }
            "win" { $script:hotMods = $script:hotMods -bor 0x0008 }
            default {
                if ($key.Length -eq 1) {
                    $script:hotVk = [int][char]($key.ToUpper())
                } elseif ($key -match "^F(\d{1,2})$") {
                    $script:hotVk = 0x70 + [int]$Matches[1] - 1
                }
            }
        }
    }
}
$hotWindow = $null
if ($script:hotVk -gt 0) {
    try {
        $hotWindow = New-Object SyfeHotKeyWindow
        $hotWindow.ShowInTaskbar = $false
        $hotWindow.FormBorderStyle = "None"
        $hotWindow.WindowState = "Minimized"
        $hotWindow.Opacity = 0
        [void]$hotWindow.Handle
        $hotWindow.add_HotKey({ Open-DocLink "existing" })
        [void]$hotWindow.Register([uint32]$script:hotMods, [uint32]$script:hotVk)
    } catch {
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
    $h = Get-Health
    if ($null -eq $h) {
        # 先看 daemon 进程还在不在：大索引/OCR 期间 /health 可能短暂超时，
        # 只要进程还在就继续等（最多 2 分钟），进程没了才真正退出托盘。
        $alive = $true
        if ($DaemonPid -gt 0) {
            $alive = $null -ne (Get-Process -Id $DaemonPid -ErrorAction SilentlyContinue)
        }
        if (-not $alive) {
            $notify.Visible = $false
            $notify.Dispose()
            [System.Windows.Forms.Application]::Exit()
            return
        }
        $script:misses++
        if ($script:misses -ge 24) {
            $notify.Visible = $false
            $notify.Dispose()
            [System.Windows.Forms.Application]::Exit()
            return
        }
        $statusItem.Text = "状态：后台忙（$($script:misses)/24）"
        return
    }
    $script:misses = 0
    # 启动/恢复健康时不弹气泡通知:托盘图标本身已表示"在跑",
    # 每次开机弹一次"后台服务已就绪"属于打扰(用户 2026-12-11 明确要求)。
    $statusItem.Text = "状态：运行中 · 已运行 $(Format-Uptime $h.uptimeMs)"
    $ocrText = if ($h.ocr.warm) { "OCR 已预热" } else { "OCR 未预热" }
    $detailItem.Text = "端口 $($h.port) · $($h.version) · $ocrText · 索引 $($h.index.cached) 篇"
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
