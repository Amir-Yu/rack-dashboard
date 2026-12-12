# Dev tool (Windows): copy project files to the Pi without ever exposing a
# half-written file. Files go to a staging dir first, then each is copied
# next to its target and renamed over it (rename is atomic), so the kiosk
# can't fetch a partial runtime.js mid-deploy - that happened once and the
# truncated copy got stuck in WebKit's cache.
#
#   $env:RACKDASH_PI = "user@your-pi"      # once per shell, or pass -Pi
#   .\tools\deploy.ps1 api\main.py runtime admin
#
# Paths are relative to the repo root; directories are copied recursively.
# Does not restart anything.
param(
  [Parameter(Mandatory = $true, Position = 0, ValueFromRemainingArguments = $true)] [string[]] $Paths,
  [string] $Pi = $env:RACKDASH_PI,
  [string] $Target = "rack-dashboard"
)
$ErrorActionPreference = "Stop"
if (-not $Pi) { throw "Set `$env:RACKDASH_PI = 'user@host' (your Pi's SSH login) or pass -Pi." }
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
  $stage = ".deploy-staging"
  ssh -o BatchMode=yes $Pi "mkdir -p $stage"
  foreach ($p in $Paths) {
    $rel = $p -replace "\\", "/"
    $dir = Split-Path -Parent $rel
    if ($dir) { ssh -o BatchMode=yes $Pi "mkdir -p '$stage/$($dir -replace '\\','/')'" }
    scp -q -r -o BatchMode=yes $p "${Pi}:$stage/$rel"
  }
  $script = @"
set -e
cd ~/$stage
find . -type f ! -path '*/__pycache__/*' | while read -r f; do
  t=~/$Target/`${f#./}
  mkdir -p "`$(dirname "`$t")"
  cp "`$f" "`$t.deploy-tmp"
  mv -f "`$t.deploy-tmp" "`$t"
  echo "deployed `${f#./}"
done
cd ~ && mv $stage $stage.done-`$(date +%s) && mkdir -p $stage
"@ -replace "`r", ""
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script))
  ssh -o BatchMode=yes $Pi "echo $b64 | base64 -d > /tmp/deploy.sh && bash /tmp/deploy.sh < /dev/null"
} finally { Pop-Location }
