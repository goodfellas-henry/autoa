# AutoA ロボットをWindowsのパソコンに置く
#   setup.ps1          部品を入れ、ロボット専用の新しい鍵を作り、金庫の状態を見る（まだ動かさない）
#   setup.ps1 -Start   パソコンにログインしたら自動で動くように登録し、動かし始める
param([string]$Root = "C:\AutoA", [switch]$Start)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bot = Join-Path $Root "bot"
$Env1 = Join-Path $Bot ".env"
$Vaults = "0x231914d76edAc99528683EF909B16AB9f18f9974,0xdEeeB4b517e54A656b6b707e016372D7BfB98c18"

function Set-EnvLine([string]$key, [string]$value) {
  $lines = @(Get-Content $Env1 -Encoding UTF8 | Where-Object { $_ -notmatch "^$key=" })
  $lines += "$key=$value"
  [IO.File]::WriteAllLines($Env1, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
}

if ($Start) {
  if (-not (Test-Path $Env1)) { throw "先に「1_設置」を行ってください" }
  $ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $act = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\run.ps1`""
  $trg = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName "AutoA_Robot" -Action $act -Trigger $trg -Settings $set -Force | Out-Null
  Start-ScheduledTask -TaskName "AutoA_Robot"
  Write-Host ""
  Write-Host "ロボットを動かし始めました。1分ほどで Discord に「ロボットを起動しました」と届きます。" -ForegroundColor Green
  return
}

New-Item -ItemType Directory -Force $Root | Out-Null
Write-Host "=== 1/4 ロボットを動かす部品（Node.js）を入れています ==="
if (-not (Test-Path (Join-Path $Root "node_path.txt"))) {
  $base = "https://nodejs.org/dist/latest-v22.x"
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$base/SHASUMS256.txt").Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
  if ($sums -notmatch '(?m)^([0-9a-f]{64})\s+(node-v[\d.]+-win-x64)\.zip') { throw "Node.js の一覧を読めませんでした" }
  $want = $Matches[1]; $name = $Matches[2]
  $zip = Join-Path $Root "node.zip"
  Invoke-WebRequest -UseBasicParsing -Uri "$base/$name.zip" -OutFile $zip
  if ((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower() -ne $want) { Remove-Item $zip; throw "Node.js の中身が公式の控えと合いません" }
  Expand-Archive -Path $zip -DestinationPath $Root -Force
  Remove-Item $zip
  Set-Content (Join-Path $Root "npm_cli.txt") "$Root\$name\node_modules\npm\bin\npm-cli.js" -Encoding UTF8
  Set-Content (Join-Path $Root "node_path.txt") "$Root\$name\node.exe" -Encoding UTF8
}
$Node = (Get-Content (Join-Path $Root "node_path.txt") -Encoding UTF8 | Select-Object -First 1).Trim()

Write-Host "=== 2/4 ロボットのプログラムを入れています ==="
if ($Here -ne $Root) { Copy-Item (Join-Path $Here "run.ps1") (Join-Path $Root "run.ps1") -Force }
& (Join-Path $Root "run.ps1") -Root $Root -Once

Write-Host "=== 3/4 ロボット専用の新しい鍵を作っています（鍵はこのパソコンの中だけに置き、画面には出しません）==="
Push-Location $Bot
try {
  & $Node new-keeper.js
  Set-EnvLine "VAULT_ADDRESS" $Vaults
  if ($env:OS -eq "Windows_NT") { & icacls $Env1 /inheritance:r /grant:r "${env:USERNAME}:F" | Out-Null }
  if (-not (Select-String -Path $Env1 -Pattern '^DISCORD_WEBHOOK_URL=https' -Quiet)) {
    Write-Host ""
    $u = Read-Host "Discord の通知用URLを貼って Enter（あとで入れるなら何も入れずに Enter）"
    if ($u -match '^https://(discord|discordapp)\.com/api/webhooks/[A-Za-z0-9/_-]+$') { Set-EnvLine "DISCORD_WEBHOOK_URL" $u }
    elseif ($u) { Write-Host "URLの形が違うため、入れませんでした。" -ForegroundColor Yellow }
  }
  Write-Host "=== 4/4 金庫の状態を見ています（読むだけ）==="
  & $Node keeper.js --status
} finally { Pop-Location }
Write-Host ""
Write-Host "設置できました。まだロボットは動いていません。上の「ロボットの住所」を Claude に伝えてください（住所は見せて大丈夫です）。" -ForegroundColor Green
