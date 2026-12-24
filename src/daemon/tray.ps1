param(
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$Token,
    [string]$Icon = "",
    [string]$Exe = "",
    [string]$Workspace = "",
    [int]$DaemonPid = 0,
    [int]$KernelPort = 0,
    [string]$LinkScript = "",
    [string]$Hotkey = "Ctrl+Alt+L",
    [string]$PrefsFile = "",
    [int]$TestDocLinkHealth = 0,
    [int]$TestDocLinkOpen = 0,
    [int]$TestMenuDump = 0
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
$script:kernelToken = ""
$script:notified = New-Object System.Collections.Generic.HashSet[string]
$script:docLinkMissing = @()
$script:docLinkItem = $null
$script:exitItem = $null
$script:baseIcon = $null
$script:badgeIcon = $null
$script:docLinkScanOk = $true
$script:badgeCount = 0
$script:showHotkeyLabels = $true
$script:currentHotkey = ""
$script:currentNewDocHotkey = ""
$script:currentJournalHotkey = ""
$script:currentStopAllHotkey = ""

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
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    public static extern bool SetFocus(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    public event EventHandler HotKey;
    public int HotKeyId = 0;
    public bool Register(uint mods, uint vk) { return RegisterHotKey(this.Handle, 0x5359, mods, vk); }
    public void Unregister() { UnregisterHotKey(this.Handle, 0x5359); }
    public bool Register2(uint mods, uint vk) { return RegisterHotKey(this.Handle, 0x535A, mods, vk); }
    public void Unregister2() { UnregisterHotKey(this.Handle, 0x535A); }
    public bool Register3(uint mods, uint vk) { return RegisterHotKey(this.Handle, 0x535B, mods, vk); }
    public void Unregister3() { UnregisterHotKey(this.Handle, 0x535B); }
    public bool Register4(uint mods, uint vk) { return RegisterHotKey(this.Handle, 0x535C, mods, vk); }
    public void Unregister4() { UnregisterHotKey(this.Handle, 0x535C); }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0312) {
            HotKeyId = m.WParam.ToInt32();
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
    $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = "powershell.exe" }
    Start-Process -FilePath $psExe -ArgumentList $argLine -WindowStyle Hidden | Out-Null
}

# 渲染进程命令信箱：托盘只负责追加一行 JSON，插件轮询后执行（如打开日志流）。
# 文件与 daemon-prefs.json 同目录：data/storage/petal/<插件>/ui-commands.jsonl。
function Get-CommandFile {
    if (-not $PrefsFile) { return "" }
    try {
        $dir = Split-Path -Parent $PrefsFile
        if (-not $dir) { return "" }
        return (Join-Path $dir "ui-commands.jsonl")
    } catch {
        return ""
    }
}

function Send-UiCommand([string]$cmd, [string]$token = "") {
    $file = Get-CommandFile
    if (-not $file) { return }
    try {
        $dir = Split-Path -Parent $file
        if ($dir -and -not (Test-Path -LiteralPath $dir)) {
            [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        }
        # 命令队列只追加一次，渲染进程按持久化游标消费；id 用于幂等，
        # token 保留给同一次点击的额外去重，不再定时重投。
        $obj = @{
            id = [guid]::NewGuid().ToString("N")
            cmd = $cmd
            ts = (Get-Date).ToUniversalTime().ToString("o")
        }
        if ($token) { $obj.token = $token }
        $line = ($obj | ConvertTo-Json -Compress)
        $enc = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::AppendAllText($file, $line + "`r`n", $enc)
    } catch {
    }
}

# 拉起思源 GUI。托盘由 daemon 拉起，继承了 daemon 的 ELECTRON_RUN_AS_NODE=1；
# 不清掉的话 Start-Process 出来的 SiYuan.exe 会按纯 Node 模式跑、立刻退出，
# 既不会冷启动，也不会触发思源单实例「把已有窗口显示出来」的逻辑。
function Start-SiYuanGui {
    if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return $false }
    $nodeMode = [Environment]::GetEnvironmentVariable("ELECTRON_RUN_AS_NODE", "Process")
    try {
        if ($null -ne $nodeMode) {
            [Environment]::SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", $null, "Process")
        }
        # 思源是单实例应用：没在跑时冷启动；已在跑（窗口收进托盘）时，
        # 新实例会把当前工作空间的窗口 show 出来并切到前台。
        if ($Workspace) {
            Start-Process -FilePath $Exe -ArgumentList ('--workspace="{0}"' -f $Workspace) | Out-Null
        } else {
            Start-Process -FilePath $Exe | Out-Null
        }
        return $true
    } catch {
        return $false
    } finally {
        if ($null -ne $nodeMode) {
            [Environment]::SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", $nodeMode, "Process")
        }
    }
}

function Show-SiYuanWindow {
    try {
        $proc = Get-Process -Name SiYuan -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne 0 } |
            Select-Object -First 1
        if (-not $proc) {
            # 思源关闭窗口默认收进托盘：进程还在但所有窗口隐藏（MainWindowHandle=0），
            # 也可能进程已经退出。两种情况都拉起 GUI，由思源单实例逻辑处理。
            Start-SiYuanGui | Out-Null
            return
        }
        $h = [IntPtr]$proc.MainWindowHandle
        if ([SyfeHotKeyWindow]::IsIconic($h)) {
            [SyfeHotKeyWindow]::ShowWindow($h, 9) | Out-Null
        }
        # 先把窗口提到 Z 序顶部（即使前台激活被系统拦下，也先让用户看见）
        [SyfeHotKeyWindow]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, 0x0043) | Out-Null
        # 托盘进程是后台进程，Windows 会拦截 SetForegroundWindow：
        # 先模拟一次 Alt 轻敲，再把「当前线程」挂到前台线程的输入队列，然后才切前台。
        [SyfeHotKeyWindow]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
        [SyfeHotKeyWindow]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
        $fg = [SyfeHotKeyWindow]::GetForegroundWindow()
        $fgThread = [SyfeHotKeyWindow]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
        $curThread = [SyfeHotKeyWindow]::GetCurrentThreadId()
        $attached = $false
        if ($fgThread -ne 0 -and $fgThread -ne $curThread) {
            $attached = [SyfeHotKeyWindow]::AttachThreadInput($curThread, $fgThread, $true)
        }
        try {
            [SyfeHotKeyWindow]::BringWindowToTop($h) | Out-Null
            [SyfeHotKeyWindow]::SwitchToThisWindow($h, $true) | Out-Null
            [SyfeHotKeyWindow]::SetForegroundWindow($h) | Out-Null
            [SyfeHotKeyWindow]::SetFocus($h) | Out-Null
        } finally {
            if ($attached) {
                [SyfeHotKeyWindow]::AttachThreadInput($curThread, $fgThread, $false) | Out-Null
            }
        }
    } catch {
    }
}

function Open-Journals {
    Show-SiYuanWindow
    Send-UiCommand "openJournals"
}

# ===== 文档链接快捷键：可配置 / 可关闭 =====
# 优先级：daemon-prefs.json 的 docLinkHotkey/docLinkHotkeyEnabled > 启动参数 -Hotkey。
# 托盘每 5 秒随健康检查重读一次；在后台服务面板保存后约 5 秒内自动生效，无需重启 daemon。
function Get-DesiredHotkey {
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($p.docLinkHotkeyEnabled -eq $false) { return "" }
            if ($null -ne $p.docLinkHotkey) { return [string]$p.docLinkHotkey }
        } catch {
        }
    }
    return $Hotkey
}

# 新建思源文档快捷键：默认 Ctrl+Alt+Shift+L；prefs 里没有旧字段时也用默认，保证升级后开箱可用。
function Get-DesiredNewDocHotkey {
    $fallback = "Ctrl+Alt+Shift+L"
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($p.newDocHotkeyEnabled -eq $false) { return "" }
            if ($null -ne $p.newDocHotkey) { return ([string]$p.newDocHotkey).Trim() }
            return $fallback
        } catch {
        }
    }
    return $fallback
}

# 日志流快捷键：默认 Ctrl+Alt+J；prefs 里没有旧字段时也用默认，保证升级后开箱可用。
function Get-DesiredJournalHotkey {
    $fallback = "Ctrl+Alt+J"
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($p.journalsHotkeyEnabled -eq $false) { return "" }
            if ($null -ne $p.journalsHotkey) { return ([string]$p.journalsHotkey).Trim() }
            return $fallback
        } catch {
        }
    }
    return $fallback
}

# 停止后台服务快捷键：默认 Ctrl+Alt+Shift+Q；prefs 里没有旧字段时也用默认，保证升级后开箱可用。
function Get-DesiredStopAllHotkey {
    $fallback = "Ctrl+Alt+Shift+Q"
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($p.stopAllHotkeyEnabled -eq $false) { return "" }
            if ($null -ne $p.stopAllHotkey) { return ([string]$p.stopAllHotkey).Trim() }
            return $fallback
        } catch {
        }
    }
    return $fallback
}

function Stop-AllBackgroundServices {
    try {
        Invoke-RestMethod -Uri "$baseUrl/shutdown" -Headers $headers -Method Post -TimeoutSec 3 | Out-Null
    } catch {
    }
    try { $notify.Visible = $false; $notify.Dispose() } catch {
    }
    [System.Windows.Forms.Application]::Exit()
}

function Convert-KeyToVk([string]$key) {
    if (-not $key) { return 0 }
    $k = $key.Trim()
    if ($k.Length -eq 1) {
        $c = $k.ToUpperInvariant()
        if ($c -match '^[A-Z0-9]$') { return [int][char]$c }
        $punct = @{
            ';' = 0xBA; '=' = 0xBB; ',' = 0xBC; '-' = 0xBD; '.' = 0xBE;
            '/' = 0xBF; '`' = 0xC0; '[' = 0xDB; '\' = 0xDC; ']' = 0xDD; "'" = 0xDE
        }
        if ($punct.ContainsKey($k)) { return [int]$punct[$k] }
        return 0
    }
    $named = @{
        "space" = 0x20; "tab" = 0x09; "enter" = 0x0D; "return" = 0x0D;
        "backspace" = 0x08; "escape" = 0x1B; "esc" = 0x1B;
        "delete" = 0x2E; "del" = 0x2E; "insert" = 0x2D;
        "home" = 0x24; "end" = 0x23; "pageup" = 0x21; "pagedown" = 0x22;
        "left" = 0x25; "arrowleft" = 0x25; "up" = 0x26; "arrowup" = 0x26;
        "right" = 0x27; "arrowright" = 0x27; "down" = 0x28; "arrowdown" = 0x28
    }
    $low = $k.ToLowerInvariant()
    if ($named.ContainsKey($low)) { return [int]$named[$low] }
    if ($low -match '^f(\d{1,2})$') {
        $n = [int]$Matches[1]
        if ($n -ge 1 -and $n -le 24) { return 0x70 + $n - 1 }
    }
    return 0
}

# 只接受“至少一个修饰键 + 一个主键”，避免把单个字母注册成全局热键影响打字
function Convert-Hotkey([string]$text) {
    if (-not $text) { return $null }
    $parts = @($text.Split("+") | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
    if ($parts.Count -lt 2) { return $null }
    $mods = 0
    $vk = 0
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $low = $parts[$i].ToLowerInvariant()
        if ($i -lt ($parts.Count - 1)) {
            switch ($low) {
                "ctrl" { $mods = $mods -bor 0x0002 }
                "control" { $mods = $mods -bor 0x0002 }
                "alt" { $mods = $mods -bor 0x0001 }
                "shift" { $mods = $mods -bor 0x0004 }
                "win" { $mods = $mods -bor 0x0008 }
                "meta" { $mods = $mods -bor 0x0008 }
                "super" { $mods = $mods -bor 0x0008 }
                default { return $null }
            }
        } else {
            $vk = Convert-KeyToVk $parts[$i]
            if ($vk -le 0) { return $null }
        }
    }
    if ($mods -eq 0 -or $vk -le 0) { return $null }
    return @{ Mods = $mods; Vk = $vk }
}

# 托盘菜单是否显示快捷键标注：默认显示（prefs 没这个字段也显示）；
# 设置里关闭后只隐藏标注文本，快捷键注册与功能不受影响。
function Get-DesiredShowHotkeyLabels {
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $p.showTrayHotkeys) { return [bool]$p.showTrayHotkeys }
        } catch {
        }
    }
    return $true
}

# 菜单快捷键标注只看「当前配置是否启用」且设置里允许显示：关闭快捷键、勾选「关闭所有快捷键」
# 或关闭「显示快捷键标注」时不显示；打开时即使系统全局注册被占用也保留配置的快捷键标注，
# 避免看起来像功能缺失。
function Update-HotkeyMenuText($item, [string]$label, [string]$text) {
    if ($null -eq $item) { return }
    if ($text -and -not $script:allHotkeysDisabled -and $script:showHotkeyLabels) {
        $item.Text = "$label    $text"
    } else {
        $item.Text = $label
    }
}

function Set-DocLinkHotkey([string]$text) {
    if ($null -eq $script:hotWindow) { return }
    if ($text -eq $script:currentHotkey -and $script:hotkeyRegistered) { return }
    try { $script:hotWindow.Unregister() } catch {
    }
    $script:hotkeyRegistered = $false
    $def = Convert-Hotkey $text
    if ($def) {
        try {
            $script:hotkeyRegistered = [bool]$script:hotWindow.Register([uint32]$def.Mods, [uint32]$def.Vk)
        } catch {
            $script:hotkeyRegistered = $false
        }
    }
    $script:currentHotkey = $text
    Update-HotkeyMenuText $script:linkItem "思源文档链接…" $text
}

function Set-NewDocHotkey([string]$text) {
    if ($null -eq $script:hotWindow) { return }
    if ($text -eq $script:currentNewDocHotkey -and $script:newDocHotkeyRegistered) { return }
    try { $script:hotWindow.Unregister4() } catch {
    }
    $script:newDocHotkeyRegistered = $false
    $def = Convert-Hotkey $text
    if ($def) {
        try {
            $script:newDocHotkeyRegistered = [bool]$script:hotWindow.Register4([uint32]$def.Mods, [uint32]$def.Vk)
        } catch {
            $script:newDocHotkeyRegistered = $false
        }
    }
    $script:currentNewDocHotkey = $text
    Update-HotkeyMenuText $script:newLinkItem "新建思源文档…" $text
}

function Set-JournalHotkey([string]$text) {
    if ($null -eq $script:hotWindow) { return }
    if ($text -eq $script:currentJournalHotkey -and $script:journalHotkeyRegistered) { return }
    try { $script:hotWindow.Unregister2() } catch {
    }
    $script:journalHotkeyRegistered = $false
    $def = Convert-Hotkey $text
    if ($def) {
        try {
            $script:journalHotkeyRegistered = [bool]$script:hotWindow.Register2([uint32]$def.Mods, [uint32]$def.Vk)
        } catch {
            $script:journalHotkeyRegistered = $false
        }
    }
    $script:currentJournalHotkey = $text
    Update-HotkeyMenuText $script:journalItem "打开日志流…" $text
}

function Set-StopAllHotkey([string]$text) {
    if ($null -eq $script:hotWindow) { return }
    if ($text -eq $script:currentStopAllHotkey -and $script:stopAllHotkeyRegistered) { return }
    try { $script:hotWindow.Unregister3() } catch {
    }
    $script:stopAllHotkeyRegistered = $false
    $def = Convert-Hotkey $text
    if ($def) {
        try {
            $script:stopAllHotkeyRegistered = [bool]$script:hotWindow.Register3([uint32]$def.Mods, [uint32]$def.Vk)
        } catch {
            $script:stopAllHotkeyRegistered = $false
        }
    }
    $script:currentStopAllHotkey = $text
    Update-HotkeyMenuText $script:stopAllItem "停止后台服务" $text
}

# 面板/设置里切换「托盘:显示快捷键标注」后无需重启：每轮同步并刷新四个菜单项文案。
function Sync-HotkeyMenuLabels {
    $show = Get-DesiredShowHotkeyLabels
    if ($show -eq $script:showHotkeyLabels) { return }
    $script:showHotkeyLabels = $show
    Update-HotkeyMenuText $script:linkItem "思源文档链接…" $script:currentHotkey
    Update-HotkeyMenuText $script:newLinkItem "新建思源文档…" $script:currentNewDocHotkey
    Update-HotkeyMenuText $script:journalItem "打开日志流…" $script:currentJournalHotkey
    Update-HotkeyMenuText $script:stopAllItem "停止后台服务" $script:currentStopAllHotkey
}

# 托盘「退出托盘（后台继续运行）」是否隐藏：默认隐藏（prefs 没这个字段也隐藏），
# 只有后台服务面板勾选「显示退出托盘」才出现。隐藏后仍可从面板/快捷键停止服务。
function Get-DesiredHideTrayExit {
    if ($PrefsFile -and (Test-Path -LiteralPath $PrefsFile)) {
        try {
            $p = Get-Content -LiteralPath $PrefsFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $p.hideTrayExit) { return [bool]$p.hideTrayExit }
        } catch {
        }
    }
    return $true
}

function Sync-TrayExitVisibility {
    if ($null -eq $script:exitItem) { return }
    $showExit = -not (Get-DesiredHideTrayExit)
    $script:exitItem.Visible = $showExit
    if ($null -ne $script:exitSeparator) { $script:exitSeparator.Visible = $showExit }
}

# 托盘「关闭所有快捷键」开关：临时注销全部全局热键，不改配置；
# 重新启用时按当前 prefs 恢复四个快捷键。定时同步在关闭期间跳过，避免被自动抢回。
function Set-AllHotkeysDisabled([bool]$disabled) {
    $script:allHotkeysDisabled = $disabled
    if ($disabled) {
        Set-DocLinkHotkey ""
        Set-NewDocHotkey ""
        Set-JournalHotkey ""
        Set-StopAllHotkey ""
    } else {
        Set-DocLinkHotkey (Get-DesiredHotkey)
        Set-NewDocHotkey (Get-DesiredNewDocHotkey)
        Set-JournalHotkey (Get-DesiredJournalHotkey)
        Set-StopAllHotkey (Get-DesiredStopAllHotkey)
    }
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

# ===== 文档链接文件失效监测 =====
# 每 60 秒查一次全库：哪些块登记了 custom-syfe-link-paths，属性里写的 .sylink 还在不在。
# 发现失效就弹系统通知，并给托盘图标加一个红点角标；同一条失效只提醒一次
# （已提醒集合落在 doc-link-health.json，重启不重复弹）。
function Get-KernelToken {
    if ($script:kernelToken) { return $script:kernelToken }
    if (-not $KernelPort) { return "" }
    try {
        if ($Workspace) {
            $conf = Join-Path $Workspace "conf\conf.json"
            if (Test-Path -LiteralPath $conf) {
                $j = Get-Content -LiteralPath $conf -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($j.api.token) {
                    $script:kernelToken = [string]$j.api.token
                }
            }
        }
    } catch {
    }
    return $script:kernelToken
}

function Get-DocLinkHealthFile {
    if (-not $PrefsFile) { return "" }
    try {
        $dir = Split-Path -Parent $PrefsFile
        if ($dir) { return (Join-Path $dir "doc-link-health.json") }
    } catch {
    }
    return ""
}

function Load-NotifiedMissing {
    $script:notified = New-Object System.Collections.Generic.HashSet[string]
    $f = Get-DocLinkHealthFile
    if (-not $f -or -not (Test-Path -LiteralPath $f)) { return }
    try {
        $j = Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($k in @($j.missing)) {
            if ($k) { [void]$script:notified.Add([string]$k) }
        }
    } catch {
    }
}

function Save-NotifiedMissing {
    $f = Get-DocLinkHealthFile
    if (-not $f) { return }
    try {
        $obj = @{
            missing = @($script:notified)
            updated = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        }
        $obj | ConvertTo-Json -Compress -Depth 3 | Set-Content -LiteralPath $f -Encoding UTF8
    } catch {
    }
}

function Get-DocLinkMissing {
    $script:docLinkScanOk = $false
    $list = New-Object System.Collections.ArrayList
    $script:docLinkStats = @{ blocks = 0; paths = 0; scannedAt = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss") }
    if (-not $KernelPort) { return , $list }
    $kt = Get-KernelToken
    if (-not $kt) { return , $list }
    $headers2 = @{ "Authorization" = "Token $kt" }
    try {
        $sql = "SELECT id FROM blocks WHERE ial LIKE '%custom-syfe-link-paths%'"
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$KernelPort/api/query/sql" -Headers $headers2 -Method Post `
            -ContentType "application/json" -Body (@{ stmt = $sql } | ConvertTo-Json -Compress) -TimeoutSec 4
        if ($null -eq $resp -or $resp.code -ne 0) { return , $list }
        $script:docLinkScanOk = $true
    } catch {
        return , $list
    }
    foreach ($row in @($resp.data)) {
        $id = [string]$row.id
        if (-not $id) { continue }
        $script:docLinkStats.blocks++
        try {
            $a = Invoke-RestMethod -Uri "http://127.0.0.1:$KernelPort/api/attr/getBlockAttrs" -Headers $headers2 -Method Post `
                -ContentType "application/json" -Body (@{ id = $id } | ConvertTo-Json -Compress) -TimeoutSec 4
            if ($null -eq $a -or $a.code -ne 0) { continue }
            $text = [string]$a.data.'custom-syfe-link-paths'
        } catch {
            continue
        }
        foreach ($p in ($text -split "`r?`n")) {
            $t = $p.Trim()
            if (-not $t) { continue }
            $script:docLinkStats.paths++
            if (-not (Test-Path -LiteralPath $t)) {
                [void]$list.Add([pscustomobject]@{ id = $id; path = $t })
            }
        }
    }
    return , $list
}

# 托盘图标角标：在 32px 底色右上角画一个红圆 + 数字
function New-TrayBadgeIcon([System.Drawing.Icon]$base, [int]$count) {
    try {
        $size = 32
        $bmp = New-Object System.Drawing.Bitmap($size, $size)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.Clear([System.Drawing.Color]::Transparent)
        $g.DrawIcon($base, (New-Object System.Drawing.Rectangle(0, 0, $size, $size)))
        $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(214, 64, 64))
        $g.FillEllipse($brush, 15, 0, 17, 17)
        $font = New-Object System.Drawing.Font("Segoe UI", 8, [System.Drawing.FontStyle]::Bold)
        $text = if ($count -gt 9) { "9+" } else { [string]$count }
        $g.DrawString($text, $font, [System.Drawing.Brushes]::White, 16, 1)
        $g.Dispose()
        return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    } catch {
        return $base
    }
}

# NotifyIcon.Text 上限 63 字符：先保前缀，再把失效角标塞进去
function Get-TrayText([int]$count) {
    $suffix = if ($count -gt 0) { " · ⚠$count 条链接失效" } else { "" }
    $limit = 63
    $base = $trayName
    if ($suffix) {
        if (($base.Length + $suffix.Length) -le $limit) { return ($base + $suffix) }
        $keep = $limit - $suffix.Length
        if ($keep -gt 0 -and $base.Length -gt $keep) {
            $base = $base.Substring(0, $keep - 1) + "…"
        }
    }
    if ($base.Length -gt $limit) { $base = $base.Substring(0, $limit - 1) + "…" }
    return ($base + $suffix)
}

function Update-DocLinkStatus {
    $missing = Get-DocLinkMissing
    if (-not $script:docLinkScanOk) { return }
    $count = @($missing).Count
    $currentKeys = New-Object System.Collections.Generic.HashSet[string]
    foreach ($m in @($missing)) {
        if ($m) { [void]$currentKeys.Add("$($m.id)|$($m.path)") }
    }
    $newKeys = New-Object System.Collections.ArrayList
    foreach ($k in $currentKeys) {
        if (-not $script:notified.Contains($k)) { [void]$newKeys.Add($k) }
    }

    $script:docLinkMissing = @($missing)
    if ($null -ne $script:docLinkItem) {
        if ($count -gt 0) {
            $script:docLinkItem.Text = "文档链接失效：$count 条（打开思源查看清单）"
            $script:docLinkItem.Enabled = $true
        } else {
            $script:docLinkItem.Text = "文档链接：全部正常"
            $script:docLinkItem.Enabled = $false
        }
    }
    if ($null -ne $notify) {
        try {
            if ($count -gt 0) {
                # 数量没变就不重画图标（每次 GetHicon 都会占用一个 GDI 句柄）
                if ($count -ne $script:badgeCount) {
                    $script:badgeIcon = New-TrayBadgeIcon $script:baseIcon $count
                    $notify.Icon = $script:badgeIcon
                    $script:badgeCount = $count
                }
            } elseif ($script:baseIcon -and $script:badgeCount -ne 0) {
                $notify.Icon = $script:baseIcon
                $script:badgeCount = 0
            }
            $notify.Text = Get-TrayText $count
        } catch {
        }
    }

    if ($newKeys.Count -gt 0) {
        $first = @($missing | Select-Object -First 3 | ForEach-Object { Split-Path -Path $_.path -Leaf })
        $detail = ($first -join "、")
        if ($newKeys.Count -gt 3) { $detail += " 等" }
        $tip = "有 $($newKeys.Count) 个 .sylink 链接文件已不存在：$detail。`n在思源命令面板运行「文档链接路径清单」可按状态筛选查看。"
        try {
            if ($null -ne $notify) {
                $notify.ShowBalloonTip(6000, "文档链接文件失效", $tip, [System.Windows.Forms.ToolTipIcon]::Warning)
            }
        } catch {
        }
        $script:notified = $currentKeys
        Save-NotifiedMissing
    } elseif ($script:notified.Count -ne $currentKeys.Count) {
        # 失效项被清理掉（文件又回来了/属性改了），同步一次文件，避免旧记录无限增长
        $script:notified = $currentKeys
        Save-NotifiedMissing
    }
}

$iconObj = [System.Drawing.SystemIcons]::Application
try {
    if ($Icon -and (Test-Path -LiteralPath $Icon)) {
        $bmp = New-Object System.Drawing.Bitmap([string]$Icon)
        $iconObj = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    }
} catch {
}
$script:baseIcon = $iconObj

# 自测入口：只跑一次失效扫描并打印结果，不建托盘（构建验证时用）
if ($TestDocLinkHealth -gt 0) {
    Load-NotifiedMissing
    $m = Get-DocLinkMissing
    $out = @{
        ok = $script:docLinkScanOk
        kernelPort = $KernelPort
        stats = $script:docLinkStats
        count = @($m).Count
        items = @($m)
    }
    $out | ConvertTo-Json -Depth 5 -Compress
    exit 0
}

Load-NotifiedMissing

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

# 托盘「文档链接失效」项:把思源窗口拉到前台,并让渲染进程打开「文档链接路径清单」。
function Open-DocLinkChecklist {
    try {
        $proc = Get-Process -Name SiYuan -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne 0 } |
            Select-Object -First 1
        if ($proc) {
            Show-SiYuanWindow
        } else {
            # 窗口收进托盘(进程在但窗口全隐藏)或思源已退出:拉起 GUI 交给单实例逻辑
            Start-SiYuanGui | Out-Null
        }
        # 只投递一次：命令写入持久化队列，渲染进程等布局就绪后按游标消费；
        # 不再定时重投，关闭清单弹窗后不会被旧命令再次打开。
        $script:docLinkOpenToken = [guid]::NewGuid().ToString("N")
        Send-UiCommand "openDocLinkPanel" $script:docLinkOpenToken
    } catch {
    }
}

# 文档链接失效提醒：有失效时变成可点的警告项，点开思源去看清单
$script:docLinkItem = New-Object System.Windows.Forms.ToolStripMenuItem
$script:docLinkItem.Text = "文档链接：检测中…"
$script:docLinkItem.Enabled = $false
$script:docLinkItem.add_Click({ Open-DocLinkChecklist })
[void]$menu.Items.Add($script:docLinkItem)

# 自测入口：模拟点击「文档链接失效」项（含窗口唤起），
# 等可见窗口出现后再多跑 4 秒观察窗口状态，
# 打印结果退出，不进入托盘消息循环（部署验证用）。
if ($TestDocLinkOpen -gt 0) {
    Open-DocLinkChecklist
    $found = $null
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 100
        $found = Get-Process -Name SiYuan -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne 0 } |
            Select-Object -First 1
        if ($found) {
            $until = (Get-Date).AddSeconds(4)
            while ((Get-Date) -lt $until) {
                [System.Windows.Forms.Application]::DoEvents()
                Start-Sleep -Milliseconds 100
            }
            break
        }
    }
    Write-Output ("visible=" + $(if ($found) { 1 } else { 0 }))
    if ($found) { Write-Output ("pid=" + $found.Id) }
    try { $notify.Visible = $false; $notify.Dispose() } catch {
    }
    exit 0
}

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$script:linkItem = New-Object System.Windows.Forms.ToolStripMenuItem
$script:linkItem.Text = "思源文档链接…"
$script:linkItem.add_Click({ Open-DocLink "existing" })
[void]$menu.Items.Add($script:linkItem)

$script:newLinkItem = New-Object System.Windows.Forms.ToolStripMenuItem
$script:newLinkItem.Text = "新建思源文档…"
$script:newLinkItem.add_Click({ Open-DocLink "new" })
[void]$menu.Items.Add($script:newLinkItem)

$script:journalItem = New-Object System.Windows.Forms.ToolStripMenuItem
$script:journalItem.Text = "打开日志流…"
$script:journalItem.add_Click({ Open-Journals })
[void]$menu.Items.Add($script:journalItem)

# 一键暂停/恢复托盘注册的全部全局快捷键（不改 prefs，仅运行时生效；
# 勾选表示已关闭，再次点击恢复当前 prefs 里的快捷键配置）
$script:allHotkeysItem = New-Object System.Windows.Forms.ToolStripMenuItem
$script:allHotkeysItem.Text = "关闭所有快捷键"
$script:allHotkeysItem.ToolTipText = "暂停托盘注册的全部全局快捷键；取消勾选恢复"
$script:allHotkeysItem.CheckOnClick = $true
$script:allHotkeysItem.add_Click({
    Set-AllHotkeysDisabled ([bool]$script:allHotkeysItem.Checked)
})
[void]$menu.Items.Add($script:allHotkeysItem)

[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))

$openItem = New-Object System.Windows.Forms.ToolStripMenuItem
$openItem.Text = "打开思源"
$openItem.add_Click({ Start-SiYuanGui | Out-Null })
[void]$menu.Items.Add($openItem)

$stopItem = New-Object System.Windows.Forms.ToolStripMenuItem
$stopItem.Text = "停止后台服务"
$stopItem.ToolTipText = "停止本工作空间的后台服务（每个工作空间只有一个）"
$stopItem.add_Click({ Stop-AllBackgroundServices })
[void]$menu.Items.Add($stopItem)
$script:stopAllItem = $stopItem

$script:exitSeparator = New-Object System.Windows.Forms.ToolStripSeparator
$script:exitSeparator.Visible = $false
[void]$menu.Items.Add($script:exitSeparator)

$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem
$exitItem.Text = "退出托盘（后台继续运行）"
$exitItem.Visible = $false
$exitItem.add_Click({
    $notify.Visible = $false
    $notify.Dispose()
    [System.Windows.Forms.Application]::Exit()
})
[void]$menu.Items.Add($exitItem)
$script:exitItem = $exitItem
Sync-TrayExitVisibility

$notify.ContextMenuStrip = $menu
$notify.add_MouseDoubleClick({ Start-SiYuanGui | Out-Null })

# 全局快捷键：默认 Ctrl+Alt+L，可在后台服务面板改成任意组合或关闭；
# 被别的软件占用时静默失败，托盘菜单仍可用。
$script:hotWindow = $null
$script:currentHotkey = ""
$script:hotkeyRegistered = $false
$script:currentNewDocHotkey = ""
$script:newDocHotkeyRegistered = $false
$script:currentJournalHotkey = ""
$script:journalHotkeyRegistered = $false
$script:currentStopAllHotkey = ""
$script:stopAllHotkeyRegistered = $false
$script:allHotkeysDisabled = $false
$script:showHotkeyLabels = Get-DesiredShowHotkeyLabels
try {
    $script:hotWindow = New-Object SyfeHotKeyWindow
    $script:hotWindow.ShowInTaskbar = $false
    $script:hotWindow.FormBorderStyle = "None"
    $script:hotWindow.WindowState = "Minimized"
    $script:hotWindow.Opacity = 0
    [void]$script:hotWindow.Handle
    $script:hotWindow.add_HotKey({
        if ($script:hotWindow.HotKeyId -eq 0x535A) {
            Open-Journals
        } elseif ($script:hotWindow.HotKeyId -eq 0x535B) {
            Stop-AllBackgroundServices
        } elseif ($script:hotWindow.HotKeyId -eq 0x535C) {
            Open-DocLink "new"
        } else {
            Open-DocLink "existing"
        }
    })
    Set-DocLinkHotkey (Get-DesiredHotkey)
    Set-NewDocHotkey (Get-DesiredNewDocHotkey)
    Set-JournalHotkey (Get-DesiredJournalHotkey)
    Set-StopAllHotkey (Get-DesiredStopAllHotkey)
} catch {
}

# 自测入口：初始化快捷键后按当前 prefs 打印菜单项可见性/文本后直接退出（部署验证用，不进消息循环）
if ($TestMenuDump -gt 0) {
    foreach ($it in $menu.Items) {
        if ($it -is [System.Windows.Forms.ToolStripSeparator]) {
            Write-Output "item separator"
            continue
        }
        # 菜单未弹出时 Visible 恒为 false，用 Available 判定「是否进菜单」
        $vis = if ($it.Available) { 1 } else { 0 }
        Write-Output ("item available=$vis visible=" + $(if ($it.Visible) { 1 } else { 0 }) + " text=" + $it.Text)
    }
    try { $notify.Visible = $false; $notify.Dispose() } catch {
    }
    exit 0
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({
    # 后台服务面板保存后无需重启：每轮健康检查顺带同步快捷键设置
    if (-not $script:allHotkeysDisabled) {
        $desiredHotkey = Get-DesiredHotkey
        if ($desiredHotkey -ne $script:currentHotkey -or (-not $script:hotkeyRegistered -and $desiredHotkey)) {
            Set-DocLinkHotkey $desiredHotkey
        }
        $desiredNewDocHotkey = Get-DesiredNewDocHotkey
        if ($desiredNewDocHotkey -ne $script:currentNewDocHotkey -or (-not $script:newDocHotkeyRegistered -and $desiredNewDocHotkey)) {
            Set-NewDocHotkey $desiredNewDocHotkey
        }
        $desiredJournalHotkey = Get-DesiredJournalHotkey
        if ($desiredJournalHotkey -ne $script:currentJournalHotkey -or (-not $script:journalHotkeyRegistered -and $desiredJournalHotkey)) {
            Set-JournalHotkey $desiredJournalHotkey
        }
        $desiredStopAllHotkey = Get-DesiredStopAllHotkey
        if ($desiredStopAllHotkey -ne $script:currentStopAllHotkey -or (-not $script:stopAllHotkeyRegistered -and $desiredStopAllHotkey)) {
            Set-StopAllHotkey $desiredStopAllHotkey
        }
    }
    # 面板/设置勾选变化后无需重启托盘：每轮同步「退出托盘（后台继续运行）」与快捷键标注显示
    Sync-HotkeyMenuLabels
    Sync-TrayExitVisibility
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

# 文档链接失效扫描：启动 5 秒后先跑一轮，之后每 60 秒一轮
$docTimer = New-Object System.Windows.Forms.Timer
$docTimer.Interval = 5000
$docTimer.add_Tick({
    if ($docTimer.Interval -ne 60000) { $docTimer.Interval = 60000 }
    try { Update-DocLinkStatus } catch {
    }
})
$docTimer.Start()

[System.Windows.Forms.Application]::Run()
