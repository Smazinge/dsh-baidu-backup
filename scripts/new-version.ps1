<#
  new-version.ps1 -- cut an immutable version snapshot of this project.

  Every update gets a new version number plus a full source snapshot under
  versions\v<version>-<yyyyMMdd>\. The working copy stays at the project root
  because the DSH profile links to that exact path.

  Examples:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\new-version.ps1 -Note "fix: ..."
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\new-version.ps1 -Bump minor -Note "feat: ..."
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\new-version.ps1 -Version 0.6.0 -Note "..."
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\new-version.ps1 -NoBump -Note "snapshot only"

  ASCII only on purpose: Windows PowerShell 5.1 mis-parses UTF-8 .ps1 files
  without a BOM, so this file must not contain non-ASCII characters.
#>
[CmdletBinding()]
param(
    [ValidateSet('major', 'minor', 'patch')]
    [string]$Bump = 'patch',
    [string]$Version = '',
    [string]$Note = '',
    [switch]$NoBump,
    [switch]$NoLog,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$Root    = Split-Path -Parent $PSScriptRoot
$PkgPath = Join-Path $Root 'package.json'
$LogPath = Join-Path $Root 'CHANGELOG.md'

if (-not (Test-Path -LiteralPath $PkgPath)) { throw "package.json not found under $Root" }

$pkgText = [System.IO.File]::ReadAllText($PkgPath)
$m = [regex]::Match($pkgText, '"version"\s*:\s*"([^"]+)"')
if (-not $m.Success) { throw 'cannot read "version" from package.json' }
$current = $m.Groups[1].Value

if ($Version -ne '') {
    $next = $Version.Trim()
} elseif ($NoBump) {
    $next = $current
} else {
    $parts = $current.Split('.')
    if ($parts.Length -ne 3) { throw "unexpected version format: $current" }
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    $patch = [int]$parts[2]
    switch ($Bump) {
        'major' { $major = $major + 1; $minor = 0; $patch = 0 }
        'minor' { $minor = $minor + 1; $patch = 0 }
        default { $patch = $patch + 1 }
    }
    $next = "$major.$minor.$patch"
}

if ($next -notmatch '^\d+\.\d+\.\d+$') { throw "version must look like 1.2.3, got: $next" }

$stamp  = Get-Date -Format 'yyyyMMdd'
$rel    = 'versions\v' + $next + '-' + $stamp
$target = Join-Path $Root $rel

if (Test-Path -LiteralPath $target) {
    if (-not $Force) {
        throw "snapshot already exists: $rel (pass -Force to overwrite, or pick another version)"
    }
    Remove-Item -LiteralPath $target -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $target | Out-Null

# 1) write the new version into package.json
if ($next -ne $current) {
    $replacement = '${1}' + $next + '${2}'
    $updated = [regex]::Replace($pkgText, '("version"\s*:\s*")[^"]+(")', $replacement, 1)
    if ($updated -eq $pkgText) { throw 'failed to replace "version" in package.json' }
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($PkgPath, $updated, $utf8)
}

# 2) copy the working tree (no snapshots, no build output, no VCS, no logs)
$rcArgs = @($Root, $target, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
foreach ($dir in @('versions', 'node_modules', '.git')) {
    $rcArgs += '/XD'
    $rcArgs += $dir
}
foreach ($pattern in @('*.tgz', '*.log')) {
    $rcArgs += '/XF'
    $rcArgs += $pattern
}
& robocopy @rcArgs | Out-Null
$rcCode = $LASTEXITCODE
if ($rcCode -ge 8) { throw "robocopy failed with exit code $rcCode" }

$files = @(Get-ChildItem -LiteralPath $target -Recurse -File -Force -ErrorAction SilentlyContinue)
$count = $files.Count
$bytes = 0
foreach ($f in $files) { $bytes = $bytes + $f.Length }

# 3) prepend a CHANGELOG entry
$today = Get-Date -Format 'yyyy-MM-dd'
$entry = New-Object System.Collections.Generic.List[string]
$entry.Add("## v$next - $today")
$entry.Add('')
if ($Note -ne '') { $entry.Add('- ' + $Note) } else { $entry.Add('- (no note)') }
$entry.Add('- snapshot: ' + $rel + ' (' + $count + ' files, ' + $bytes + ' bytes)')
$entry.Add('')

if (-not $NoLog) {
    if (Test-Path -LiteralPath $LogPath) {
        $raw = [System.IO.File]::ReadAllText($LogPath)
    } else {
        $raw = "# Changelog`r`n`r`n"
    }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in ($raw -split "`r?`n")) { $lines.Add($line) }

    $insertAt = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i].StartsWith('## ')) { $insertAt = $i; break }
    }
    if ($insertAt -lt 0) { $insertAt = $lines.Count }

    $out = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $insertAt; $i++) { $out.Add($lines[$i]) }
    while ($out.Count -gt 0 -and $out[$out.Count - 1].Trim() -eq '') { $out.RemoveAt($out.Count - 1) }
    $out.Add('')
    foreach ($line in $entry) { $out.Add($line) }
    for ($i = $insertAt; $i -lt $lines.Count; $i++) { $out.Add($lines[$i]) }

    $utf8n = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($LogPath, ($out -join "`r`n"), $utf8n)
}

Write-Output ('version  : ' + $current + ' -> ' + $next)
Write-Output ('snapshot : ' + (Join-Path $Root $rel))
Write-Output ('size     : ' + $count + ' files, ' + $bytes + ' bytes')
if ($NoLog) { Write-Output 'changelog: skipped (-NoLog)' } else { Write-Output ('changelog: ' + $LogPath) }
