<#
.SYNOPSIS
    PaheFlow Windows dependency checker and installer.

.DESCRIPTION
    Checks and installs dependencies required to run PaheFlow natively on Windows:
    - ffmpeg (for MP4 remuxing and thumbnails; optional install via winget)
    - Cloudflare client: curl-impersonate or the bundled animepahe-curl helper (curl_cffi)
    - Rust/Cargo (required only when building from source)
    - Optional: mpv

.PARAMETER Check
    Only report missing dependencies; do not install anything.

.PARAMETER Yes
    Do not ask for confirmation before installing packages.

.PARAMETER NoOptional
    Skip checking/installing optional tools (mpv).
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Yes,
    [switch]$NoOptional
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$UvDir = Join-Path $Root '.uv\win'
$UvBin = Join-Path $UvDir 'bin'
$UvScripts = Join-Path $UvDir 'Scripts'
$UvTools = Join-Path $UvDir 'tools'
$HelperPkg = Join-Path $Root 'tools\animepahe_curl'

function Write-Info([string]$Msg) { Write-Host "==> $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[ok] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[warn] $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[error] $Msg" -ForegroundColor Red }

function Find-Command([string]$Name) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Find-CfClient {
    foreach ($name in @('curl-impersonate', 'animepahe-curl')) {
        $found = Find-Command $name
        if ($found) { return $found }
    }
    $candidates = @(
        (Join-Path $Root 'curl-impersonate.exe'),
        (Join-Path $Root 'animepahe-curl.exe'),
        (Join-Path $Root 'bin\curl-impersonate.exe'),
        (Join-Path $Root 'bin\animepahe-curl.exe'),
        (Join-Path $UvBin 'curl-impersonate.exe'),
        (Join-Path $UvBin 'animepahe-curl.exe'),
        (Join-Path $UvScripts 'animepahe-curl.exe'),
        (Join-Path $Root '.uv\bin\curl-impersonate.exe'),
        (Join-Path $Root '.uv\bin\animepahe-curl.exe'),
        (Join-Path $Root '.uv\Scripts\animepahe-curl.exe')
    )
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'PaheFlow\bin\curl-impersonate.exe')
        $candidates += (Join-Path $env:LOCALAPPDATA 'PaheFlow\bin\animepahe-curl.exe')
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
    }
    return $null
}

function Find-Ffmpeg {
    if ($env:ANIMEPAHE_FFMPEG_PATH -and (Test-Path -LiteralPath $env:ANIMEPAHE_FFMPEG_PATH -PathType Leaf)) {
        return $env:ANIMEPAHE_FFMPEG_PATH
    }
    $found = Find-Command 'ffmpeg'
    if ($found) { return $found }
    $candidates = @(
        (Join-Path $Root 'ffmpeg.exe'),
        (Join-Path $Root 'bin\ffmpeg.exe'),
        (Join-Path $UvBin 'ffmpeg.exe')
    )
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'PaheFlow\bin\ffmpeg.exe')
    }
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
    }
    return $null
}

function Find-Python {
    foreach ($name in @('python', 'python3', 'py')) {
        $cmd = Find-Command $name
        if (-not $cmd) { continue }
        try {
            $ver = & $cmd -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null
            if ($LASTEXITCODE -eq 0 -and $ver) {
                $parts = $ver.Trim().Split('.')
                if ([int]$parts[0] -gt 3 -or ([int]$parts[0] -eq 3 -and [int]$parts[1] -ge 11)) {
                    return $cmd
                }
            }
        } catch {}
    }
    return $null
}

function Confirm-Action([string]$Prompt) {
    if ($Yes) { return $true }
    $reply = Read-Host "$Prompt [Y/n]"
    return ([string]::IsNullOrWhiteSpace($reply) -or $reply -match '^[Yy]')
}

Write-Info 'Checking Windows dependencies for PaheFlow...'

$missing = @()

$hasPrebuilt = Test-Path -LiteralPath (Join-Path $Root 'paheflow.exe') -PathType Leaf
$cargo = Find-Command 'cargo'
if ($cargo) {
    Write-Ok "Rust/Cargo: $cargo"
} elseif ($hasPrebuilt) {
    Write-Ok 'Prebuilt paheflow.exe found (Rust toolchain not required).'
} else {
    Write-Warn 'Rust/Cargo not found (required to build from source; install from https://rustup.rs).'
    $missing += 'cargo'
}

$ffmpeg = Find-Ffmpeg
if ($ffmpeg) {
    Write-Ok "ffmpeg: $ffmpeg"
} else {
    Write-Warn 'ffmpeg not found (required for MP4 remuxing and video thumbnails).'
    $missing += 'ffmpeg'
}

$cfClient = Find-CfClient
if ($cfClient) {
    Write-Ok "Cloudflare client: $cfClient"
} else {
    Write-Warn 'Cloudflare client (curl-impersonate or animepahe-curl) not found.'
    $missing += 'cf-client'
}

if (-not $NoOptional) {
    $mpv = Find-Command 'mpv'
    if ($mpv) {
        Write-Ok "mpv (optional): $mpv"
    } else {
        Write-Warn 'mpv not found (optional external video player).'
    }
}

if ($Check) {
    if ($missing.Count -gt 0) {
        Write-Err ("Missing required dependencies: " + ($missing -join ', '))
        exit 1
    }
    Write-Ok 'All required Windows dependencies are ready.'
    exit 0
}

# Install ffmpeg via winget if missing
if ($missing -contains 'ffmpeg') {
    $winget = Find-Command 'winget'
    if ($winget -and (Confirm-Action 'Install ffmpeg using winget (Gyan.FFmpeg)?')) {
        Write-Info 'Installing ffmpeg via winget...'
        & $winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
        # Refresh PATH for current session
        $env:PATH = [System.Environment]::GetEnvironmentVariable('PATH', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('PATH', 'User')
        $ffmpeg = Find-Ffmpeg
        if ($ffmpeg) { Write-Ok "ffmpeg installed: $ffmpeg" }
        else { Write-Warn 'ffmpeg installed; open a new terminal if it is not yet on PATH.' }
    } elseif (-not $winget) {
        Write-Warn 'winget is unavailable. Download ffmpeg from https://www.gyan.dev/ffmpeg/builds/ and place ffmpeg.exe in PATH or .\bin\ffmpeg.exe.'
    }
}

# Install bundled animepahe-curl helper (curl_cffi) if Cloudflare client is missing
if ($missing -contains 'cf-client') {
    if (-not (Test-Path -LiteralPath $HelperPkg -PathType Container)) {
        Write-Err "Bundled helper package not found at $HelperPkg"
        exit 1
    }

    $uv = Find-Command 'uv'
    if ($uv) {
        Write-Info 'Installing bundled animepahe-curl helper using uv...'
        New-Item -ItemType Directory -Force -Path $UvBin, $UvTools | Out-Null
        $env:UV_TOOL_DIR = $UvTools
        $env:UV_TOOL_BIN_DIR = $UvBin
        & $uv tool install --force $HelperPkg
        if ($LASTEXITCODE -ne 0) {
            Write-Err 'uv tool install failed for animepahe-curl.'
            exit 1
        }
    } else {
        $py = Find-Python
        if (-not $py) {
            $winget = Find-Command 'winget'
            if ($winget -and (Confirm-Action 'Python 3.11+ is needed for animepahe-curl. Install Python 3.12 via winget?')) {
                & $winget install --id Python.Python.3.12 -e --accept-source-agreements --accept-package-agreements
                $env:PATH = [System.Environment]::GetEnvironmentVariable('PATH', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('PATH', 'User')
                $py = Find-Python
            }
        }
        if (-not $py) {
            Write-Err 'Neither uv nor Python 3.11+ was found. Install uv (https://docs.astral.sh/uv/) or Python 3.11+ and rerun .\requirements.ps1.'
            exit 1
        }
        Write-Info "Installing bundled animepahe-curl helper into .uv using $py..."
        if (-not (Test-Path -LiteralPath (Join-Path $UvScripts 'python.exe'))) {
            & $py -m venv $UvDir
            if ($LASTEXITCODE -ne 0) {
                Write-Err 'Failed to create local .uv virtual environment.'
                exit 1
            }
        }
        & (Join-Path $UvScripts 'python.exe') -m pip install --upgrade --quiet $HelperPkg
        if ($LASTEXITCODE -ne 0) {
            Write-Err 'Failed to install animepahe-curl into .uv.'
            exit 1
        }
    }

    $cfClient = Find-CfClient
    if ($cfClient) {
        Write-Ok "Cloudflare client ready: $cfClient"
    } else {
        Write-Err 'animepahe-curl installation finished, but the executable could not be located.'
        exit 1
    }
}

Write-Ok 'PaheFlow Windows setup complete. Run .\paheflow.cmd or .\paheflow.ps1 to start.'
