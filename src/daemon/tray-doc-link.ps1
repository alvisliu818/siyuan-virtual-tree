param(
    [Parameter(Mandatory = $true)][int]$KernelPort,
    [string]$Workspace = "",
    [string]$Exe = "",
    [string]$Icon = "",
    [ValidateSet("existing", "new")][string]$Mode = "existing",
    [string]$TestDocId = "",
    [string]$TestNewTitle = "",
    [string]$TestLauncher = "",
    [string]$Snapshot = ""
)

# 思源文档链接 · 小命令窗口
# 由 tray.ps1（托盘/全局快捷键）拉起，也可单独运行：
#   powershell -File tray-doc-link.ps1 -KernelPort 6806 -Workspace E:\HOME\SiYuan -Mode existing
# 选一个已有文档，或新建一个，然后生成 .syfe 链接文件放进剪贴板，
# 到资源管理器/其他软件的文件夹里 Ctrl+V 就能粘贴出一个指向思源的链接文件。
# 双击这个文件会打开对应文档，同时把「文件被粘贴到的位置」记进块属性。

$ErrorActionPreference = "Stop"
$script:traceFile = Join-Path $env:TEMP "syfe-doc-link.log"
function Trace([string]$m) {
    if ($env:SYFE_LINK_TRACE -ne "1") { return }
    try {
        [System.IO.File]::AppendAllText($script:traceFile, ((Get-Date).ToString("HH:mm:ss.fff") + " " + $m + "`r`n"))
    } catch {
    }
}
Trace "start pid=$PID mode=$Mode kernel=$KernelPort"

# ===== .syfe 启动器源码（双击时把文件位置写回块属性） =====
# 为什么不用 .url：协议处理器只收到 siyuan://blocks/<id>，Windows 不会把被双击
# 文件的路径传给它，位置信息在 rundll32 那一跳就丢了。换成自有扩展名后，
# 注册表命令里的 %1 就是文件的完整路径，启动器同时拿到「文档 id」和「粘贴位置」。
# 启动器必须是 GUI 子系统（winexe）才会双击无黑窗，所以这里用 csc 编译成 exe，
# 产物缓存在 %LOCALAPPDATA%\SyfeDocLink，源码哈希变化才重编译。
$script:launcherSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

internal static class SyfeOpen
{
    private static string Esc(string s)
    {
        if (s == null) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c == '\\') b.Append("\\\\");
            else if (c == '"') b.Append("\\\"");
            else if (c == '\r') b.Append("\\r");
            else if (c == '\n') b.Append("\\n");
            else if (c == '\t') b.Append("\\t");
            else b.Append(c);
        }
        return b.ToString();
    }

    [STAThread]
    private static void Main(string[] args)
    {
        try
        {
            if (args.Length < 1) return;
            string file = args[0];
            if (!File.Exists(file)) return;
            string text = File.ReadAllText(file, Encoding.UTF8);
            string docId = null;
            Match m = Regex.Match(text, "siyuan://blocks/([0-9A-Za-z\\-]+)");
            if (m.Success) docId = m.Groups[1].Value;
            if (docId == null)
            {
                Match m2 = Regex.Match(text, "docId\\s*=\\s*([0-9A-Za-z\\-]+)");
                if (m2.Success) docId = m2.Groups[1].Value;
            }
            string dir = Path.GetDirectoryName(file);
            long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            try
            {
                string logDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "SyfeDocLink");
                Directory.CreateDirectory(logDir);
                string line = "{\"docId\":\"" + Esc(docId) + "\",\"path\":\"" + Esc(file)
                    + "\",\"dir\":\"" + Esc(dir) + "\",\"title\":\"" + Esc(Path.GetFileNameWithoutExtension(file))
                    + "\",\"ts\":" + ts.ToString() + "}";
                File.AppendAllText(Path.Combine(logDir, "placements.jsonl"), line + "\r\n", new UTF8Encoding(false));
            }
            catch
            {
            }
            if (docId != null && Environment.GetEnvironmentVariable("SYFE_LINK_DRY") != "1")
            {
                Process.Start(new ProcessStartInfo("siyuan://blocks/" + docId) { UseShellExecute = true });
            }
        }
        catch
        {
        }
    }
}
'@

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Trace "assemblies loaded"

$script:kernelBase = "http://127.0.0.1:$KernelPort"
$script:headers = @{}
$script:kernelReady = $false

function Initialize-Kernel {
    if (-not $Workspace) { return }
    $conf = Join-Path $Workspace "conf\conf.json"
    if (-not (Test-Path -LiteralPath $conf)) { return }
    try {
        $j = Get-Content -LiteralPath $conf -Raw -Encoding UTF8 | ConvertFrom-Json
        $token = [string]$j.api.token
        if ($token) { $script:headers["Authorization"] = "Token $token" }
        $script:kernelReady = $true
    } catch {
    }
}

function Invoke-Kernel([string]$api, $payload) {
    $json = $payload | ConvertTo-Json -Depth 8 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    return Invoke-RestMethod -Uri ($script:kernelBase + $api) -Method Post -Headers $script:headers `
        -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 15
}

function ConvertTo-SafeName([string]$name) {
    $safe = [string]$name
    foreach ($ch in [System.IO.Path]::GetInvalidFileNameChars()) {
        $safe = $safe.Replace([string]$ch, "_")
    }
    $safe = $safe.Trim().TrimEnd(".")
    if (-not $safe) { $safe = "思源文档" }
    if ($safe.Length -gt 80) { $safe = $safe.Substring(0, 80) }
    return $safe
}

function Get-SyfeLinkDir {
    $dir = Join-Path $env:LOCALAPPDATA "SyfeDocLink"
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    return $dir
}

# 编译（或复用缓存的）.syfe 打开器。返回 exe 路径；失败返回空串。
function Get-SyfeLauncher {
    $dir = Get-SyfeLinkDir
    $exe = Join-Path $dir "syfe-open.exe"
    $stamp = Join-Path $dir "syfe-open.sha"
    $hash = [System.BitConverter]::ToString(
        [System.Security.Cryptography.SHA256]::Create().ComputeHash(
            [System.Text.Encoding]::UTF8.GetBytes($script:launcherSource)))
    if ((Test-Path -LiteralPath $exe) -and (Test-Path -LiteralPath $stamp)) {
        try {
            if (([System.IO.File]::ReadAllText($stamp).Trim()) -eq $hash) { return $exe }
        } catch {
        }
    }
    $csc = $null
    foreach ($p in @(
        (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
        (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe"))) {
        if (Test-Path -LiteralPath $p) { $csc = $p; break }
    }
    if (-not $csc) { return "" }
    $cs = Join-Path $dir "syfe-open.cs"
    [System.IO.File]::WriteAllText($cs, $script:launcherSource, (New-Object System.Text.UTF8Encoding($false)))
    try {
        & $csc /nologo /target:winexe "/out:$exe" $cs 2>&1 | Out-Null
    } catch {
        return ""
    }
    if (-not (Test-Path -LiteralPath $exe)) { return "" }
    [System.IO.File]::WriteAllText($stamp, $hash, (New-Object System.Text.UTF8Encoding($false)))
    return $exe
}

# 读注册表键值；键或值不存在返回空串，避免 Get-Item 抛错打断流程
function Get-RegValue([string]$key, [string]$name) {
    try {
        $k = Get-Item -LiteralPath $key -ErrorAction Stop
        return [string]$k.GetValue($name, "")
    } catch {
        return ""
    }
}

function Set-RegValue([string]$key, [string]$name, [string]$value) {
    if (-not (Test-Path -LiteralPath $key)) {
        New-Item -Path $key -Force | Out-Null
    }
    Set-Item -LiteralPath $key -Value $value -ErrorAction Stop
    return $true
}

# 文件关联只写 HKCU，不需要管理员，也不污染系统 HKLM。
# 值没变就不写、也不通知 Shell，避免每次生成链接都刷新一遍资源管理器图标。
function Ensure-SyfeAssociation([string]$launcher) {
    if (-not $launcher) { return $false }
    try {
        $classes = "HKCU:\Software\Classes"
        $ext = Join-Path $classes ".syfe"
        $prog = Join-Path $classes "SyfeDocLink"
        $iconKey = Join-Path $prog "DefaultIcon"
        $cmdKey = Join-Path $prog "shell\open\command"
        if ($Exe -and (Test-Path -LiteralPath $Exe)) {
            $iconValue = '"{0}",0' -f $Exe
        } else {
            $iconValue = '"{0}",0' -f $launcher
        }
        $cmdValue = '"{0}" "%1"' -f $launcher

        $changed = $false
        if ((Get-RegValue $ext "") -ne "SyfeDocLink") { Set-RegValue $ext "" "SyfeDocLink" | Out-Null; $changed = $true }
        if ((Get-RegValue $prog "") -ne "思源文档链接") { Set-RegValue $prog "" "思源文档链接" | Out-Null; $changed = $true }
        if ((Get-RegValue $iconKey "") -ne $iconValue) { Set-RegValue $iconKey "" $iconValue | Out-Null; $changed = $true }
        if ((Get-RegValue $cmdKey "") -ne $cmdValue) { Set-RegValue $cmdKey "" $cmdValue | Out-Null; $changed = $true }
        if ($changed) { Update-ShellAssociations }
        return $true
    } catch {
        return $false
    }
}

# 关联改完通知 shell 立即生效（不然图标/打开方式要等下一次登录才刷新）
function Update-ShellAssociations {
    try {
        if (-not ("Syfe.ShellNotify" -as [type])) {
            Add-Type -Namespace Syfe -Name ShellNotify -MemberDefinition @'
[DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
public static extern void SHChangeNotify(int wEventId, int uFlags, IntPtr dwItem1, IntPtr dwItem2);
'@
        }
        [Syfe.ShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
    } catch {
    }
}

# 生成 .url（Internet 快捷方式）：关联注册失败时的回退形态，双击走 siyuan:// 协议
function New-LinkFile([string]$docId, [string]$title) {
    $dir = Join-Path $env:TEMP "syfe-doc-links"
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $file = Join-Path $dir ((ConvertTo-SafeName $title) + ".url")
    $lines = @("[InternetShortcut]", "URL=siyuan://blocks/$docId")
    if ($Exe) {
        $lines += "IconFile=$Exe"
        $lines += "IconIndex=0"
    }
    # .url 是 INI：内容保持 ASCII/UTF-8 无 BOM，避免资源管理器把 BOM 当键名
    [System.IO.File]::WriteAllText($file, (($lines -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
    return $file
}

# 生成 .syfe：双击时由 syfe-open.exe 记录「文件所在目录」，再打开思源
function New-SyfeLinkFile([string]$docId, [string]$title) {
    $dir = Join-Path $env:TEMP "syfe-doc-links"
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $file = Join-Path $dir ((ConvertTo-SafeName $title) + ".syfe")
    $lines = @(
        "[SyfeLink]",
        "docId=$docId",
        "title=$title",
        "url=siyuan://blocks/$docId",
        ("created=" + [DateTimeOffset]::Now.ToUnixTimeMilliseconds())
    )
    [System.IO.File]::WriteAllText($file, (($lines -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
    return $file
}

function Copy-FileToClipboard([string]$file) {
    try {
        Set-Clipboard -Path $file
    } catch {
        # 剪贴板偶尔被别的程序占用，等一拍再试一次
        Start-Sleep -Milliseconds 250
        Set-Clipboard -Path $file
    }
}

function Copy-LinkToClipboard([string]$docId, [string]$title) {
    $launcher = Get-SyfeLauncher
    if ($launcher -and (Ensure-SyfeAssociation $launcher)) {
        $file = New-SyfeLinkFile $docId $title
        Copy-FileToClipboard $file
        return $file
    }
    # 没有 csc / 注册表被锁：退回 .url，至少双击还能打开（只是记不到粘贴位置）
    $file = New-LinkFile $docId $title
    Copy-FileToClipboard $file
    return $file
}

# ===== 自测模式：只编译启动器 + 注册关联，不开窗口，不依赖内核 =====
if ($TestLauncher) {
    $launcher = Get-SyfeLauncher
    $ok = Ensure-SyfeAssociation $launcher
    if ($ok) { Update-ShellAssociations }
    Write-Output ("launcher=" + $launcher)
    Write-Output ("association=" + $ok)
    exit 0
}

# ===== 自测模式：只生成并复制，不开窗口 =====
if ($TestDocId) {
    Initialize-Kernel
    $title = "思源文档"
    try {
        $r = Invoke-Kernel "/api/query/sql" @{stmt = "SELECT content FROM blocks WHERE id='$TestDocId' LIMIT 1"}
        if (@($r.data).Count -gt 0) { $title = [string]@($r.data)[0].content }
    } catch {
    }
    $f = Copy-LinkToClipboard $TestDocId $title
    Write-Output $f
    exit 0
}

# ===== 自测模式：新建一个文档并复制链接，不开窗口 =====
if ($TestNewTitle) {
    Initialize-Kernel
    $r = Invoke-Kernel "/api/notebook/lsNotebooks" @{}
    $nb = $null
    foreach ($n in @($r.data.notebooks)) {
        if (-not $n.closed) { $nb = $n; break }
    }
    if (-not $nb) { Write-Output "no notebook"; exit 2 }
    $r2 = Invoke-Kernel "/api/filetree/createDocWithMd" @{notebook = [string]$nb.id; path = ("/" + $TestNewTitle); markdown = ""}
    if ($r2.code -ne 0) { Write-Output ("create failed: " + [string]$r2.msg); exit 3 }
    $f = Copy-LinkToClipboard ([string]$r2.data) $TestNewTitle
    Write-Output ([string]$r2.data)
    Write-Output $f
    exit 0
}

[System.Windows.Forms.Application]::EnableVisualStyles()
Trace "visual styles"

$form = New-Object System.Windows.Forms.Form
$form.Text = "思源文档链接"
$form.Size = New-Object System.Drawing.Size(660, 540)
$form.MinimumSize = New-Object System.Drawing.Size(560, 420)
$form.StartPosition = "CenterScreen"
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9)
try {
    if ($Icon -and (Test-Path -LiteralPath $Icon)) {
        $bmp = New-Object System.Drawing.Bitmap($Icon)
        $form.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    }
} catch {
}

$tabs = New-Object System.Windows.Forms.TabControl
$tabs.Dock = "Fill"
$form.Controls.Add($tabs)

$tabExisting = New-Object System.Windows.Forms.TabPage
$tabExisting.Text = "链接已有文档"
$tabExisting.Padding = New-Object System.Windows.Forms.Padding(10)
$tabs.Controls.Add($tabExisting)

$lv = New-Object System.Windows.Forms.ListView
$lv.Dock = "Fill"
$lv.View = "Details"
$lv.FullRowSelect = $true
$lv.HideSelection = $false
$lv.MultiSelect = $false
$lv.HeaderStyle = "Nonclickable"
[void]$lv.Columns.Add("标题", 300)
[void]$lv.Columns.Add("路径", 300)
$tabExisting.Controls.Add($lv)

$txtSearch = New-Object System.Windows.Forms.TextBox
$txtSearch.Dock = "Top"
$txtSearch.Height = 30
$tabExisting.Controls.Add($txtSearch)

$tabNew = New-Object System.Windows.Forms.TabPage
$tabNew.Text = "新建文档"
$tabNew.Padding = New-Object System.Windows.Forms.Padding(10)
$tabs.Controls.Add($tabNew)

$lblNewHint = New-Object System.Windows.Forms.Label
$lblNewHint.Dock = "Top"
$lblNewHint.AutoSize = $false
$lblNewHint.Height = 46
$lblNewHint.ForeColor = [System.Drawing.Color]::FromArgb(120, 120, 120)
$lblNewHint.Text = "点「创建并复制链接」后会立刻建好文档，并把 .syfe 链接文件放进剪贴板；粘贴到任意文件夹后双击即可打开思源（同时记下这个位置）。"
$tabNew.Controls.Add($lblNewHint)

$panelNew = New-Object System.Windows.Forms.Panel
$panelNew.Dock = "Top"
$panelNew.Height = 130
$tabNew.Controls.Add($panelNew)

$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = "文档标题"
$lblTitle.Location = New-Object System.Drawing.Point(0, 6)
$lblTitle.AutoSize = $true
$panelNew.Controls.Add($lblTitle)

$txtTitle = New-Object System.Windows.Forms.TextBox
$txtTitle.Location = New-Object System.Drawing.Point(0, 28)
$txtTitle.Width = 600
$txtTitle.Anchor = "Top,Left,Right"
$panelNew.Controls.Add($txtTitle)

$lblNb = New-Object System.Windows.Forms.Label
$lblNb.Text = "创建到笔记本（根目录）"
$lblNb.Location = New-Object System.Drawing.Point(0, 64)
$lblNb.AutoSize = $true
$panelNew.Controls.Add($lblNb)

$cmbNotebook = New-Object System.Windows.Forms.ComboBox
$cmbNotebook.Location = New-Object System.Drawing.Point(0, 86)
$cmbNotebook.Width = 600
$cmbNotebook.DropDownStyle = "DropDownList"
$cmbNotebook.Anchor = "Top,Left,Right"
$panelNew.Controls.Add($cmbNotebook)
$script:nbList = @()

$panelBottom = New-Object System.Windows.Forms.Panel
$panelBottom.Dock = "Bottom"
$panelBottom.Height = 48
$form.Controls.Add($panelBottom)

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Location = New-Object System.Drawing.Point(12, 16)
$lblStatus.AutoSize = $false
$lblStatus.Width = 400
$lblStatus.Height = 22
$lblStatus.AutoEllipsis = $true
$lblStatus.Text = ""
$panelBottom.Controls.Add($lblStatus)

$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = "关闭"
$btnClose.Width = 80
$btnClose.Height = 30
$btnClose.Anchor = "Top,Right"
$btnClose.Location = New-Object System.Drawing.Point(548, 9)
$btnClose.add_Click({ $form.Close() })
$panelBottom.Controls.Add($btnClose)

$btnPrimary = New-Object System.Windows.Forms.Button
$btnPrimary.Text = "复制链接文件"
$btnPrimary.Width = 130
$btnPrimary.Height = 30
$btnPrimary.Anchor = "Top,Right"
$btnPrimary.Location = New-Object System.Drawing.Point(408, 9)
$panelBottom.Controls.Add($btnPrimary)

function Set-Status([string]$text, [bool]$isError = $false) {
    $lblStatus.Text = $text
    if ($isError) {
        $lblStatus.ForeColor = [System.Drawing.Color]::FromArgb(198, 40, 40)
    } else {
        $lblStatus.ForeColor = [System.Drawing.Color]::FromArgb(60, 60, 60)
    }
}

function Refresh-DocList {
    $lv.BeginUpdate()
    try {
        $lv.Items.Clear()
        if (-not $script:kernelReady) {
            Set-Status "读不到工作空间 conf.json，无法连接思源内核" $true
            return
        }
        $q = $txtSearch.Text.Trim()
        $esc = $q.Replace("'", "''")
        if ($esc) {
            $sql = "SELECT id, content, hpath FROM blocks WHERE type='d' AND content LIKE '%$esc%' ORDER BY updated DESC LIMIT 60"
        } else {
            $sql = "SELECT id, content, hpath FROM blocks WHERE type='d' ORDER BY updated DESC LIMIT 60"
        }
        try {
            $r = Invoke-Kernel "/api/query/sql" @{stmt = $sql}
        } catch {
            Set-Status ("连接思源内核失败: " + $_.Exception.Message) $true
            return
        }
        if ($r.code -ne 0) {
            Set-Status ("查询失败: " + [string]$r.msg) $true
            return
        }
        foreach ($d in @($r.data)) {
            $item = New-Object System.Windows.Forms.ListViewItem([string]$d.content)
            [void]$item.SubItems.Add([string]$d.hpath)
            $item.Tag = [string]$d.id
            [void]$lv.Items.Add($item)
        }
        if ($lv.Items.Count -gt 0) {
            $lv.Items[0].Selected = $true
            $lv.Items[0].Focused = $true
            $script:docCount = $lv.Items.Count
            if ($tabs.SelectedIndex -eq 0) {
                Set-Status ("共 " + $lv.Items.Count + " 个文档，双击或回车复制链接") $false
            }
        } else {
            $script:docCount = 0
            if ($tabs.SelectedIndex -eq 0) {
                Set-Status "没有匹配的文档" $false
            }
        }
    } finally {
        $lv.EndUpdate()
    }
}

function Refresh-Notebooks {
    $cmbNotebook.Items.Clear()
    $script:nbList = @()
    try {
        $r = Invoke-Kernel "/api/notebook/lsNotebooks" @{}
        if ($r.code -ne 0) {
            Set-Status ("读取笔记本失败: " + [string]$r.msg) $true
            return
        }
        foreach ($nb in @($r.data.notebooks)) {
            if ($nb.closed) { continue }
            [void]$cmbNotebook.Items.Add([string]$nb.name)
            $script:nbList += , @{ Name = [string]$nb.name; Id = [string]$nb.id }
        }
        if ($cmbNotebook.Items.Count -gt 0) { $cmbNotebook.SelectedIndex = 0 }
    } catch {
        Set-Status ("连接思源内核失败: " + $_.Exception.Message) $true
    }
}

function Copy-SelectedDoc {
    if ($lv.SelectedItems.Count -eq 0) {
        Set-Status "先在列表里选中一个文档" $true
        return
    }
    $it = $lv.SelectedItems[0]
    try {
        $file = Copy-LinkToClipboard ([string]$it.Tag) ([string]$it.Text)
        Set-Status ("已复制 " + [System.IO.Path]::GetFileName($file) + " · 到目标文件夹 Ctrl+V 粘贴") $false
    } catch {
        Set-Status ("复制失败: " + $_.Exception.Message) $true
    }
}

function Create-And-Copy {
    $title = $txtTitle.Text.Trim()
    if (-not $title) {
        Set-Status "先填文档标题" $true
        $txtTitle.Focus()
        return
    }
    if ($cmbNotebook.SelectedIndex -lt 0) {
        Set-Status "请选择笔记本" $true
        return
    }
    $nb = $script:nbList[$cmbNotebook.SelectedIndex]
    try {
        $r = Invoke-Kernel "/api/filetree/createDocWithMd" @{notebook = [string]$nb.Id; path = ("/" + $title); markdown = ""}
        if ($r.code -ne 0) {
            Set-Status ("创建失败: " + [string]$r.msg) $true
            return
        }
        $id = [string]$r.data
        $file = Copy-LinkToClipboard $id $title
        Set-Status ("已创建《" + $title + "》并复制 " + [System.IO.Path]::GetFileName($file) + " · 到目标文件夹 Ctrl+V 粘贴") $false
    } catch {
        Set-Status ("创建失败: " + $_.Exception.Message) $true
    }
}

$script:searchTimer = New-Object System.Windows.Forms.Timer
$script:searchTimer.Interval = 250
$script:searchTimer.add_Tick({
    $script:searchTimer.Stop()
    Refresh-DocList
})
$txtSearch.add_TextChanged({
    $script:searchTimer.Stop()
    $script:searchTimer.Start()
})

Add-Type -Namespace Syfe -Name Native -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, string lParam);
'@
Trace "cue type ready"

$tabs.add_SelectedIndexChanged({
    if ($tabs.SelectedIndex -eq 0) {
        $btnPrimary.Text = "复制链接文件"
        if ($script:docCount -gt 0) {
            Set-Status ("共 " + $script:docCount + " 个文档，双击或回车复制链接") $false
        } else {
            Set-Status "搜索并选中一个文档，再复制链接" $false
        }
        $txtSearch.Focus()
    } else {
        $btnPrimary.Text = "创建并复制链接"
        Set-Status "填标题、选笔记本，创建后直接把链接文件放进剪贴板" $false
        $txtTitle.Focus()
    }
})

$btnPrimary.add_Click({
    if ($tabs.SelectedIndex -eq 0) { Copy-SelectedDoc } else { Create-And-Copy }
})
$txtSearch.add_KeyDown({
    if ($_.KeyCode -eq "Enter") {
        $_.SuppressKeyPress = $true
        Copy-SelectedDoc
    }
})
$lv.add_KeyDown({
    if ($_.KeyCode -eq "Enter") {
        $_.SuppressKeyPress = $true
        Copy-SelectedDoc
    }
})
$lv.add_DoubleClick({ Copy-SelectedDoc })

Trace "ui built"

$form.add_Shown({
    Trace "shown"
    Trace ("handle=" + $form.Handle.ToInt64() + " visible=" + $form.Visible + " bounds=" + $form.Bounds + " topmost=" + $form.TopMost)
    try {
        [Syfe.Native]::SendMessage($txtSearch.Handle, 0x1501, [IntPtr]1, "搜索文档标题…") | Out-Null
    } catch {
    }
    Refresh-Notebooks
    if ($Mode -eq "new") {
        $tabs.SelectedIndex = 1
        $txtTitle.Focus()
    } else {
        $tabs.SelectedIndex = 0
        $txtSearch.Focus()
    }
    Refresh-DocList
    Trace "shown-init done"
    if ($Snapshot) {
        $script:snapTimer = New-Object System.Windows.Forms.Timer
        $script:snapTimer.Interval = 600
        $script:snapTimer.add_Tick({
            $script:snapTimer.Stop()
            try {
                $bmp = New-Object System.Drawing.Bitmap($form.Width, $form.Height)
                $rect = New-Object System.Drawing.Rectangle(0, 0, $form.Width, $form.Height)
                $form.DrawToBitmap($bmp, $rect)
                $bmp.Save($Snapshot, [System.Drawing.Imaging.ImageFormat]::Png)
                $bmp.Dispose()
                Trace "snapshot saved"
            } catch {
                Trace ("snapshot failed: " + $_.Exception.Message)
            }
            $form.Close()
        })
        $script:snapTimer.Start()
    }
})

Initialize-Kernel
Trace ("kernelReady=" + $script:kernelReady + " -> ShowDialog")
[void]$form.ShowDialog()
Trace "dialog closed"
