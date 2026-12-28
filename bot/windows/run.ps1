# AutoA ロボットをWindowsのパソコンで動かし続ける（落ちたら立ち上げ直す・1時間ごとに新しい版を取り込む）
param([string]$Root = "C:\AutoA", [switch]$Once)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Repo = "goodfellas-henry/autoa"
$Bot = Join-Path $Root "bot"
$Node = (Get-Content (Join-Path $Root "node_path.txt") -Encoding UTF8 | Select-Object -First 1).Trim()
$ShaFile = Join-Path $Root "version.txt"
$LogDir = Join-Path $Root "log"
New-Item -ItemType Directory -Force $LogDir | Out-Null

function Write-RunLog([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format "yyyy/MM/dd HH:mm:ss"), $m
  Write-Host $line
  Add-Content -Path (Join-Path $LogDir "run.log") -Value $line -Encoding UTF8
}

# 新しい版があれば取り込む。取り込んだら $true。書き間違いのある版は取り込まない
function Update-Bot {
  $sha = (Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/commits/main" -Headers @{ "User-Agent" = "AutoA" } -TimeoutSec 30).sha
  if ($sha -notmatch '^[0-9a-f]{40}$') { throw "版の番号を読めませんでした" }
  $old = if (Test-Path $ShaFile) { (Get-Content $ShaFile | Select-Object -First 1).Trim() } else { "" }
  if ($sha -eq $old) { return $false }
  $tmp = Join-Path $Root "tmp_update"
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
  New-Item -ItemType Directory -Force $tmp | Out-Null
  try {
    $zip = Join-Path $tmp "a.zip"
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$Repo/archive/$sha.zip" -OutFile $zip -TimeoutSec 120
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $src = Join-Path (Join-Path $tmp "autoa-$sha") "bot"
    & $Node --check (Join-Path $src "keeper.js")
    if ($LASTEXITCODE -ne 0) { throw "新しい版に書き間違いがあるため、取り込みませんでした" }
    $lock = "package-lock.json"
    $same = (Test-Path (Join-Path $Bot $lock)) -and (Test-Path (Join-Path $Bot "node_modules")) -and
      ((Get-FileHash (Join-Path $Bot $lock)).Hash -eq (Get-FileHash (Join-Path $src $lock)).Hash)
    New-Item -ItemType Directory -Force $Bot | Out-Null
    # 鍵や通知先（.env）と、ロボットの控え（state.json・pending.json）は配布物に無いので、上書きされない
    Copy-Item -Path (Join-Path $src "*") -Destination $Bot -Recurse -Force
    if (-not $same) {
      $npm = Join-Path $Root "npm_cli.txt"
      $cli = (Get-Content $npm -Encoding UTF8 | Select-Object -First 1).Trim()
      Push-Location $Bot
      try { & $Node $cli ci --omit=dev --no-audit --no-fund | Out-Null } finally { Pop-Location }
      if ($LASTEXITCODE -ne 0) { throw "部品を入れられませんでした" }
    }
    Set-Content -Path $ShaFile -Value $sha -Encoding ASCII
    Write-RunLog "新しい版を取り込みました: $($sha.Substring(0,7))"
    return $true
  } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

if ($Once) { [void](Update-Bot); return }

# 二重に動かさない
$mutex = New-Object System.Threading.Mutex($false, "Local\AutoA-Keeper")
try { $got = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { Write-RunLog "すでに動いているので、終わります"; return }

$proc = $null
$nextUpdate = (Get-Date).AddMinutes(5)
try {
  while ($true) {
    if ($null -eq $proc -or $proc.HasExited) {
      if ($null -ne $proc) { Write-RunLog "ロボットが止まったので、30秒後に立ち上げ直します"; Start-Sleep -Seconds 30 }
      $stamp = Get-Date -Format "yyyyMMdd_HHmmss"
      $proc = Start-Process -FilePath $Node -ArgumentList "keeper.js" -WorkingDirectory $Bot -NoNewWindow -PassThru `
        -RedirectStandardOutput (Join-Path $LogDir "keeper_$stamp.log") -RedirectStandardError (Join-Path $LogDir "keeper_$stamp.err.log")
      Write-RunLog "ロボットを動かしました"
      Get-ChildItem $LogDir -Filter "keeper_*" | Sort-Object LastWriteTime -Descending | Select-Object -Skip 40 | Remove-Item -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 15
    $h = (Get-Date).ToUniversalTime().AddHours(9).Hour
    if ((Get-Date) -ge $nextUpdate -and $h -ge 8 -and $h -lt 23) {
      $nextUpdate = (Get-Date).AddHours(1)
      try {
        if (Update-Bot) { if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit() }; $proc = $null }
      } catch { Write-RunLog "更新の確認: $($_.Exception.Message)" }
    }
  }
} finally {
  if ($null -ne $proc -and -not $proc.HasExited) { $proc.Kill() }
  $mutex.ReleaseMutex()
}
