# Keep the SiYuan TEST workspace (E:\HOME\Local\siyuan-test-ws) on its own
# Windows virtual desktop, and NEVER switch the user's current desktop.
#
#   pwsh -File tools/syfe-test-desktop.ps1            # status only
#   pwsh -File tools/syfe-test-desktop.ps1 -Open      # open test ws window, then move it
#
# How it works:
#   - VirtualDesktop module (MScholtes, PSGallery v1.5.11) talks to the shell's
#     internal COM. Create() adds a desktop WITHOUT switching; MoveWindow() moves
#     a foreign window without switching either.
#   - SiYuan second-instance: launching SiYuan.exe with another --workspace while
#     the app is running just opens a new window in the SAME process (it appears
#     on the current desktop for a moment). We move that window right away.
#   - CDP: the window inherits the app's --remote-debugging-port (9221 here), so
#     tools/cdp-eval.js is used with SYFE_CDP_PORT=9221 and picks the test window
#     by workspaceDir (see tools/cdp-eval.js).
#
# This file is ASCII only on purpose (Windows PowerShell 5.1 reads BOM-less
# files as GBK; non-ASCII would break parsing).

param(
    [switch]$Open
)

$ErrorActionPreference = "Stop"

$TestWorkspace = "E:\HOME\Local\siyuan-test-ws"
$DesktopName = "syfe-test"
$SiYuanExe = "D:\programs\SiYuan\SiYuan.exe"

Import-Module VirtualDesktop -ErrorAction Stop

function Get-DesktopIndexByApi {
    return [VirtualDesktop.Desktop]::FromDesktop([VirtualDesktop.Desktop]::Current)
}

function Get-TestDesktop {
    $count = [VirtualDesktop.Desktop]::Count
    for ($i = 0; $i -lt $count; $i++) {
        $d = [VirtualDesktop.Desktop]::FromIndex($i)
        if ([VirtualDesktop.Desktop]::DesktopNameFromDesktop($d) -eq $DesktopName) { return $d }
    }
    return $null
}

# ---- window lookup (SiYuan has several top-level windows in one process) ----
if (-not ("SyfeWin" -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class SyfeWin {
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

    public static long[] Find(string titlePart) {
        var pids = new HashSet<uint>();
        foreach (var p in Process.GetProcessesByName("SiYuan")) pids.Add((uint)p.Id);
        var list = new List<long>();
        EnumWindows((h, l) => {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (!pids.Contains(pid)) return true;
            var sb = new StringBuilder(512);
            GetWindowText(h, sb, 512);
            if (IsWindowVisible(h) && sb.ToString().Contains(titlePart)) list.Add(h.ToInt64());
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
}
'@
}

function Get-TestWindows {
    return @([SyfeWin]::Find("siyuan-test-ws"))
}

# ---- status ----
$currentBefore = Get-DesktopIndexByApi
$desktop = Get-TestDesktop
$windows = Get-TestWindows

Write-Host ("[desktop] count={0} current={1}" -f [VirtualDesktop.Desktop]::Count, $currentBefore)
Write-Host ("[desktop] {0} = {1}" -f $DesktopName, $(if ($desktop) { "index " + [VirtualDesktop.Desktop]::FromDesktop($desktop) } else { "NOT FOUND" }))
Write-Host ("[window ] test-ws windows = {0}" -f $windows.Count)

# ---- -Open: create desktop if needed, open window if needed, then move it ----
if ($Open) {
    if (-not $desktop) {
        $desktop = [VirtualDesktop.Desktop]::Create()
        try { Set-DesktopName -Desktop $desktop -Name $DesktopName } catch { }
        Write-Host ("[desktop] created {0}" -f $DesktopName)
    }

    if ($windows.Count -eq 0) {
        Write-Host "[window ] launching test workspace (a window may blink on the current desktop)"
        Start-Process -FilePath $SiYuanExe -ArgumentList ('--workspace="{0}"' -f $TestWorkspace)
        for ($i = 0; $i -lt 80; $i++) {
            Start-Sleep -Milliseconds 250
            $windows = Get-TestWindows
            if ($windows.Count -gt 0) { break }
        }
    }

    foreach ($h in $windows) {
        try { $desktop.MoveWindow([IntPtr]$h) } catch { Write-Host ("[window ] move failed: {0}" -f $_.Exception.Message) }
    }
    Start-Sleep -Milliseconds 400
    Write-Host ("[window ] moved {0} window(s) to {1}" -f $windows.Count, $DesktopName)
}

# ---- invariant: current desktop must not have changed ----
$currentAfter = Get-DesktopIndexByApi
if ($currentAfter -ne $currentBefore) {
    Write-Host ("[FAIL] current desktop changed {0} -> {1}" -f $currentBefore, $currentAfter)
    exit 1
}
Write-Host ("[ok] current desktop unchanged = {0}" -f $currentAfter)
exit 0
