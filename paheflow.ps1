<#
.SYNOPSIS
    Build (if needed) and launch PaheFlow natively on Windows.
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [switch]$NoBrowser,
    [switch]$Rebuild
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

# Prepend local helper/tool directories to PATH
$extraPaths = @(
    (Join-Path $Root 'bin'),
    (Join-Path $Root '.uv\win\bin'),
    (Join-Path $Root '.uv\win\Scripts'),
    (Join-Path $Root '.uv\bin'),
    (Join-Path $Root '.uv\Scripts')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Container }

if ($extraPaths.Count -gt 0) {
    $env:PATH = ($extraPaths -join ';') + ';' + $env:PATH
}

if ($Port -gt 0) {
    $env:ANIMEPAHE_GUI_PORT = "$Port"
}
if ($NoBrowser) {
    $env:ANIMEPAHE_GUI_NO_BROWSER = '1'
}

$PortableExe = Join-Path $Root 'paheflow.exe'
$ReleaseExe = Join-Path $Root 'target\release\paheflow.exe'
$ExeToRun = $null

if (-not $Rebuild -and (Test-Path -LiteralPath $PortableExe -PathType Leaf)) {
    $ExeToRun = $PortableExe
} else {
    $needBuild = $Rebuild -or (-not (Test-Path -LiteralPath $ReleaseExe -PathType Leaf))
    if (-not $needBuild -and (Test-Path -LiteralPath (Join-Path $Root 'src') -PathType Container)) {
        $binTime = (Get-Item -LiteralPath $ReleaseExe).LastWriteTimeUtc
        $newestSrc = Get-ChildItem -Path (Join-Path $Root 'src') -Recurse -File -Filter '*.rs' |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1
        $cargoToml = Get-Item -LiteralPath (Join-Path $Root 'Cargo.toml') -ErrorAction SilentlyContinue
        if (($newestSrc -and $newestSrc.LastWriteTimeUtc -gt $binTime) -or ($cargoToml -and $cargoToml.LastWriteTimeUtc -gt $binTime)) {
            $needBuild = $true
        }
    }

    if ($needBuild) {
        if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
            Write-Host 'Error: Rust/Cargo is required to build PaheFlow from source. Install from https://rustup.rs' -ForegroundColor Red
            exit 1
        }
        Write-Host 'Building PaheFlow native release binary for Windows...' -ForegroundColor Cyan
        & cargo build --release --bin paheflow
        if ($LASTEXITCODE -ne 0) {
            exit $LASTEXITCODE
        }
    }
    $ExeToRun = $ReleaseExe
}

& $ExeToRun
exit $LASTEXITCODE
