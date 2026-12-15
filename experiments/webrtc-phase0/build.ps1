# Builds the Phase 0 binaries on the Windows development PC.
#   dist\phase0-linux-arm64          for the Raspberry Pi (aarch64, Debian 13), static, no CGO
#   dist\phase0-windows-amd64.exe    for this PC (serves the test page)
# Run from this folder:  powershell -ExecutionPolicy Bypass -File .\build.ps1
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$go = (Get-Command go -ErrorAction SilentlyContinue).Source
if (-not $go) { $go = 'C:\Program Files\Go\bin\go.exe' }
New-Item -ItemType Directory -Force dist | Out-Null

& $go test -count=1 ./...
if ($LASTEXITCODE -ne 0) { throw 'tests failed: nothing was built' }

$saved = @{ GOOS = $env:GOOS; GOARCH = $env:GOARCH; CGO_ENABLED = $env:CGO_ENABLED }
try {
    $env:CGO_ENABLED = '0'
    $env:GOOS = 'linux';   $env:GOARCH = 'arm64'
    & $go build -trimpath -ldflags '-s -w' -o dist/phase0-linux-arm64 .
    if ($LASTEXITCODE -ne 0) { throw 'linux/arm64 build failed' }
    $env:GOOS = 'windows'; $env:GOARCH = 'amd64'
    & $go build -trimpath -ldflags '-s -w' -o dist/phase0-windows-amd64.exe .
    if ($LASTEXITCODE -ne 0) { throw 'windows/amd64 build failed' }
} finally {
    $env:GOOS = $saved.GOOS; $env:GOARCH = $saved.GOARCH; $env:CGO_ENABLED = $saved.CGO_ENABLED
}

Get-ChildItem dist | ForEach-Object {
    $h = (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower()
    '{0,-30} {1,10:N0} bytes  sha256 {2}' -f $_.Name, $_.Length, $h
}
