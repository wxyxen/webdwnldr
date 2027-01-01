param(
    # Fixed by the "key" entry in the extension's manifest.json. Only change it if you remove that key.
    [string]$ExtensionId = "mgjdmljhdbpmpfpkjefjafdkkmplajla",
    [switch]$DownloadBinaries
)

$ErrorActionPreference = "Stop"
# The progress bar makes downloads many times slower in Windows PowerShell
$ProgressPreference = "SilentlyContinue"

$HostDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RunHostBat = Join-Path $HostDir "run_host.bat"
$ManifestPath = Join-Path $HostDir "ytdwnldr_native_host.json"
$NativeHostName = "com.webdwnldr.host"
$RegistryPath = "HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\$NativeHostName"

Write-Host "=== WEBDWNLDR Native Host Installer ===" -ForegroundColor Cyan
Write-Host "Host directory: $HostDir"

if (-not (Test-Path $RunHostBat)) {
    Write-Error "Missing run_host.bat in $HostDir"
    exit 1
}

# Check pythonw.exe on PATH
$pythonw = Get-Command pythonw.exe -ErrorAction SilentlyContinue
if (-not $pythonw) {
    Write-Warning "pythonw.exe was not found on PATH. Install Python 3.9+ and check 'Add Python to PATH' before using the extension."
} else {
    Write-Host "[OK] Found pythonw.exe: $($pythonw.Source)" -ForegroundColor Green
}

$ExtensionId = $ExtensionId.Trim()
if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Error "Invalid Chrome Extension ID '$ExtensionId'. Expected 32 lowercase characters in range a-p."
    exit 1
}

# Write ytdwnldr_native_host.json (UTF-8 without BOM)
$manifestObj = [ordered]@{
    name            = $NativeHostName
    description     = "Native Host for WEBDWNLDR"
    path            = $RunHostBat
    type            = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
}
$jsonText = ($manifestObj | ConvertTo-Json -Depth 4)
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ManifestPath, $jsonText, $utf8NoBom)
Write-Host "[OK] Wrote native host manifest: $ManifestPath" -ForegroundColor Green

# Register in HKCU Registry
if (-not (Test-Path $RegistryPath)) {
    New-Item -Path $RegistryPath -Force | Out-Null
}
Set-ItemProperty -Path $RegistryPath -Name "(Default)" -Value $ManifestPath
Write-Host "[OK] Registered HKCU key: $RegistryPath" -ForegroundColor Green

# Downloads a file and keeps it only if it matches the publisher's SHA-256 fingerprint
function Get-VerifiedFile([string]$Url, [string]$SumsUrl, [string]$OutFile) {
    $sumsFile = "$OutFile.sha256"
    try {
        Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
        Invoke-WebRequest -Uri $SumsUrl -OutFile $sumsFile -UseBasicParsing
        $name = [regex]::Escape(($Url -split '/')[-1])
        $sums = Get-Content -Raw -Path $sumsFile
        if ($sums -match "(?m)^([0-9a-fA-F]{64})\s+\*?$name\s*$" -or $sums -match '^\s*([0-9a-fA-F]{64})\s*$') {
            $expected = $Matches[1]
        } else {
            throw "No official fingerprint found for $Url"
        }
        if ((Get-FileHash -Path $OutFile -Algorithm SHA256).Hash -ne $expected) {
            throw "The file did not match its official fingerprint, so it was not installed."
        }
        Write-Host "[OK] Fingerprint matches" -ForegroundColor Green
    } catch {
        Remove-Item -Path $OutFile -Force -ErrorAction SilentlyContinue
        throw
    } finally {
        Remove-Item -Path $sumsFile -Force -ErrorAction SilentlyContinue
    }
}

# Check yt-dlp.exe and ffmpeg.exe
$ytDlpPath = Join-Path $HostDir "yt-dlp.exe"
$ffmpegPath = Join-Path $HostDir "ffmpeg.exe"

$ytDlpMissing = -not (Test-Path $ytDlpPath)
$ffmpegMissing = -not (Test-Path $ffmpegPath)

if ($ytDlpMissing) {
    $shouldDownloadYtDlp = $DownloadBinaries.IsPresent
    if (-not $shouldDownloadYtDlp) {
        $ans = Read-Host "yt-dlp.exe is missing. Download latest yt-dlp.exe from GitHub now? (Y/n)"
        $shouldDownloadYtDlp = ([string]::IsNullOrWhiteSpace($ans) -or $ans -match '^(y|yes)$')
    }
    if ($shouldDownloadYtDlp) {
        $ytDlpUrl = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
        Write-Host "Downloading yt-dlp.exe from $ytDlpUrl ..."
        try {
            $ytDlpTmp = "$ytDlpPath.part"
            Get-VerifiedFile $ytDlpUrl "https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS" $ytDlpTmp
            Move-Item -Path $ytDlpTmp -Destination $ytDlpPath -Force
            Write-Host "[OK] Downloaded yt-dlp.exe" -ForegroundColor Green
        } catch {
            Write-Warning "Failed to download yt-dlp.exe: $_"
            Write-Host "Download manually from: https://github.com/yt-dlp/yt-dlp/releases/latest"
        }
    } else {
        Write-Host "Download yt-dlp.exe manually from: https://github.com/yt-dlp/yt-dlp/releases/latest"
    }
} else {
    Write-Host "[OK] Found yt-dlp.exe" -ForegroundColor Green
}

if ($ffmpegMissing) {
    $shouldDownloadFfmpeg = $DownloadBinaries.IsPresent
    if (-not $shouldDownloadFfmpeg) {
        $ansFfmpeg = Read-Host "ffmpeg.exe is missing. Download latest FFmpeg (ffmpeg.exe + ffprobe.exe) now? (Y/n)"
        $shouldDownloadFfmpeg = ([string]::IsNullOrWhiteSpace($ansFfmpeg) -or $ansFfmpeg -match '^(y|yes)$')
    }
    if ($shouldDownloadFfmpeg) {
        $primaryFfmpegUrl = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
        $fallbackFfmpegUrl = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
        $zipTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ytdwnldr_ffmpeg_" + [System.Guid]::NewGuid().ToString("N") + ".zip")
        try {
            Write-Host "Downloading FFmpeg archive from $primaryFfmpegUrl ..."
            try {
                Get-VerifiedFile $primaryFfmpegUrl "$primaryFfmpegUrl.sha256" $zipTmp
            } catch {
                Write-Warning "Primary FFmpeg mirror failed ($_). Trying GitHub build..."
                Get-VerifiedFile $fallbackFfmpegUrl "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/checksums.sha256" $zipTmp
            }

            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip = [System.IO.Compression.ZipFile]::OpenRead($zipTmp)
            try {
                foreach ($exeName in @("ffmpeg.exe", "ffprobe.exe")) {
                    $entry = $zip.Entries | Where-Object {
                        -not [string]::IsNullOrEmpty($_.Name) -and
                        $_.Name -ieq $exeName -and
                        ($_.FullName -replace '\\', '/') -match '/bin/'
                    } | Select-Object -First 1
                    if (-not $entry) {
                        $entry = $zip.Entries | Where-Object {
                            -not [string]::IsNullOrEmpty($_.Name) -and $_.Name -ieq $exeName
                        } | Select-Object -First 1
                    }
                    if ($entry) {
                        $destFile = Join-Path $HostDir $exeName
                        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destFile, $true)
                        Write-Host "[OK] Extracted $exeName" -ForegroundColor Green
                    } elseif ($exeName -eq "ffmpeg.exe") {
                        throw "ffmpeg.exe not found inside downloaded archive."
                    }
                }
            } finally {
                $zip.Dispose()
            }
        } catch {
            Write-Warning "Failed to download/extract FFmpeg: $_"
            Write-Host "Download FFmpeg Windows builds manually from: https://github.com/BtbN/FFmpeg-Builds/releases" -ForegroundColor Yellow
            Write-Host "Extract ffmpeg.exe and ffprobe.exe from the 'bin' folder and place them in: $HostDir" -ForegroundColor Yellow
        } finally {
            if (Test-Path $zipTmp) {
                Remove-Item -Path $zipTmp -Force -ErrorAction SilentlyContinue
            }
        }
    } else {
        Write-Warning "ffmpeg.exe is missing in $HostDir"
        Write-Host "Download FFmpeg Windows builds from: https://github.com/BtbN/FFmpeg-Builds/releases" -ForegroundColor Yellow
        Write-Host "Extract ffmpeg.exe and ffprobe.exe from the 'bin' folder and place them in: $HostDir" -ForegroundColor Yellow
    }
} else {
    Write-Host "[OK] Found ffmpeg.exe" -ForegroundColor Green
}

Write-Host ""
Write-Host "Setup complete! Reload the extension in chrome://extensions if it was already open." -ForegroundColor Cyan
