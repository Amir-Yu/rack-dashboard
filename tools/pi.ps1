# Dev tool (Windows): run a bash script on the Pi without PowerShell
# mangling quotes. The script is sent base64-encoded and run with stdin
# closed (so tools like ffmpeg can't swallow it).
#
#   . .\tools\pi.ps1
#   Invoke-Pi @'
#   curl -s localhost:8000/api/health | python3 -c 'import sys,json; print(json.load(sys.stdin)["status"])'
#   '@
#
# Target: $env:RACKDASH_PI (user@host).
function Invoke-Pi([Parameter(Mandatory = $true)][string]$Script, [string]$Pi = $env:RACKDASH_PI) {
  if (-not $Pi) { throw "Set `$env:RACKDASH_PI = 'user@host' first." }
  $clean = $Script -replace "`r", ""
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($clean))
  ssh -o BatchMode=yes -o ConnectTimeout=20 $Pi "echo $b64 | base64 -d > /tmp/.invoke-pi.sh && bash /tmp/.invoke-pi.sh < /dev/null"
}
