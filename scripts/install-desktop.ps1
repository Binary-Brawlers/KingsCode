# Installs or replaces the KingsCode desktop app on Windows from a GitHub release.
#
#   irm https://kingscode.dev/install-desktop.ps1 | iex
#
# macOS: curl -fsSL https://kingscode.dev/install-desktop.sh | sh
#
# Environment overrides:
#   KINGSCODE_VERSION        Version to install (e.g. 0.4.0); default: the latest stable release.
#   KINGSCODE_DOWNLOAD_BASE  Base URL of the installer and SHA256SUMS.txt; default: the updates CDN,
#                            then the GitHub release. A local folder is supported for tests
#                            (KINGSCODE_VERSION is then required).
#
# Works in Windows PowerShell 5.1 and PowerShell 7. Installs for the current user, without admin
# rights. The installer runs only after its checksum has been verified.

# Everything runs inside a function, called on the last line, so a partial download runs nothing.
# Errors are thrown rather than `exit`ed: under `iex`, `exit` would close the user's window.
function Install-KingsCodeDesktop {
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell's progress bar makes large downloads many times slower.
  $ProgressPreference = 'SilentlyContinue'

  $repo = 'Binary-Brawlers/KingsCode'
  $apiLatest = "https://api.github.com/repos/$repo/releases/latest"
  $cdn = 'https://updates.kingscode.dev/releases'

  function Get-Asset([string]$Base, [string]$Name, [string]$Destination) {
    if ($Base -match '^https?://') {
      Invoke-WebRequest -UseBasicParsing -Uri "$Base/$Name" -OutFile $Destination
    } else {
      Copy-Item -LiteralPath (Join-Path $Base $Name) -Destination $Destination
    }
  }

  function Assert-Closed {
    if (Get-Process -Name 'kingscode-desktop' -ErrorAction SilentlyContinue) {
      throw 'KingsCode is open. Quit it, then run this again.'
    }
  }

  if (-not [Environment]::Is64BitOperatingSystem) { throw 'KingsCode needs 64-bit Windows.' }
  # Checked before the download and again before installing: the installer closes a running app.
  Assert-Closed

  # Windows PowerShell 5.1 can default to TLS versions GitHub rejects.
  [Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $version = $env:KINGSCODE_VERSION
  $base = $env:KINGSCODE_DOWNLOAD_BASE
  if (-not $version) {
    if ($base -and $base -notmatch '^https?://') {
      throw 'KINGSCODE_VERSION is required with a local KINGSCODE_DOWNLOAD_BASE.'
    }
    $version = (Invoke-RestMethod -UseBasicParsing -Uri $apiLatest).tag_name
    if (-not $version) { throw "Could not read the latest version from $apiLatest." }
  }
  $version = $version -replace '^v', ''
  if ($base) { $release = $base.TrimEnd('/') }
  else { $release = "https://github.com/$repo/releases/download/v$version" }

  $asset = "KingsCode-$version-windows-x64-setup.exe"
  $work = Join-Path ([IO.Path]::GetTempPath()) ('kingscode-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $work | Out-Null
  try {
    $sums = Join-Path $work 'SHA256SUMS.txt'
    $setup = Join-Path $work $asset

    Get-Asset $release 'SHA256SUMS.txt' $sums
    $expected = $null
    foreach ($line in Get-Content -LiteralPath $sums) {
      $fields = $line -split '\s+'
      if ($fields.Count -ge 2 -and $fields[1] -eq $asset) { $expected = $fields[0]; break }
    }
    if (-not $expected) { throw "SHA256SUMS.txt has no checksum for $asset." }

    Write-Host "Downloading KingsCode $version..."
    # The CDN is faster in many regions but only keeps current builds; GitHub has every release.
    $downloaded = $false
    if (-not $base) {
      try { Get-Asset "$cdn/v$version" $asset $setup; $downloaded = $true } catch { }
    }
    if (-not $downloaded) { Get-Asset $release $asset $setup }

    $actual = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
    if ($actual -ne $expected) {
      throw "Checksum mismatch for ${asset}: expected $expected, got $actual."
    }

    Assert-Closed
    Write-Host 'Installing...'
    # /P shows the installer's progress without asking questions, as in-app updates do.
    $process = Start-Process -FilePath $setup -ArgumentList '/P' -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "The installer failed with exit code $($process.ExitCode)." }
    Write-Host "Installed KingsCode $version. Open it from the Start menu."
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Install-KingsCodeDesktop
