$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$serverJs = Join-Path $repoRoot 'src\server.mjs'
$runtimeDir = Join-Path $repoRoot '.runtime'
$tempDir = Join-Path $runtimeDir 'tmp'
$profileDir = Join-Path $runtimeDir 'app-profile'
New-Item -ItemType Directory -Force -Path $tempDir, $profileDir | Out-Null

$env:TEMP = $tempDir
$env:TMP = $tempDir

$port = 18317
$cfgPath = Join-Path $repoRoot 'vela.config.json'
if (Test-Path $cfgPath) {
    try {
        $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.port) { $port = [int]$cfg.port }
    } catch {}
}

function Test-LocalPort([int]$p) {
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $iar = $tcp.BeginConnect('127.0.0.1', $p, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
        if ($ok -and $tcp.Connected) { $tcp.Close(); return $true }
        $tcp.Close()
        return $false
    } catch { return $false }
}

if (-not (Test-LocalPort $port)) {
    Start-Process -FilePath 'node' -ArgumentList "`"$serverJs`"" -WorkingDirectory $repoRoot -WindowStyle Hidden
    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 200
        if (Test-LocalPort $port) { break }
    }
}

$url = "http://127.0.0.1:$port"
$browser = @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($browser) {
    Start-Process -FilePath $browser -ArgumentList @(
        "--app=$url",
        '--window-size=980,800',
        "--user-data-dir=`"$profileDir`"",
        '--no-first-run',
        '--no-default-browser-check'
    )
} else {
    Start-Process $url
}
