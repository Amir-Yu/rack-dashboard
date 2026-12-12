# Dev tool (Windows): drive headless Edge over the DevTools protocol to test
# the admin editor / runtime like a user would. See CLAUDE.md.
# Minimal Chrome DevTools Protocol driver for headless Edge, used to test
# the admin editor like a user would. Usage: . .\cdp.ps1 ; Start-Cdp ; Eval "js" ; Shot "file.png" ; Stop-Cdp
$ErrorActionPreference = "Stop"
$script:edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
$script:dir = Join-Path $env:TEMP "rack-dashboard-edge"
$script:id = 0
$script:events = New-Object System.Collections.ArrayList

function Start-Cdp([string]$url, [int]$w = 1400, [int]$h = 1000) {
  $script:proc = Start-Process -FilePath $script:edge -PassThru -WindowStyle Hidden -ArgumentList @(
    "--headless=new", "--disable-gpu", "--remote-debugging-port=9333", "--remote-allow-origins=*",
    "--user-data-dir=$script:dir\edge\cdp-profile", "--window-size=$w,$h", "about:blank")
  for ($i = 0; $i -lt 40; $i++) {
    try { $targets = Invoke-RestMethod "http://127.0.0.1:9333/json" -TimeoutSec 2; break } catch { Start-Sleep -Milliseconds 500 }
  }
  $page = $targets | Where-Object { $_.type -eq "page" } | Select-Object -First 1
  $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
  $script:ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(30)
  $script:ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  Send "Runtime.enable" @{} | Out-Null
  Send "Page.enable" @{} | Out-Null
  Send "Emulation.setDeviceMetricsOverride" @{ width = $w; height = $h; deviceScaleFactor = 1; mobile = $false } | Out-Null
  Send "Page.navigate" @{ url = $url } | Out-Null
}

function Receive-Msg {
  $buf = New-Object byte[] 1048576
  $sb = New-Object System.Text.StringBuilder
  do {
    $seg = New-Object System.ArraySegment[byte] -ArgumentList (, $buf)
    $r = $script:ws.ReceiveAsync($seg, [Threading.CancellationToken]::None).GetAwaiter().GetResult()
    [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $r.Count))
  } while (-not $r.EndOfMessage)
  return $sb.ToString() | ConvertFrom-Json
}

function Send([string]$method, $params) {
  $script:id++
  $msg = @{ id = $script:id; method = $method; params = $params } | ConvertTo-Json -Depth 20 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($msg)
  $seg = New-Object System.ArraySegment[byte] -ArgumentList (, $bytes)
  $script:ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  while ($true) {
    $m = Receive-Msg
    if ($m.id -eq $script:id) { return $m }
    if ($m.method -in @("Runtime.exceptionThrown", "Runtime.consoleAPICalled", "Log.entryAdded")) { [void]$script:events.Add($m) }
  }
}

function Eval([string]$js) {
  $r = Send "Runtime.evaluate" @{ expression = $js; awaitPromise = $true; returnByValue = $true }
  if ($r.result.exceptionDetails) { return "JS EXCEPTION: " + ($r.result.exceptionDetails | ConvertTo-Json -Depth 6 -Compress) }
  return $r.result.result.value
}

function Shot([string]$file, [switch]$full) {
  $p = @{ format = "png" }
  if ($full) { $p.captureBeyondViewport = $true }
  $r = Send "Page.captureScreenshot" $p
  [IO.File]::WriteAllBytes($file, [Convert]::FromBase64String($r.result.data))
}

function Get-PageErrors {
  $script:events | ForEach-Object {
    if ($_.method -eq "Runtime.exceptionThrown") { "EXCEPTION: " + $_.params.exceptionDetails.exception.description }
    elseif ($_.params.type -in @("error", "warning")) { "console.$($_.params.type): " + (($_.params.args | ForEach-Object { $_.value }) -join " ") }
  }
}

function Stop-Cdp { try { $script:ws.Dispose() } catch {}; try { Stop-Process -Id $script:proc.Id -Force } catch {} }
