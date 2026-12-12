# Dev tool (Windows only): reference screenshots from real Rainmeter, to
# compare runtime/skin.js against. Needs a *portable* Rainmeter install
# (installer: /S /PORTABLE=1 /D=<dir>) with the skins copied into <dir>\Skins
# - without their plugin DLLs. Skins appear on the desktop while it runs.
#   .\tools\rainmeter-reference.ps1 -RainmeterDir <dir> -OutDir <dir> `
#     -Configs "NeoClock\Clock|Clock.ini|neoclock", ...
param([string]$RainmeterDir, [string]$OutDir, [string[]]$Configs)  # each "Config\Path|File.ini|name"

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class W {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public static List<RECT> SkinWindows(uint pid) {
    var list = new List<RECT>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      var sb = new StringBuilder(64); GetClassName(h, sb, 64);
      if (p == pid && sb.ToString() == "RainmeterMeterWindow" && IsWindowVisible(h)) { RECT r; GetWindowRect(h, out r); list.Add(r); }
      return true; }, IntPtr.Zero);
    return list;
  }
}
"@
[W]::SetProcessDPIAware() | Out-Null

$rmDir = $RainmeterDir
$exe = Join-Path $rmDir "Rainmeter.exe"
New-Item -ItemType Directory -Force $OutDir | Out-Null

$rm = Get-Process Rainmeter -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }
if (-not $rm) { $rm = Start-Process $exe -PassThru; Start-Sleep 5 }

# Black backdrop behind the skin (topmost; the skin is raised above it).
$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = 'None'; $form.BackColor = [Drawing.Color]::Black; $form.TopMost = $true
$form.StartPosition = 'Manual'; $form.Bounds = New-Object Drawing.Rectangle(0, 0, 1700, 1100); $form.ShowInTaskbar = $false
$form.Show(); [Windows.Forms.Application]::DoEvents()

foreach ($c in $Configs) {
  $config, $file, $name = $c.Split('|')
  & $exe "!ActivateConfig" $config $file
  Start-Sleep 5
  & $exe "!Move" "40" "40" $config
  & $exe "!ZPos" "2" $config
  Start-Sleep 2
  [Windows.Forms.Application]::DoEvents()
  $rects = [W]::SkinWindows([uint32]$rm.Id)
  if ($rects.Count -eq 0) { "$name : no skin window"; & $exe "!DeactivateConfig" $config; continue }
  $r = $rects[0]
  $w = $r.R - $r.L; $h = $r.B - $r.T
  if ($w -le 0 -or $h -le 0) { "$name : empty window"; & $exe "!DeactivateConfig" $config; continue }
  $bmp = New-Object Drawing.Bitmap($w, $h)
  $g = [Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size); $g.Dispose()
  $bmp.Save((Join-Path $OutDir "$name.png"), [Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  "$name : ${w}x${h}"
  & $exe "!DeactivateConfig" $config
  Start-Sleep 1
}
$form.Close()

