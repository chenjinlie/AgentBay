#requires -Version 5.1
<#
.SYNOPSIS
Offline, same-machine switch and rollback for one AgentBay session directory.

.DESCRIPTION
Source must be exactly one of the current user's session directories:
  .codex\sessions
  .workbuddy\projects
  .gemini\antigravity\conversations

Switch (default is dry-run; add -Apply to change anything):
  1. Verify that no Codex, WorkBuddy, or Antigravity process is running.
  2. Copy the source directory into a new or empty local fixed-drive target.
  3. Verify every copied file with SHA-256 and verify the source did not change.
  4. Rename the original source to a retained old-copy path next to it.
  5. Create an NTFS junction at the original source path pointing at the target.
  6. Write a JSON manifest next to the target recording every file hash.

Rollback (default is dry-run; add -Apply to change anything):
  1. Read and validate the manifest.
  2. Verify that the original path is an NTFS junction to the recorded target.
  3. Compare target increments with the old copy and the baseline hashes.
  4. Copy target additions and modifications back into the old copy with SHA-256
     checks. Conflicting changes keep the old version and also save the target
     version as <name>.agentbay-incoming-<hash8>. Target deletions are not
     propagated, so old data is not lost.
  5. Remove only the junction and move the merged old copy back to the original
     path. The target is retained, so both ends remain on disk.

-Apply for switch and rollback both refuse to run while any of the three
clients is running. Dry-run reports the blocking state without changing data.

.SELF-TEST
-SelfTest uses only a new temporary synthetic directory and a synthetic user
profile. It does not read real session data and does not bypass the
running-client guard: Codex, WorkBuddy, and Antigravity must all be closed.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\p0Switch.ps1 `
  -Source "$env:USERPROFILE\.codex\sessions" `
  -Target "D:\AgentBayData\codex-sessions"

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\p0Switch.ps1 `
  -Source "$env:USERPROFILE\.codex\sessions" `
  -Target "D:\AgentBayData\codex-sessions" -Apply

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\p0Switch.ps1 `
  -Rollback -Manifest "D:\AgentBayData\codex-sessions.agentbay-switch.json" -Apply

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\p0Switch.ps1 -SelfTest
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Source,

    [Parameter(Position = 1)]
    [string]$Target,

    [switch]$Rollback,

    [string]$Manifest,

    [switch]$Apply,

    [switch]$SelfTest,

    [switch]$KeepTemp
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

$script:ManifestKind = 'agentbay-p0-switch-manifest'
$script:ManifestMaxBytes = 33554432
$script:CopyBufferSize = 1048576

function Get-NormalizedPath {
    param([string]$Path, [string]$Label)

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "${Label}: path is required"
    }
    if ($Path.IndexOf([char]0) -ge 0) {
        throw "${Label}: path contains NUL"
    }
    if ($Path -match '^[A-Za-z]:(?![\\/])') {
        throw "${Label}: drive-relative path is refused: $Path"
    }
    if (-not [System.IO.Path]::IsPathRooted($Path)) {
        throw "${Label}: absolute path is required: $Path"
    }
    if ($Path -match '^(\\\\|//)') {
        throw "${Label}: UNC/network path is refused: $Path"
    }

    try {
        $full = [System.IO.Path]::GetFullPath($Path)
    }
    catch {
        throw "${Label}: invalid path: $($_.Exception.Message)"
    }

    if ($full -notmatch '^[A-Za-z]:\\') {
        throw "${Label}: local drive path is required: $full"
    }

    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd([char[]]@('\', '/'))
    }
    return $full
}

function Test-IsFilesystemRoot {
    param([string]$Path)

    $root = [System.IO.Path]::GetPathRoot($Path)
    return [string]::Equals(
        $Path.TrimEnd([char[]]@('\', '/')),
        $root.TrimEnd([char[]]@('\', '/')),
        [System.StringComparison]::OrdinalIgnoreCase
    )
}

function Test-PathWithin {
    param([string]$Child, [string]$Parent)

    $childTrimmed = $Child.TrimEnd([char[]]@('\', '/'))
    $parentTrimmed = $Parent.TrimEnd([char[]]@('\', '/'))

    if ([string]::Equals($childTrimmed, $parentTrimmed, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }
    if ($childTrimmed.Length -le $parentTrimmed.Length) {
        return $false
    }
    if (-not $childTrimmed.StartsWith($parentTrimmed, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $false
    }
    return ($childTrimmed[$parentTrimmed.Length] -eq [System.IO.Path]::DirectorySeparatorChar)
}

function Test-IsReparseItem {
    param($Item)

    if ($null -eq $Item) {
        return $false
    }
    return (($Item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-ItemIfExists {
    param([string]$Path)

    try {
        return (Get-Item -LiteralPath $Path -Force -ErrorAction Stop)
    }
    catch {
        if (-not [System.IO.File]::Exists($Path) -and -not [System.IO.Directory]::Exists($Path)) {
            return $null
        }
        throw
    }
}

function Assert-NoReparseChain {
    param([string]$Path, [string]$Label)

    $root = [System.IO.Path]::GetPathRoot($Path)
    if ([string]::IsNullOrEmpty($root)) {
        throw "${Label}: path has no drive root: $Path"
    }

    $rootItem = Get-ItemIfExists $root
    if ($null -eq $rootItem) {
        throw "${Label}: drive root is unavailable: $root"
    }
    if (Test-IsReparseItem $rootItem) {
        throw "${Label}: drive root is a reparse point: $root"
    }

    $relative = $Path.Substring($root.Length)
    $current = $root
    foreach ($part in ($relative -split '[\\/]')) {
        if ([string]::IsNullOrEmpty($part)) {
            continue
        }
        $current = [System.IO.Path]::Combine($current, $part)
        $item = Get-ItemIfExists $current
        if ($null -eq $item) {
            break
        }
        if (Test-IsReparseItem $item) {
            throw "${Label}: path contains a junction, symlink, or reparse point: $current"
        }
    }
}

function Get-PlainItem {
    param(
        [string]$Path,
        [string]$Label,
        [switch]$Directory,
        [switch]$File
    )

    $normalized = Get-NormalizedPath $Path $Label
    Assert-NoReparseChain $normalized $Label
    $item = Get-ItemIfExists $normalized
    if ($null -eq $item) {
        throw "${Label}: path does not exist: $normalized"
    }
    if (Test-IsReparseItem $item) {
        throw "${Label}: path must not be a link or junction: $normalized"
    }
    if ($Directory -and -not $item.PSIsContainer) {
        throw "${Label}: path is not a directory: $normalized"
    }
    if ($File -and $item.PSIsContainer) {
        throw "${Label}: path is not a file: $normalized"
    }
    return $item
}

function Assert-LocalFixedVolume {
    param([string]$Path, [string]$Label)

    $root = [System.IO.Path]::GetPathRoot($Path)
    if ($root -notmatch '^[A-Za-z]:\\$') {
        throw "${Label}: must use a local drive path: $Path"
    }

    try {
        $drive = New-Object -TypeName System.IO.DriveInfo -ArgumentList $root
    }
    catch {
        throw "${Label}: cannot inspect drive ${root}: $($_.Exception.Message)"
    }

    if ($drive.DriveType -ne [System.IO.DriveType]::Fixed) {
        throw "${Label}: must be on a local fixed drive, got $($drive.DriveType): $Path"
    }
}

function Assert-NtfsVolume {
    param([string]$Path, [string]$Label)

    $root = [System.IO.Path]::GetPathRoot($Path)
    try {
        $drive = New-Object -TypeName System.IO.DriveInfo -ArgumentList $root
        $format = [string]$drive.DriveFormat
    }
    catch {
        throw "${Label}: cannot read filesystem type: $($_.Exception.Message)"
    }

    if ($format -ne 'NTFS') {
        throw "${Label}: requires an NTFS volume for the source junction, got '$format': $Path"
    }
}

function Assert-NotToolDataPath {
    param([string]$Path, [string]$ProfileRoot, [string]$Label)

    $homes = @(
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.codex')) "$Label codex home"),
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.workbuddy')) "$Label workbuddy home"),
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.gemini')) "$Label gemini home")
    )

    foreach ($home in $homes) {
        if (Test-PathWithin $Path $home) {
            throw "${Label}: must not be inside a tool data directory: $Path"
        }
    }
}

function Get-AllowedSourceRoots {
    param([string]$ProfileRoot)

    return @(
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.codex\sessions')) 'Codex session root'),
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.workbuddy\projects')) 'WorkBuddy session root'),
        (Get-NormalizedPath ([System.IO.Path]::Combine($ProfileRoot, '.gemini\antigravity\conversations')) 'Antigravity session root')
    )
}

function Assert-AllowedSourcePath {
    param([string]$Path, [string]$ProfileRoot)

    $allowed = @(Get-AllowedSourceRoots $ProfileRoot)
    foreach ($root in $allowed) {
        if ([string]::Equals($Path, $root, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $root
        }
    }

    throw "Source must be exactly one allowed session directory: $($allowed -join '; '). Got: $Path"
}

function Assert-SameUserOwner {
    param([string]$Path, [string]$Label)

    try {
        $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    }
    catch {
        throw "${Label}: cannot inspect the directory owner: $($_.Exception.Message)"
    }

    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $ownerSid = $null
    $ownerText = [string]$acl.Owner
    if (-not [string]::IsNullOrWhiteSpace($ownerText)) {
        if ([string]::Equals($ownerText, $identity.Name, [System.StringComparison]::OrdinalIgnoreCase)) {
            return
        }
        try {
            if ($ownerText -match '^S-1-') {
                $ownerSid = New-Object -TypeName System.Security.Principal.SecurityIdentifier -ArgumentList $ownerText
            }
            else {
                $account = New-Object -TypeName System.Security.Principal.NTAccount -ArgumentList $ownerText
                $ownerSid = $account.Translate([System.Security.Principal.SecurityIdentifier])
            }
        }
        catch {
            $ownerSid = $null
        }
    }

    if ($null -eq $ownerSid) {
        throw "${Label}: cannot confirm the directory owner is the current user: $Path"
    }
    if ($ownerSid.Value -eq $identity.User.Value) {
        return
    }
    foreach ($group in $identity.Groups) {
        if ($group.Value -eq $ownerSid.Value) {
            return
        }
    }

    throw "${Label}: directory is not owned by the current user or the current user's groups: $Path"
}

function Get-RealProfileRoot {
    $value = $env:USERPROFILE
    if ([string]::IsNullOrWhiteSpace($value)) {
        try {
            $value = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::UserProfile)
        }
        catch {
            $value = $null
        }
    }
    if ([string]::IsNullOrWhiteSpace($value)) {
        throw 'Cannot determine the current user profile directory'
    }
    return (Get-NormalizedPath $value 'User profile')
}

function Test-IsJunctionItem {
    param($Item)

    if ($null -eq $Item) {
        return $false
    }
    if (-not (Test-IsReparseItem $Item)) {
        return $false
    }
    $linkTypeProperty = $Item.PSObject.Properties['LinkType']
    if ($null -eq $linkTypeProperty -or $null -eq $linkTypeProperty.Value) {
        return $false
    }
    return ([string]$linkTypeProperty.Value -eq 'Junction')
}

function Get-JunctionTargetPath {
    param($Item)

    if ($null -eq $Item) {
        return $null
    }
    $targetProperty = $Item.PSObject.Properties['Target']
    if ($null -eq $targetProperty -or $null -eq $targetProperty.Value) {
        return $null
    }

    $raw = $targetProperty.Value
    if ($raw -isnot [string]) {
        $first = $null
        foreach ($value in $raw) {
            $first = [string]$value
            break
        }
        if ($null -eq $first) {
            return $null
        }
        $raw = $first
    }

    $text = ([string]$raw).Trim()
    if ($text.Length -eq 0) {
        return $null
    }
    if ($text.StartsWith('\??\')) {
        $text = $text.Substring(4)
    }
    elseif ($text.StartsWith('\\?\')) {
        $text = $text.Substring(4)
    }
    if (-not [System.IO.Path]::IsPathRooted($text)) {
        $parent = Split-Path -Parent $Item.FullName
        $text = [System.IO.Path]::Combine($parent, $text)
    }

    try {
        return ([System.IO.Path]::GetFullPath($text)).TrimEnd([char[]]@('\', '/'))
    }
    catch {
        return $null
    }
}

function Assert-JunctionPointsTo {
    param([string]$LinkPath, [string]$ExpectedTarget, [string]$Label)

    $item = Get-ItemIfExists $LinkPath
    if ($null -eq $item) {
        throw "${Label}: junction is missing: $LinkPath"
    }
    if (-not (Test-IsJunctionItem $item)) {
        throw "${Label}: path is not an NTFS junction: $LinkPath"
    }

    $actual = Get-JunctionTargetPath $item
    if ($null -eq $actual) {
        throw "${Label}: cannot read the junction target: $LinkPath"
    }

    $expected = $ExpectedTarget.TrimEnd([char[]]@('\', '/'))
    if (-not [string]::Equals($actual, $expected, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "${Label}: junction points to '$actual', expected '$expected'"
    }
}

function Remove-JunctionOnly {
    param([string]$LinkPath, [string]$ExpectedTarget, [string]$Label)

    $item = Get-ItemIfExists $LinkPath
    if ($null -eq $item) {
        return
    }
    if (-not (Test-IsJunctionItem $item)) {
        throw "${Label}: refusing to remove a non-junction path: $LinkPath"
    }

    $actual = Get-JunctionTargetPath $item
    $expected = $ExpectedTarget.TrimEnd([char[]]@('\', '/'))
    if ($null -eq $actual -or -not [string]::Equals($actual, $expected, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "${Label}: refusing to remove a junction with an unexpected target: $LinkPath"
    }

    [System.IO.Directory]::Delete($LinkPath, $false)
}

function ConvertTo-SafeRelative {
    param([string]$RelativePath, [string]$Label)

    if ([string]::IsNullOrEmpty($RelativePath)) {
        throw "${Label}: relative path is empty"
    }
    if ($RelativePath.IndexOf([char]0) -ge 0) {
        throw "${Label}: relative path contains NUL"
    }

    $normalized = $RelativePath.Replace('\', '/')
    if ($normalized.StartsWith('/') -or $normalized -match '^[A-Za-z]:') {
        throw "${Label}: relative path is absolute: $RelativePath"
    }

    $parts = $normalized -split '/'
    foreach ($part in $parts) {
        if ([string]::IsNullOrEmpty($part) -or $part -eq '.' -or $part -eq '..') {
            throw "${Label}: invalid relative path segment in '$RelativePath'"
        }
        if ($part.IndexOf(':') -ge 0) {
            throw "${Label}: relative path contains a colon: $RelativePath"
        }
        if ($part.EndsWith('.') -or $part.EndsWith(' ')) {
            throw "${Label}: relative path segment ends with dot or space: $RelativePath"
        }
        foreach ($character in $part.ToCharArray()) {
            $code = [int]$character
            if ($code -lt 32 -or $code -eq 127) {
                throw "${Label}: relative path contains a control character: $RelativePath"
            }
        }
        if ($part -match '^(?i)(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$') {
            throw "${Label}: relative path uses a reserved device name: $RelativePath"
        }
    }

    return ($parts -join '/')
}

function Join-RelativePath {
    param([string]$Root, [string]$RelativePath, [string]$Label)

    $safeRelative = ConvertTo-SafeRelative $RelativePath $Label
    $nativeRelative = $safeRelative.Replace('/', '\')
    $combined = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($Root, $nativeRelative))
    if (-not (Test-PathWithin $combined $Root)) {
        throw "${Label}: relative path escapes the root: $RelativePath"
    }
    return $combined
}

function Get-FileSha256Info {
    param([string]$Path, [string]$Label)

    try {
        $before = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    }
    catch {
        throw "${Label}: cannot read the file: $Path"
    }

    if (Test-IsReparseItem $before) {
        throw "${Label}: file is a link or reparse point: $Path"
    }
    if ($before.PSIsContainer) {
        throw "${Label}: expected a regular file: $Path"
    }

    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [System.IO.File]::Open(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::Read
        )
        try {
            $bytes = $sha.ComputeHash($stream)
        }
        finally {
            $stream.Dispose()
            $stream = $null
        }
    }
    finally {
        if ($null -ne $stream) {
            $stream.Dispose()
        }
        $sha.Dispose()
    }

    $after = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ((Test-IsReparseItem $after) -or $after.PSIsContainer) {
        throw "${Label}: file type changed during hashing: $Path"
    }
    if ([long]$after.Length -ne [long]$before.Length -or $after.LastWriteTimeUtc -ne $before.LastWriteTimeUtc) {
        throw "${Label}: file changed during hashing: $Path"
    }

    $hex = ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    return [pscustomobject]@{
        Sha256 = $hex
        Size = [long]$before.Length
        LastWriteTimeUtc = $before.LastWriteTimeUtc
    }
}

function Get-TreeSnapshot {
    param([string]$Root, [string]$Label)

    [void](Get-PlainItem -Path $Root -Label $Label -Directory)

    $directories = New-Object 'System.Collections.Generic.List[string]'
    $files = New-Object 'System.Collections.Generic.List[object]'
    $stack = New-Object 'System.Collections.Generic.Stack[object]'
    $stack.Push([pscustomobject]@{ Path = $Root; RelativePath = '' })

    while ($stack.Count -gt 0) {
        $current = $stack.Pop()
        try {
            $entries = [System.IO.Directory]::GetFileSystemEntries([string]$current.Path)
        }
        catch {
            throw "${Label}: cannot list directory '$($current.Path)': $($_.Exception.Message)"
        }

        foreach ($entry in @($entries | Sort-Object)) {
            $name = [System.IO.Path]::GetFileName([string]$entry)
            if ([string]::IsNullOrEmpty($name)) {
                continue
            }

            $relative = $name
            if (-not [string]::IsNullOrEmpty([string]$current.RelativePath)) {
                $relative = ([string]$current.RelativePath) + '/' + $name
            }

            $attributes = [System.IO.File]::GetAttributes([string]$entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "${Label}: contains a junction, symlink, or reparse point: $relative"
            }

            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) {
                $directories.Add($relative)
                $stack.Push([pscustomobject]@{ Path = [string]$entry; RelativePath = $relative })
            }
            else {
                $info = Get-FileSha256Info -Path ([string]$entry) -Label "$Label file"
                $files.Add([pscustomobject]@{
                    RelativePath = $relative
                    Size = [long]$info.Size
                    Sha256 = [string]$info.Sha256
                    LastWriteTimeUtc = $info.LastWriteTimeUtc
                })
            }
        }
    }

    return [pscustomobject]@{
        Files = [object[]]@($files | Sort-Object RelativePath)
        Directories = [object[]]@($directories | Sort-Object)
    }
}

function Assert-SnapshotsEqual {
    param($Expected, $Actual, [string]$What)

    $expectedFiles = @($Expected.Files)
    $actualFiles = @($Actual.Files)
    if ($expectedFiles.Count -ne $actualFiles.Count) {
        throw "${What}: file count mismatch ($($expectedFiles.Count) vs $($actualFiles.Count))"
    }

    $actualMap = @{}
    foreach ($file in $actualFiles) {
        $actualMap[[string]$file.RelativePath] = $file
    }
    if ($actualMap.Count -ne $expectedFiles.Count) {
        throw "${What}: duplicate or extra files were found"
    }

    foreach ($file in $expectedFiles) {
        $relative = [string]$file.RelativePath
        if (-not $actualMap.ContainsKey($relative)) {
            throw "${What}: missing file: $relative"
        }
        $actualFile = $actualMap[$relative]
        if ([long]$actualFile.Size -ne [long]$file.Size) {
            throw "${What}: size mismatch: $relative"
        }
        if (-not [string]::Equals([string]$actualFile.Sha256, [string]$file.Sha256, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "${What}: SHA-256 mismatch: $relative"
        }
    }

    $expectedDirectories = @($Expected.Directories)
    $actualDirectories = @($Actual.Directories)
    if ($expectedDirectories.Count -ne $actualDirectories.Count) {
        throw "${What}: directory count mismatch"
    }

    $actualDirMap = @{}
    foreach ($directory in $actualDirectories) {
        $actualDirMap[[string]$directory] = $true
    }
    foreach ($directory in $expectedDirectories) {
        if (-not $actualDirMap.ContainsKey([string]$directory)) {
            throw "${What}: missing directory: $directory"
        }
    }
}

function Get-SnapshotBytes {
    param($Snapshot)

    [long]$total = 0
    foreach ($file in @($Snapshot.Files)) {
        $total += [long]$file.Size
    }
    return $total
}

function Ensure-DirectoryPath {
    param(
        [string]$Path,
        [string]$Label,
        [System.Collections.Generic.List[string]]$CreatedDirs
    )

    $root = [System.IO.Path]::GetPathRoot($Path)
    if ([string]::IsNullOrEmpty($root)) {
        throw "${Label}: path has no drive root: $Path"
    }

    $current = $root
    $relative = $Path.Substring($root.Length)
    foreach ($part in ($relative -split '[\\/]')) {
        if ([string]::IsNullOrEmpty($part)) {
            continue
        }
        $current = [System.IO.Path]::Combine($current, $part)
        $item = Get-ItemIfExists $current
        if ($null -eq $item) {
            [void][System.IO.Directory]::CreateDirectory($current)
            $item = Get-ItemIfExists $current
            if ($null -eq $item) {
                throw "${Label}: could not create directory: $current"
            }
            if ((Test-IsReparseItem $item) -or -not $item.PSIsContainer) {
                throw "${Label}: created path is not a plain directory: $current"
            }
            if ($null -ne $CreatedDirs) {
                $CreatedDirs.Add($current)
            }
        }
        else {
            if (Test-IsReparseItem $item) {
                throw "${Label}: path contains a junction, symlink, or reparse point: $current"
            }
            if (-not $item.PSIsContainer) {
                throw "${Label}: path component is not a directory: $current"
            }
        }
    }
}

function Remove-CreatedTargetFiles {
    param(
        [System.Collections.Generic.List[string]]$CreatedFiles,
        [System.Collections.Generic.List[string]]$CreatedDirs
    )

    for ($index = $CreatedFiles.Count - 1; $index -ge 0; $index--) {
        $path = $CreatedFiles[$index]
        $item = Get-ItemIfExists $path
        if ($null -eq $item) {
            continue
        }
        if ((Test-IsReparseItem $item) -or $item.PSIsContainer) {
            continue
        }
        try {
            [System.IO.File]::Delete($path)
        }
        catch {
        }
    }

    for ($index = $CreatedDirs.Count - 1; $index -ge 0; $index--) {
        $path = $CreatedDirs[$index]
        $item = Get-ItemIfExists $path
        if ($null -eq $item) {
            continue
        }
        if ((Test-IsReparseItem $item) -or -not $item.PSIsContainer) {
            continue
        }
        try {
            $entries = @([System.IO.Directory]::GetFileSystemEntries($path))
            if ($entries.Count -eq 0) {
                [System.IO.Directory]::Delete($path, $false)
            }
        }
        catch {
        }
    }
}

function Remove-TreeNoFollow {
    param([string]$Path)

    $item = Get-ItemIfExists $Path
    if ($null -eq $item) {
        return
    }
    if (Test-IsReparseItem $item) {
        try {
            if ($item.PSIsContainer) {
                [System.IO.Directory]::Delete($Path, $false)
            }
            else {
                [System.IO.File]::Delete($Path)
            }
        }
        catch {
        }
        return
    }
    if ($item.PSIsContainer) {
        $children = @([System.IO.Directory]::GetFileSystemEntries($Path))
        foreach ($child in $children) {
            Remove-TreeNoFollow $child
        }
        try {
            [System.IO.Directory]::Delete($Path, $false)
        }
        catch {
        }
    }
    else {
        try {
            [System.IO.File]::Delete($Path)
        }
        catch {
        }
    }
}

function Copy-FileToNew {
    param(
        [string]$SourcePath,
        [string]$DestinationPath,
        [string]$ExpectedSha256,
        [long]$ExpectedSize,
        [string]$Label
    )

    try {
        $sourceItem = Get-Item -LiteralPath $SourcePath -Force -ErrorAction Stop
    }
    catch {
        throw "${Label}: cannot read source file: $SourcePath"
    }
    if ((Test-IsReparseItem $sourceItem) -or $sourceItem.PSIsContainer) {
        throw "${Label}: source is not a plain file: $SourcePath"
    }
    if ([long]$sourceItem.Length -ne $ExpectedSize) {
        throw "${Label}: source size changed before copy: $SourcePath"
    }
    if ($null -ne (Get-ItemIfExists $DestinationPath)) {
        throw "${Label}: destination already exists, refusing overwrite: $DestinationPath"
    }

    $inputStream = $null
    $outputStream = $null
    $created = $false
    try {
        $inputStream = [System.IO.File]::Open(
            $SourcePath,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::Read
        )
        $outputStream = [System.IO.File]::Open(
            $DestinationPath,
            [System.IO.FileMode]::CreateNew,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::None
        )
        $created = $true

        $buffer = [byte[]]::new($script:CopyBufferSize)
        [long]$total = 0
        while (($read = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $total += $read
            if ($total -gt $ExpectedSize) {
                throw "${Label}: source grew during copy: $SourcePath"
            }
            $outputStream.Write($buffer, 0, $read)
        }
        $outputStream.Flush()
        if ($total -ne $ExpectedSize) {
            throw "${Label}: source size mismatch during copy: $SourcePath"
        }

        $outputStream.Dispose()
        $outputStream = $null
        $inputStream.Dispose()
        $inputStream = $null

        $sourceAfter = Get-Item -LiteralPath $SourcePath -Force -ErrorAction Stop
        if ((Test-IsReparseItem $sourceAfter) -or $sourceAfter.PSIsContainer) {
            throw "${Label}: source type changed during copy: $SourcePath"
        }
        if ([long]$sourceAfter.Length -ne [long]$sourceItem.Length -or $sourceAfter.LastWriteTimeUtc -ne $sourceItem.LastWriteTimeUtc) {
            throw "${Label}: source changed during copy: $SourcePath"
        }

        [System.IO.File]::SetLastWriteTimeUtc($DestinationPath, $sourceItem.LastWriteTimeUtc)
        $check = Get-FileSha256Info -Path $DestinationPath -Label "${Label} copy"
        if ([long]$check.Size -ne $ExpectedSize -or -not [string]::Equals([string]$check.Sha256, $ExpectedSha256, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "${Label}: destination SHA-256 verification failed: $DestinationPath"
        }
    }
    catch {
        if ($null -ne $outputStream) {
            $outputStream.Dispose()
            $outputStream = $null
        }
        if ($null -ne $inputStream) {
            $inputStream.Dispose()
            $inputStream = $null
        }
        if ($created) {
            $partial = Get-ItemIfExists $DestinationPath
            if ($null -ne $partial -and -not (Test-IsReparseItem $partial) -and -not $partial.PSIsContainer) {
                try {
                    [System.IO.File]::Delete($DestinationPath)
                }
                catch {
                }
            }
        }
        throw
    }
}

function Write-ManifestExclusive {
    param([string]$Path, [object]$Document)

    $json = ConvertTo-Json -InputObject $Document -Depth 12
    $encoding = [System.Text.UTF8Encoding]::new($false)
    $bytes = $encoding.GetBytes($json + "`n")
    $stream = $null
    $created = $false
    try {
        $stream = [System.IO.File]::Open(
            $Path,
            [System.IO.FileMode]::CreateNew,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::None
        )
        $created = $true
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush()
    }
    catch {
        if ($null -ne $stream) {
            $stream.Dispose()
            $stream = $null
        }
        if ($created) {
            $partial = Get-ItemIfExists $Path
            if ($null -ne $partial -and -not (Test-IsReparseItem $partial) -and -not $partial.PSIsContainer) {
                try {
                    [System.IO.File]::Delete($Path)
                }
                catch {
                }
            }
        }
        throw
    }
    finally {
        if ($null -ne $stream) {
            $stream.Dispose()
        }
    }
}

function Get-RunningClientProcesses {
    try {
        $processes = @(Get-Process -ErrorAction Stop)
    }
    catch {
        throw "Cannot enumerate processes to enforce the offline client guard: $($_.Exception.Message)"
    }

    $found = New-Object 'System.Collections.Generic.List[object]'
    foreach ($process in $processes) {
        $name = [string]$process.ProcessName
        $path = $null
        try {
            $path = [string]$process.Path
        }
        catch {
            $path = $null
        }

        $isClient = $false
        if ($name -match '^(codex|workbuddy|antigravity)([ ._-].*)?$') {
            $isClient = $true
        }
        elseif ($name -match '^language_server$' -and -not [string]::IsNullOrWhiteSpace($path) -and $path -match '(?i)\\antigravity\\') {
            $isClient = $true
        }
        elseif (-not [string]::IsNullOrWhiteSpace($path) -and $path -match '(?i)\\(codex|workbuddy|antigravity)\\') {
            $isClient = $true
        }

        if ($isClient) {
            $found.Add([pscustomobject]@{
                Name = $name
                Id = [int]$process.Id
            })
        }
    }

    return @($found | Sort-Object Name, Id)
}

function Get-RunningClientSummary {
    param($Running)

    $parts = @()
    foreach ($process in @($Running)) {
        $parts += ("{0}[{1}]" -f ([string]$process.Name), ([int]$process.Id))
    }
    return ($parts -join ', ')
}

function Get-NewOldCopyPath {
    param([string]$SourcePath)

    $parent = Split-Path -Parent $SourcePath
    $leaf = Split-Path -Leaf $SourcePath
    $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')
    $base = [System.IO.Path]::Combine($parent, $leaf + '.agentbay-old-' + $stamp)
    $candidate = $base
    $counter = 2
    while ($null -ne (Get-ItemIfExists $candidate)) {
        $candidate = $base + '-' + $counter
        $counter++
    }
    return (Get-NormalizedPath $candidate 'Old copy destination')
}

function Resolve-SwitchManifestPath {
    param(
        [string]$ManifestRaw,
        [string]$TargetPath,
        [string]$SourcePath,
        [string]$ProfileRoot
    )

    if ([string]::IsNullOrWhiteSpace($ManifestRaw)) {
        $path = Get-NormalizedPath ($TargetPath + '.agentbay-switch.json') 'Manifest'
    }
    else {
        $path = Get-NormalizedPath $ManifestRaw 'Manifest'
    }

    if (Test-IsFilesystemRoot $path) {
        throw "Manifest: must not be a filesystem root: $path"
    }
    Assert-NotToolDataPath $path $ProfileRoot 'Manifest'
    Assert-LocalFixedVolume $path 'Manifest'
    if (Test-PathWithin $path $TargetPath) {
        throw "Manifest: must not be inside the target directory: $path"
    }
    if (Test-PathWithin $path $SourcePath) {
        throw "Manifest: must not be inside the source directory: $path"
    }
    if (Test-PathWithin $ProfileRoot $path) {
        throw "Manifest: must not be the user profile root or an ancestor of it: $path"
    }
    Assert-NoReparseChain $path 'Manifest'

    $parent = Split-Path -Parent $path
    if ([string]::IsNullOrWhiteSpace($parent)) {
        throw "Manifest: path has no parent: $path"
    }
    $parentNormalized = Get-NormalizedPath $parent 'Manifest parent'
    Assert-NoReparseChain $parentNormalized 'Manifest parent'
    [void](Get-PlainItem -Path $parentNormalized -Label 'Manifest parent' -Directory)

    if ($null -ne (Get-ItemIfExists $path)) {
        throw "Manifest: already exists, refusing to overwrite: $path"
    }
    return $path
}

function Get-ManifestProperty {
    param($Document, [string]$Name)

    $property = $Document.PSObject.Properties[$Name]
    if ($null -eq $property) {
        throw "Manifest: missing field '$Name'"
    }
    return $property.Value
}

function Read-SwitchManifest {
    param([string]$ManifestPath, [string]$ProfileRoot)

    $path = Get-NormalizedPath $ManifestPath 'Manifest'
    if (Test-IsFilesystemRoot $path) {
        throw "Manifest: must not be a filesystem root: $path"
    }
    Assert-LocalFixedVolume $path 'Manifest'
    Assert-NoReparseChain $path 'Manifest'
    $item = Get-PlainItem -Path $path -Label 'Manifest' -File
    if ([long]$item.Length -gt $script:ManifestMaxBytes) {
        throw "Manifest: file is too large: $path"
    }

    try {
        $text = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
    }
    catch {
        throw "Manifest: cannot read file: $($_.Exception.Message)"
    }
    try {
        $document = $text | ConvertFrom-Json
    }
    catch {
        throw "Manifest: invalid JSON: $($_.Exception.Message)"
    }
    if ($null -eq $document) {
        throw 'Manifest: JSON document is empty'
    }

    $version = Get-ManifestProperty $document 'version'
    if (-not (($version -is [int]) -or ($version -is [long])) -or [int]$version -ne 1) {
        throw 'Manifest: unsupported version'
    }
    $kind = [string](Get-ManifestProperty $document 'kind')
    if ($kind -ne $script:ManifestKind) {
        throw 'Manifest: unsupported kind'
    }

    $source = Get-NormalizedPath ([string](Get-ManifestProperty $document 'source')) 'Manifest source'
    [void](Assert-AllowedSourcePath $source $ProfileRoot)
    Assert-LocalFixedVolume $source 'Manifest source'
    Assert-NtfsVolume $source 'Manifest source'
    $sourceParent = Get-NormalizedPath (Split-Path -Parent $source) 'Manifest source parent'
    Assert-NoReparseChain $sourceParent 'Manifest source parent'

    $target = Get-NormalizedPath ([string](Get-ManifestProperty $document 'target')) 'Manifest target'
    if (Test-IsFilesystemRoot $target) {
        throw "Manifest target: must not be a filesystem root: $target"
    }
    Assert-NotToolDataPath $target $ProfileRoot 'Manifest target'
    Assert-LocalFixedVolume $target 'Manifest target'
    if ((Test-PathWithin $target $source) -or (Test-PathWithin $source $target)) {
        throw 'Manifest: source and target must not overlap'
    }

    $oldCopy = Get-NormalizedPath ([string](Get-ManifestProperty $document 'oldCopy')) 'Manifest old copy'
    $oldParent = Get-NormalizedPath (Split-Path -Parent $oldCopy) 'Manifest old copy parent'
    if (-not [string]::Equals($sourceParent, $oldParent, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Manifest: old copy must be a sibling of the source directory'
    }
    $sourceLeaf = Split-Path -Leaf $source
    $oldLeaf = Split-Path -Leaf $oldCopy
    if (-not $oldLeaf.StartsWith($sourceLeaf + '.agentbay-old-', [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Manifest: old copy is not a recorded AgentBay retained copy of the source'
    }
    if ([string]::Equals($oldCopy, $source, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'Manifest: old copy and source must differ'
    }
    Assert-LocalFixedVolume $oldCopy 'Manifest old copy'

    if ((Test-PathWithin $path $target) -or (Test-PathWithin $path $source) -or (Test-PathWithin $path $oldCopy)) {
        throw 'Manifest: file must not be inside the source, target, or old copy directory'
    }
    Assert-NotToolDataPath $path $ProfileRoot 'Manifest file'

    $entryValue = Get-ManifestProperty $document 'entries'
    if ($null -eq $entryValue) {
        throw 'Manifest: entries is null'
    }
    $entryArray = @($entryValue)
    if ($entryArray.Count -gt 200000) {
        throw 'Manifest: too many file entries'
    }

    $entries = @()
    $baseline = @{}
    [long]$totalBytes = 0
    foreach ($rawEntry in $entryArray) {
        if ($null -eq $rawEntry) {
            throw 'Manifest: file entry is null'
        }
        $rawRelative = Get-ManifestProperty $rawEntry 'relativePath'
        if ($rawRelative -isnot [string]) {
            throw 'Manifest: relativePath is not a string'
        }
        $relative = ConvertTo-SafeRelative -RelativePath $rawRelative -Label 'Manifest entry'
        if ($baseline.ContainsKey($relative)) {
            throw "Manifest: duplicate file entry: $relative"
        }
        $rawSize = Get-ManifestProperty $rawEntry 'size'
        if (-not (($rawSize -is [int]) -or ($rawSize -is [long])) -or [long]$rawSize -lt 0) {
            throw "Manifest: invalid size for $relative"
        }
        $rawSha = Get-ManifestProperty $rawEntry 'sha256'
        if ($rawSha -isnot [string] -or $rawSha -notmatch '^[0-9a-fA-F]{64}$') {
            throw "Manifest: invalid SHA-256 for $relative"
        }
        $entry = [pscustomobject]@{
            RelativePath = $relative
            Size = [long]$rawSize
            Sha256 = ([string]$rawSha).ToLowerInvariant()
        }
        $entries += $entry
        $baseline[$relative] = $entry
        $totalBytes += [long]$rawSize
    }

    $directoryValue = Get-ManifestProperty $document 'directories'
    if ($null -eq $directoryValue) {
        throw 'Manifest: directories is null'
    }
    $directoryArray = @($directoryValue)
    if ($directoryArray.Count -gt 200000) {
        throw 'Manifest: too many directory entries'
    }
    $directories = @()
    $directorySet = @{}
    foreach ($rawDirectory in $directoryArray) {
        if ($rawDirectory -isnot [string]) {
            throw 'Manifest: directory entry is not a string'
        }
        $directory = ConvertTo-SafeRelative -RelativePath $rawDirectory -Label 'Manifest directory'
        if ($directorySet.ContainsKey($directory)) {
            throw "Manifest: duplicate directory entry: $directory"
        }
        if ($baseline.ContainsKey($directory)) {
            throw "Manifest: path is both a file and a directory: $directory"
        }
        $directorySet[$directory] = $true
        $directories += $directory
    }
    foreach ($relative in $baseline.Keys) {
        if ($directorySet.ContainsKey([string]$relative)) {
            throw "Manifest: path is both a file and a directory: $relative"
        }
    }

    $totalsProperty = $document.PSObject.Properties['totals']
    if ($null -ne $totalsProperty -and $null -ne $totalsProperty.Value) {
        $totals = $totalsProperty.Value
        $totalFiles = Get-ManifestProperty $totals 'files'
        $totalSize = Get-ManifestProperty $totals 'bytes'
        if ([int]$totalFiles -ne $entries.Count -or [long]$totalSize -ne $totalBytes) {
            throw 'Manifest: totals do not match entries'
        }
    }

    return [pscustomobject]@{
        Path = $path
        Source = $source
        Target = $target
        OldCopy = $oldCopy
        Entries = [object[]]$entries
        Directories = [object[]]$directories
        Baseline = $baseline
    }
}

function Get-ConflictRelativePath {
    param(
        [string]$RelativePath,
        [string]$TargetSha256,
        [hashtable]$Reserved
    )

    $slash = $RelativePath.LastIndexOf('/')
    $dirPart = ''
    $leaf = $RelativePath
    if ($slash -ge 0) {
        $dirPart = $RelativePath.Substring(0, $slash)
        $leaf = $RelativePath.Substring($slash + 1)
    }

    $suffix = '.agentbay-incoming-' + $TargetSha256.Substring(0, 8)
    $maxBase = 220 - $suffix.Length
    if ($leaf.Length -gt $maxBase) {
        $leaf = $leaf.Substring(0, $maxBase)
    }

    $baseRelative = $leaf + $suffix
    if (-not [string]::IsNullOrEmpty($dirPart)) {
        $baseRelative = $dirPart + '/' + $baseRelative
    }

    $candidate = $baseRelative
    $counter = 2
    while ($Reserved.ContainsKey($candidate)) {
        $candidate = $baseRelative + '-' + $counter
        $counter++
    }
    $Reserved[$candidate] = $true
    return $candidate
}

function Invoke-SwitchCore {
    param(
        [string]$SourceRaw,
        [string]$TargetRaw,
        [string]$ManifestRaw,
        [switch]$Apply,
        [string]$ProfileRoot
    )

    $profile = Get-NormalizedPath $ProfileRoot 'Profile root'
    $running = @(Get-RunningClientProcesses)
    if ($Apply -and $running.Count -gt 0) {
        throw "Refusing switch: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
    }

    $source = Get-NormalizedPath $SourceRaw 'Source'
    [void](Assert-AllowedSourcePath $source $profile)
    Assert-NoReparseChain $source 'Source'
    Assert-LocalFixedVolume $source 'Source'
    Assert-NtfsVolume $source 'Source'
    [void](Get-PlainItem -Path $source -Label 'Source' -Directory)

    $target = Get-NormalizedPath $TargetRaw 'Target'
    if (Test-IsFilesystemRoot $target) {
        throw "Target: must not be a filesystem root: $target"
    }
    Assert-NotToolDataPath $target $profile 'Target'
    Assert-LocalFixedVolume $target 'Target'
    if ([string]::Equals($target, $profile, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Target: must not be the user profile root: $target"
    }
    if ((Test-PathWithin $target $source) -or (Test-PathWithin $source $target)) {
        throw "Target: must not overlap the source session directory: $target"
    }
    Assert-NoReparseChain $target 'Target'

    $targetParent = Split-Path -Parent $target
    if ([string]::IsNullOrWhiteSpace($targetParent)) {
        throw "Target: path has no parent: $target"
    }
    $targetParentNormalized = Get-NormalizedPath $targetParent 'Target parent'
    Assert-NoReparseChain $targetParentNormalized 'Target parent'
    [void](Get-PlainItem -Path $targetParentNormalized -Label 'Target parent' -Directory)

    $targetItem = Get-ItemIfExists $target
    $targetExists = ($null -ne $targetItem)
    if ($targetExists) {
        if ((Test-IsReparseItem $targetItem) -or -not $targetItem.PSIsContainer) {
            throw "Target: must be a plain directory, not a file or reparse point: $target"
        }
        $entries = @([System.IO.Directory]::GetFileSystemEntries($target))
        if ($entries.Count -gt 0) {
            throw "Target: directory must be new or empty: $target"
        }
        Assert-SameUserOwner -Path $target -Label 'Target'
    }

    $manifestPath = Resolve-SwitchManifestPath -ManifestRaw $ManifestRaw -TargetPath $target -SourcePath $source -ProfileRoot $profile
    $oldCopy = Get-NewOldCopyPath $source
    Assert-NoReparseChain $oldCopy 'Old copy destination'
    if ($null -ne (Get-ItemIfExists $oldCopy)) {
        throw "Old copy destination already exists: $oldCopy"
    }

    $snapshot = Get-TreeSnapshot -Root $source -Label 'Source'
    if (@($snapshot.Files).Count -eq 0 -and @($snapshot.Directories).Count -eq 0) {
        throw "Source: session directory is empty: $source"
    }
    [long]$totalBytes = Get-SnapshotBytes $snapshot

    if (-not $Apply) {
        $blockedReason = $null
        if ($running.Count -gt 0) {
            $blockedReason = "Clients running: $(Get-RunningClientSummary $running)"
        }
        return [ordered]@{
            ok = $true
            command = 'switch'
            applied = $false
            preview = $true
            source = $source
            target = $target
            oldCopy = $oldCopy
            manifest = $manifestPath
            files = @($snapshot.Files).Count
            directories = @($snapshot.Directories).Count
            bytes = $totalBytes
            runningClients = @($running | ForEach-Object { [ordered]@{ name = [string]$_.Name; id = [int]$_.Id } })
            canApply = ($running.Count -eq 0)
            blockedReason = $blockedReason
            note = 'Dry-run only; no target, copy, old copy, junction, or manifest was created. Re-run with -Apply after closing all three clients.'
        }
    }

    $createdFiles = New-Object 'System.Collections.Generic.List[string]'
    $createdDirs = New-Object 'System.Collections.Generic.List[string]'
    $renamed = $false
    $junctionCreated = $false
    $manifestWritten = $false

    try {
        $running = @(Get-RunningClientProcesses)
        if ($running.Count -gt 0) {
            throw "Refusing switch: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
        }

        if (-not $targetExists) {
            Ensure-DirectoryPath -Path $target -Label 'Target' -CreatedDirs $createdDirs
        }
        $targetNow = Get-ItemIfExists $target
        if ($null -eq $targetNow -or (Test-IsReparseItem $targetNow) -or -not $targetNow.PSIsContainer) {
            throw "Target: directory is not available as a plain directory: $target"
        }
        $targetEntriesNow = @([System.IO.Directory]::GetFileSystemEntries($target))
        if ($targetEntriesNow.Count -gt 0) {
            throw "Target: directory is no longer empty: $target"
        }
        Assert-SameUserOwner -Path $target -Label 'Target'

        foreach ($directoryRelative in @($snapshot.Directories)) {
            $relative = ConvertTo-SafeRelative -RelativePath ([string]$directoryRelative) -Label 'Source directory'
            $directoryPath = Join-RelativePath -Root $target -RelativePath $relative -Label 'Target subdirectory'
            Ensure-DirectoryPath -Path $directoryPath -Label 'Target subdirectory' -CreatedDirs $createdDirs
        }

        foreach ($file in @($snapshot.Files)) {
            $relative = ConvertTo-SafeRelative -RelativePath ([string]$file.RelativePath) -Label 'Source file'
            $sourceFile = Join-RelativePath -Root $source -RelativePath $relative -Label 'Source file'
            $targetFile = Join-RelativePath -Root $target -RelativePath $relative -Label 'Target file'
            Copy-FileToNew -SourcePath $sourceFile -DestinationPath $targetFile -ExpectedSha256 ([string]$file.Sha256) -ExpectedSize ([long]$file.Size) -Label 'Target copy'
            $createdFiles.Add($targetFile)
        }

        $targetSnapshot = Get-TreeSnapshot -Root $target -Label 'Target copy'
        Assert-SnapshotsEqual -Expected $snapshot -Actual $targetSnapshot -What 'Target copy verification'
        $sourceSnapshotAfter = Get-TreeSnapshot -Root $source -Label 'Source recheck'
        Assert-SnapshotsEqual -Expected $snapshot -Actual $sourceSnapshotAfter -What 'Source stability verification'

        $running = @(Get-RunningClientProcesses)
        if ($running.Count -gt 0) {
            throw "Refusing switch: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
        }

        [System.IO.Directory]::Move($source, $oldCopy)
        $renamed = $true

        $junctionCreated = $true
        New-Item -ItemType Junction -Path $source -Target $target -ErrorAction Stop | Out-Null
        Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Switch'

        $manifestDocument = [ordered]@{
            version = 1
            kind = $script:ManifestKind
            createdAt = [DateTime]::UtcNow.ToString('o')
            source = $source
            target = $target
            oldCopy = $oldCopy
            junction = $source
            entries = @($snapshot.Files | ForEach-Object {
                [ordered]@{
                    relativePath = [string]$_.RelativePath
                    size = [long]$_.Size
                    sha256 = [string]$_.Sha256
                }
            })
            directories = @($snapshot.Directories | ForEach-Object { [string]$_ })
            totals = [ordered]@{
                files = @($snapshot.Files).Count
                bytes = $totalBytes
            }
        }
        Write-ManifestExclusive -Path $manifestPath -Document $manifestDocument
        $manifestWritten = $true

        Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Switch final'
        [void](Get-PlainItem -Path $oldCopy -Label 'Old copy' -Directory)
        $targetFinal = Get-ItemIfExists $target
        if ($null -eq $targetFinal -or (Test-IsReparseItem $targetFinal) -or -not $targetFinal.PSIsContainer) {
            throw "Target: disappeared or changed during switch: $target"
        }

        return [ordered]@{
            ok = $true
            command = 'switch'
            applied = $true
            preview = $false
            source = $source
            target = $target
            oldCopy = $oldCopy
            manifest = $manifestPath
            junction = $source
            junctionType = 'NTFS Junction'
            files = @($snapshot.Files).Count
            directories = @($snapshot.Directories).Count
            bytes = $totalBytes
            runningClients = @()
            note = 'Switch complete. Source path is an NTFS junction to the verified target; old copy retained; manifest records every file hash for rollback.'
        }
    }
    catch {
        $failure = $_.Exception.Message
        $cleanupErrors = @()

        try {
            if ($junctionCreated) {
                $item = Get-ItemIfExists $source
                if (Test-IsJunctionItem $item) {
                    $actual = Get-JunctionTargetPath $item
                    $expected = $target.TrimEnd([char[]]@('\', '/'))
                    if ($null -ne $actual -and [string]::Equals($actual, $expected, [System.StringComparison]::OrdinalIgnoreCase)) {
                        Remove-JunctionOnly -LinkPath $source -ExpectedTarget $target -Label 'Undo switch'
                    }
                }
            }
        }
        catch {
            $cleanupErrors += "remove junction: $($_.Exception.Message)"
        }

        try {
            if ($renamed) {
                if ($null -eq (Get-ItemIfExists $source) -and $null -ne (Get-ItemIfExists $oldCopy)) {
                    [System.IO.Directory]::Move($oldCopy, $source)
                }
            }
        }
        catch {
            $cleanupErrors += "restore old copy: $($_.Exception.Message)"
        }

        try {
            if ($manifestWritten) {
                $manifestItem = Get-ItemIfExists $manifestPath
                if ($null -ne $manifestItem -and -not (Test-IsReparseItem $manifestItem) -and -not $manifestItem.PSIsContainer) {
                    [System.IO.File]::Delete($manifestPath)
                }
            }
        }
        catch {
            $cleanupErrors += "remove manifest: $($_.Exception.Message)"
        }

        try {
            $stillLinked = $false
            $sourceNow = Get-ItemIfExists $source
            if (Test-IsJunctionItem $sourceNow) {
                $sourceTargetNow = Get-JunctionTargetPath $sourceNow
                $expectedTargetNow = $target.TrimEnd([char[]]@('\', '/'))
                if ($null -ne $sourceTargetNow -and [string]::Equals($sourceTargetNow, $expectedTargetNow, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $stillLinked = $true
                }
            }
            if ($stillLinked) {
                $cleanupErrors += 'target cleanup skipped because the source junction is still linked to the target'
            }
            else {
                Remove-CreatedTargetFiles -CreatedFiles $createdFiles -CreatedDirs $createdDirs
            }
        }
        catch {
            $cleanupErrors += "clean target: $($_.Exception.Message)"
        }

        if ($cleanupErrors.Count -gt 0) {
            throw "Switch failed: $failure; cleanup issues: $($cleanupErrors -join '; ')"
        }
        throw
    }
}

function Invoke-RollbackCore {
    param(
        [string]$ManifestRaw,
        [switch]$Apply,
        [string]$ProfileRoot
    )

    $profile = Get-NormalizedPath $ProfileRoot 'Profile root'
    $running = @(Get-RunningClientProcesses)
    if ($Apply -and $running.Count -gt 0) {
        throw "Refusing rollback: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
    }

    $manifest = Read-SwitchManifest -ManifestPath $ManifestRaw -ProfileRoot $profile
    $source = [string]$manifest.Source
    $target = [string]$manifest.Target
    $oldCopy = [string]$manifest.OldCopy

    $sourceParent = Split-Path -Parent $source
    Assert-NoReparseChain $sourceParent 'Source parent'
    $sourceItem = Get-ItemIfExists $source
    if ($null -eq $sourceItem) {
        throw "Rollback: source path is missing: $source"
    }
    if (-not (Test-IsJunctionItem $sourceItem)) {
        throw "Rollback: source path is not the expected NTFS junction (already rolled back?): $source"
    }
    Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Rollback precheck'

    [void](Get-PlainItem -Path $target -Label 'Rollback target' -Directory)
    Assert-LocalFixedVolume $target 'Rollback target'
    Assert-NotToolDataPath $target $profile 'Rollback target'
    [void](Get-PlainItem -Path $oldCopy -Label 'Rollback old copy' -Directory)
    Assert-LocalFixedVolume $oldCopy 'Rollback old copy'

    $targetSnapshot = Get-TreeSnapshot -Root $target -Label 'Rollback target'
    $oldSnapshot = Get-TreeSnapshot -Root $oldCopy -Label 'Rollback old copy'

    $targetMap = @{}
    foreach ($file in @($targetSnapshot.Files)) {
        $targetMap[[string]$file.RelativePath] = $file
    }
    $oldMap = @{}
    foreach ($file in @($oldSnapshot.Files)) {
        $oldMap[[string]$file.RelativePath] = $file
    }
    $oldDirectorySet = @{}
    foreach ($directory in @($oldSnapshot.Directories)) {
        $oldDirectorySet[[string]$directory] = $true
    }

    $baseline = $manifest.Baseline
    $allKeys = @{}
    foreach ($key in $baseline.Keys) {
        $allKeys[[string]$key] = $true
    }
    foreach ($key in $targetMap.Keys) {
        $allKeys[[string]$key] = $true
    }
    foreach ($key in $oldMap.Keys) {
        $allKeys[[string]$key] = $true
    }

    $reserved = @{}
    foreach ($file in @($targetSnapshot.Files)) {
        $reserved[[string]$file.RelativePath] = $true
    }
    foreach ($file in @($oldSnapshot.Files)) {
        $reserved[[string]$file.RelativePath] = $true
    }
    foreach ($directory in @($targetSnapshot.Directories)) {
        $reserved[[string]$directory] = $true
    }
    foreach ($directory in @($oldSnapshot.Directories)) {
        $reserved[[string]$directory] = $true
    }
    foreach ($key in $baseline.Keys) {
        $reserved[[string]$key] = $true
    }

    $counts = [ordered]@{
        same = 0
        copyIncoming = 0
        bringNew = 0
        bringModified = 0
        conflict = 0
        keepOld = 0
        keepOldOnly = 0
        keepOldMissing = 0
        absent = 0
    }
    $mutations = New-Object 'System.Collections.Generic.List[object]'
    $conflicts = New-Object 'System.Collections.Generic.List[object]'

    foreach ($relative in @($allKeys.Keys | Sort-Object)) {
        $targetExists = $targetMap.ContainsKey($relative)
        $oldExists = $oldMap.ContainsKey($relative)
        $baselineExists = $baseline.ContainsKey($relative)
        $action = $null

        if ($targetExists) {
            $targetFile = $targetMap[$relative]
            if ($oldExists) {
                $oldFile = $oldMap[$relative]
                $sameBytes = ([long]$targetFile.Size -eq [long]$oldFile.Size) -and
                    [string]::Equals([string]$targetFile.Sha256, [string]$oldFile.Sha256, [System.StringComparison]::OrdinalIgnoreCase)
                if ($sameBytes) {
                    $action = 'same'
                }
                elseif ($baselineExists) {
                    $baseFile = $baseline[$relative]
                    $targetChanged = -not (
                        ([long]$targetFile.Size -eq [long]$baseFile.Size) -and
                        [string]::Equals([string]$targetFile.Sha256, [string]$baseFile.Sha256, [System.StringComparison]::OrdinalIgnoreCase)
                    )
                    $oldChanged = -not (
                        ([long]$oldFile.Size -eq [long]$baseFile.Size) -and
                        [string]::Equals([string]$oldFile.Sha256, [string]$baseFile.Sha256, [System.StringComparison]::OrdinalIgnoreCase)
                    )
                    if (-not $oldChanged) {
                        $action = 'copyIncoming'
                    }
                    elseif (-not $targetChanged) {
                        $action = 'keepOld'
                    }
                    else {
                        $action = 'conflict'
                    }
                }
                else {
                    $action = 'conflict'
                }
            }
            else {
                if ($baselineExists) {
                    $baseFile = $baseline[$relative]
                    $targetChanged = -not (
                        ([long]$targetFile.Size -eq [long]$baseFile.Size) -and
                        [string]::Equals([string]$targetFile.Sha256, [string]$baseFile.Sha256, [System.StringComparison]::OrdinalIgnoreCase)
                    )
                    if ($targetChanged) {
                        $action = 'bringModified'
                    }
                    else {
                        $action = 'keepOldMissing'
                    }
                }
                else {
                    $action = 'bringNew'
                }
            }
        }
        else {
            if ($oldExists) {
                $action = 'keepOldOnly'
            }
            else {
                $action = 'absent'
            }
        }

        $counts[$action] = [int]$counts[$action] + 1

        if ($action -eq 'copyIncoming' -or $action -eq 'bringNew' -or $action -eq 'bringModified' -or $action -eq 'conflict') {
            $destinationRelative = $relative
            $replace = ($action -eq 'copyIncoming')
            $oldSha = $null
            $oldSize = [long]0

            if ($replace) {
                $oldSha = [string]$oldMap[$relative].Sha256
                $oldSize = [long]$oldMap[$relative].Size
            }
            if ($action -eq 'conflict') {
                $destinationRelative = Get-ConflictRelativePath -RelativePath $relative -TargetSha256 ([string]$targetMap[$relative].Sha256) -Reserved $reserved
                $conflicts.Add([ordered]@{
                    relativePath = $relative
                    conflictRelativePath = $destinationRelative
                    targetSha256 = [string]$targetMap[$relative].Sha256
                })
            }

            $mutations.Add([ordered]@{
                action = $action
                relativePath = $relative
                destinationRelativePath = $destinationRelative
                targetSha256 = [string]$targetMap[$relative].Sha256
                targetSize = [long]$targetMap[$relative].Size
                replace = $replace
                oldSha256 = $oldSha
                oldSize = $oldSize
            })
        }
    }

    $directoriesToCreate = @()
    foreach ($directory in @($targetSnapshot.Directories)) {
        $directoryRelative = [string]$directory
        if (-not $oldDirectorySet.ContainsKey($directoryRelative)) {
            $directoriesToCreate += $directoryRelative
        }
    }

    if (-not $Apply) {
        $blockedReason = $null
        if ($running.Count -gt 0) {
            $blockedReason = "Clients running: $(Get-RunningClientSummary $running)"
        }
        return [ordered]@{
            ok = $true
            command = 'rollback'
            applied = $false
            preview = $true
            manifest = $manifest.Path
            source = $source
            target = $target
            oldCopy = $oldCopy
            filesAnalyzed = $allKeys.Count
            filesToWrite = $mutations.Count
            directoriesToCreate = $directoriesToCreate.Count
            counts = $counts
            conflicts = @($conflicts | ForEach-Object { $_ })
            runningClients = @($running | ForEach-Object { [ordered]@{ name = [string]$_.Name; id = [int]$_.Id } })
            canApply = ($running.Count -eq 0)
            blockedReason = $blockedReason
            note = 'Dry-run only; source junction, old copy, target, and manifest were not modified. Re-run with -Apply after closing all three clients.'
        }
    }

    $createdDirs = New-Object 'System.Collections.Generic.List[string]'
    $junctionRemoved = $false
    $restored = $false

    try {
        $running = @(Get-RunningClientProcesses)
        if ($running.Count -gt 0) {
            throw "Refusing rollback: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
        }

        foreach ($directoryRelative in @($directoriesToCreate | Sort-Object)) {
            $relative = ConvertTo-SafeRelative -RelativePath ([string]$directoryRelative) -Label 'Rollback directory'
            $directoryPath = Join-RelativePath -Root $oldCopy -RelativePath $relative -Label 'Rollback directory'
            Ensure-DirectoryPath -Path $directoryPath -Label 'Rollback directory' -CreatedDirs $createdDirs
        }

        foreach ($mutation in $mutations) {
            $relative = ConvertTo-SafeRelative -RelativePath ([string]$mutation['relativePath']) -Label 'Rollback target file'
            $targetFile = Join-RelativePath -Root $target -RelativePath $relative -Label 'Rollback target file'
            $destinationRelative = ConvertTo-SafeRelative -RelativePath ([string]$mutation['destinationRelativePath']) -Label 'Rollback destination file'
            $destinationFile = Join-RelativePath -Root $oldCopy -RelativePath $destinationRelative -Label 'Rollback destination file'
            $destinationParent = Split-Path -Parent $destinationFile
            Ensure-DirectoryPath -Path $destinationParent -Label 'Rollback destination directory' -CreatedDirs $createdDirs

            $replace = [bool]$mutation['replace']
            if ($replace) {
                $currentItem = Get-ItemIfExists $destinationFile
                if ($null -eq $currentItem -or (Test-IsReparseItem $currentItem) -or $currentItem.PSIsContainer) {
                    throw "Rollback: destination changed before overwrite: $destinationRelative"
                }
                $currentHash = Get-FileSha256Info -Path $destinationFile -Label 'Rollback destination check'
                if (-not [string]::Equals([string]$currentHash.Sha256, [string]$mutation['oldSha256'], [System.StringComparison]::OrdinalIgnoreCase) -or [long]$currentHash.Size -ne [long]$mutation['oldSize']) {
                    throw "Rollback: destination changed before overwrite: $destinationRelative"
                }
            }
            else {
                if ($null -ne (Get-ItemIfExists $destinationFile)) {
                    throw "Rollback: destination unexpectedly exists: $destinationRelative"
                }
            }

            $tempName = '.agentbay-rollback-' + [Guid]::NewGuid().ToString('N') + '.tmp'
            $tempPath = [System.IO.Path]::Combine($destinationParent, $tempName)
            Copy-FileToNew -SourcePath $targetFile -DestinationPath $tempPath -ExpectedSha256 ([string]$mutation['targetSha256']) -ExpectedSize ([long]$mutation['targetSize']) -Label 'Rollback incoming file'

            $committed = $false
            try {
                if ($replace) {
                    [System.IO.File]::Replace($tempPath, $destinationFile, $null)
                    $committed = $true
                }
                else {
                    if ($null -ne (Get-ItemIfExists $destinationFile)) {
                        throw "Rollback: destination appeared before commit: $destinationRelative"
                    }
                    [System.IO.File]::Move($tempPath, $destinationFile)
                    $committed = $true
                }

                $targetItem = Get-Item -LiteralPath $targetFile -Force -ErrorAction Stop
                [System.IO.File]::SetLastWriteTimeUtc($destinationFile, $targetItem.LastWriteTimeUtc)
                $written = Get-FileSha256Info -Path $destinationFile -Label 'Rollback destination verification'
                if ([long]$written.Size -ne [long]$mutation['targetSize'] -or -not [string]::Equals([string]$written.Sha256, [string]$mutation['targetSha256'], [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "Rollback: destination verification failed: $destinationRelative"
                }
            }
            catch {
                if (-not $committed) {
                    $tempItem = Get-ItemIfExists $tempPath
                    if ($null -ne $tempItem -and -not (Test-IsReparseItem $tempItem) -and -not $tempItem.PSIsContainer) {
                        try {
                            [System.IO.File]::Delete($tempPath)
                        }
                        catch {
                        }
                    }
                }
                throw
            }
        }

        $running = @(Get-RunningClientProcesses)
        if ($running.Count -gt 0) {
            throw "Refusing rollback: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). Close them and retry."
        }

        Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Rollback final check'
        Remove-JunctionOnly -LinkPath $source -ExpectedTarget $target -Label 'Rollback'
        $junctionRemoved = $true

        if ($null -ne (Get-ItemIfExists $source)) {
            throw "Rollback: source path still exists after removing the junction: $source"
        }
        [System.IO.Directory]::Move($oldCopy, $source)
        $restored = $true

        [void](Get-PlainItem -Path $source -Label 'Restored source' -Directory)
        $targetFinal = Get-ItemIfExists $target
        if ($null -eq $targetFinal -or (Test-IsReparseItem $targetFinal) -or -not $targetFinal.PSIsContainer) {
            throw "Rollback: target was not preserved: $target"
        }
        if ($null -ne (Get-ItemIfExists $oldCopy)) {
            throw "Rollback: old copy path still exists after restore: $oldCopy"
        }

        return [ordered]@{
            ok = $true
            command = 'rollback'
            applied = $true
            preview = $false
            manifest = $manifest.Path
            source = $source
            target = $target
            sourceRestored = $true
            targetPreserved = $true
            oldCopyPath = $oldCopy
            oldCopyNowAt = $source
            filesAnalyzed = $allKeys.Count
            filesCopied = $mutations.Count
            directoriesCreated = $createdDirs.Count
            counts = $counts
            conflicts = @($conflicts | ForEach-Object { $_ })
            runningClients = @()
            note = 'Rollback complete. Target-side increments were copied back with SHA-256 checks; both restored source and target remain on disk.'
        }
    }
    catch {
        $failure = $_.Exception.Message
        $cleanupErrors = @()

        if ($junctionRemoved -and -not $restored) {
            try {
                if ($null -eq (Get-ItemIfExists $source) -and $null -ne (Get-ItemIfExists $oldCopy)) {
                    New-Item -ItemType Junction -Path $source -Target $target -ErrorAction Stop | Out-Null
                    Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Rollback undo'
                }
            }
            catch {
                $cleanupErrors += "recreate junction: $($_.Exception.Message)"
            }
        }

        if ($cleanupErrors.Count -gt 0) {
            throw "Rollback failed: $failure; cleanup issues: $($cleanupErrors -join '; ')"
        }
        throw
    }
}

function Invoke-SelfTest {
    param([switch]$KeepTemp)

    $running = @(Get-RunningClientProcesses)
    if ($running.Count -gt 0) {
        throw "Self-test refused: Codex/WorkBuddy/Antigravity is running: $(Get-RunningClientSummary $running). The same offline guard applies; close the clients and retry."
    }

    $tempBase = [System.IO.Path]::GetTempPath()
    if ([string]::IsNullOrWhiteSpace($tempBase)) {
        throw 'Self-test: cannot determine the temporary directory'
    }
    $tempRoot = Get-NormalizedPath ([System.IO.Path]::Combine($tempBase, 'agentbay-p0switch-selftest-' + [Guid]::NewGuid().ToString('N'))) 'Self-test temp root'
    $profile = [System.IO.Path]::Combine($tempRoot, 'profile')
    $source = [System.IO.Path]::Combine($profile, '.codex\sessions')
    $targetParent = [System.IO.Path]::Combine($tempRoot, 'migrated')
    $target = [System.IO.Path]::Combine($targetParent, 'sessions')
    $manifestPath = $target + '.agentbay-switch.json'

    try {
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($source, '2026\01\01'))
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($source, 'nested'))
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($source, 'delete'))
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($source, 'empty\sub'))
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($profile, '.codex\archived_sessions'))
        [void][System.IO.Directory]::CreateDirectory($targetParent)

        $baseA = "synthetic-baseline-A`n"
        $baseB = "synthetic-baseline-B`n"
        $baseDelete = "synthetic-delete-keep`n"
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($source, '2026\01\01\s1.jsonl'), $baseA)
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($source, 'nested\b.jsonl'), $baseB)
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($source, 'delete\me.txt'), $baseDelete)
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($profile, '.codex\auth.json'), "synthetic-decoy-outside-sessions`n")
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($profile, '.codex\archived_sessions\outside.jsonl'), "synthetic-outside-a`n")
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($profile, '.codex\archived_sessions\outside2.jsonl'), "synthetic-outside-b`n")

        $rejected = $false
        try {
            [void](Assert-AllowedSourcePath $profile $profile)
        }
        catch {
            $rejected = $true
            if ($_.Exception.Message -notlike '*exactly one allowed*') {
                throw "Self-test: wrong rejection for user profile as source: $($_.Exception.Message)"
            }
        }
        Assert-Condition $rejected 'user profile was not rejected as source'

        $rejected = $false
        try {
            [void](Assert-AllowedSourcePath ([System.IO.Path]::Combine($profile, '.codex\archived_sessions')) $profile)
        }
        catch {
            $rejected = $true
            if ($_.Exception.Message -notlike '*exactly one allowed*') {
                throw "Self-test: wrong rejection for archived_sessions as source: $($_.Exception.Message)"
            }
        }
        Assert-Condition $rejected 'archived_sessions was not rejected as source'

        $rejected = $false
        try {
            [void](Assert-AllowedSourcePath ([System.IO.Path]::Combine($source, '2026')) $profile)
        }
        catch {
            $rejected = $true
            if ($_.Exception.Message -notlike '*exactly one allowed*') {
                throw "Self-test: wrong rejection for nested source: $($_.Exception.Message)"
            }
        }
        Assert-Condition $rejected 'nested source directory was not rejected'

        $preview = Invoke-SwitchCore -SourceRaw $source -TargetRaw $target -ManifestRaw '' -Apply:$false -ProfileRoot $profile
        Assert-Condition (($preview['applied'] -eq $false) -and ($preview['preview'] -eq $true)) 'switch preview flags'
        Assert-Condition ($null -eq (Get-ItemIfExists $target)) 'switch preview created the target'
        Assert-Condition ($null -eq (Get-ItemIfExists $manifestPath)) 'switch preview created the manifest'

        $applied = Invoke-SwitchCore -SourceRaw $source -TargetRaw $target -ManifestRaw '' -Apply:$true -ProfileRoot $profile
        Assert-Condition ($applied['applied'] -eq $true) 'switch apply result'
        $oldCopy = [string]$applied['oldCopy']
        $sourceJunction = Get-ItemIfExists $source
        Assert-Condition (Test-IsJunctionItem $sourceJunction) 'source is not an NTFS junction after switch'
        Assert-JunctionPointsTo -LinkPath $source -ExpectedTarget $target -Label 'Self-test'
        Assert-Condition ([System.IO.File]::Exists($manifestPath)) 'manifest missing after switch'
        Assert-Condition ([System.IO.Directory]::Exists($oldCopy)) 'old copy missing after switch'
        Assert-Condition (-not [System.IO.File]::Exists([System.IO.Path]::Combine($target, 'auth.json'))) 'out-of-scope file copied to target'
        Assert-Condition (-not [System.IO.Directory]::Exists([System.IO.Path]::Combine($target, 'archived_sessions'))) 'outside directory copied to target'
        Assert-Condition ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($source, 'nested\b.jsonl')) -eq $baseB) 'junction readback failed'
        Assert-Condition ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($profile, '.codex\auth.json')) -eq "synthetic-decoy-outside-sessions`n") 'outside decoy changed'

        [System.IO.File]::AppendAllText([System.IO.Path]::Combine($source, 'nested\b.jsonl'), "TARGET-INCREMENT`n")
        [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::Combine($source, 'new\extra'))
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($source, 'new\extra\inc.jsonl'), "NEW-INCREMENT`n")

        $oldConflictFile = [System.IO.Path]::Combine($oldCopy, '2026\01\01\s1.jsonl')
        [System.IO.File]::AppendAllText($oldConflictFile, "OLD-SIDE-CHANGE`n")
        $sourceConflictFile = [System.IO.Path]::Combine($source, '2026\01\01\s1.jsonl')
        [System.IO.File]::AppendAllText($sourceConflictFile, "TARGET-SIDE-CHANGE`n")
        [System.IO.File]::Delete([System.IO.Path]::Combine($source, 'delete\me.txt'))

        $targetBeforeRollback = Get-TreeSnapshot -Root $target -Label 'Self-test target before rollback'
        $oldConflictHashBefore = (Get-FileSha256Info -Path $oldConflictFile -Label 'Self-test old conflict').Sha256

        $rollbackPreview = Invoke-RollbackCore -ManifestRaw $manifestPath -Apply:$false -ProfileRoot $profile
        Assert-Condition (($rollbackPreview['applied'] -eq $false) -and ($rollbackPreview['preview'] -eq $true)) 'rollback preview flags'
        Assert-Condition (@($rollbackPreview['conflicts']).Count -ge 1) 'rollback preview did not detect the conflict'
        Assert-Condition (Test-IsJunctionItem (Get-ItemIfExists $source)) 'rollback preview changed the source junction'
        Assert-Condition ((Get-FileSha256Info -Path $oldConflictFile -Label 'Self-test old conflict after preview').Sha256 -eq $oldConflictHashBefore) 'rollback preview changed the old copy'

        $rollbackApplied = Invoke-RollbackCore -ManifestRaw $manifestPath -Apply:$true -ProfileRoot $profile
        Assert-Condition ($rollbackApplied['applied'] -eq $true) 'rollback apply result'
        Assert-Condition (-not (Test-IsJunctionItem (Get-ItemIfExists $source))) 'source is still a junction after rollback'
        Assert-Condition ([System.IO.Directory]::Exists($source)) 'source directory missing after rollback'
        Assert-Condition ($null -eq (Get-ItemIfExists $oldCopy)) 'old copy path still exists after rollback'
        Assert-Condition ([System.IO.Directory]::Exists($target)) 'target was removed by rollback'
        $targetAfterRollback = Get-TreeSnapshot -Root $target -Label 'Self-test target after rollback'
        Assert-SnapshotsEqual -Expected $targetBeforeRollback -Actual $targetAfterRollback -What 'Self-test target preservation'

        $targetNestedHash = (Get-FileSha256Info -Path ([System.IO.Path]::Combine($target, 'nested\b.jsonl')) -Label 'Self-test target nested').Sha256
        $sourceNestedHash = (Get-FileSha256Info -Path ([System.IO.Path]::Combine($source, 'nested\b.jsonl')) -Label 'Self-test source nested').Sha256
        Assert-Condition ([string]::Equals($targetNestedHash, $sourceNestedHash, [System.StringComparison]::OrdinalIgnoreCase)) 'modified increment was not copied back'
        Assert-Condition ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($source, 'new\extra\inc.jsonl')) -eq "NEW-INCREMENT`n") 'new increment was not copied back'
        Assert-Condition ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($source, 'delete\me.txt')) -eq $baseDelete) 'target deletion overwrote the old copy'
        Assert-Condition ([System.IO.Directory]::Exists([System.IO.Path]::Combine($source, 'empty\sub'))) 'empty directory was not preserved'

        $sourceConflictAfter = [System.IO.Path]::Combine($source, '2026\01\01\s1.jsonl')
        Assert-Condition ([System.IO.File]::ReadAllText($sourceConflictAfter) -eq ($baseA + "OLD-SIDE-CHANGE`n")) 'old-side conflict content changed'
        $conflicts = @($rollbackApplied['conflicts'])
        Assert-Condition ($conflicts.Count -ge 1) 'rollback apply reported no conflict'
        $conflictRelative = [string]$conflicts[0]['conflictRelativePath']
        $conflictFull = Join-RelativePath -Root $source -RelativePath $conflictRelative -Label 'Self-test conflict file'
        Assert-Condition ([System.IO.File]::ReadAllText($conflictFull) -eq ($baseA + "TARGET-SIDE-CHANGE`n")) 'target-side conflict content was not preserved'
        $targetConflictHash = (Get-FileSha256Info -Path ([System.IO.Path]::Combine($target, '2026\01\01\s1.jsonl')) -Label 'Self-test target conflict').Sha256
        $conflictCopyHash = (Get-FileSha256Info -Path $conflictFull -Label 'Self-test conflict copy').Sha256
        Assert-Condition ([string]::Equals($targetConflictHash, $conflictCopyHash, [System.StringComparison]::OrdinalIgnoreCase)) 'conflict copy does not match target content'

        $nonEmptyTarget = [System.IO.Path]::Combine($tempRoot, 'non-empty-target')
        [void][System.IO.Directory]::CreateDirectory($nonEmptyTarget)
        [System.IO.File]::WriteAllText([System.IO.Path]::Combine($nonEmptyTarget, 'sentinel.txt'), 'synthetic-sentinel')
        $rejected = $false
        try {
            [void](Invoke-SwitchCore -SourceRaw $source -TargetRaw $nonEmptyTarget -ManifestRaw '' -Apply:$false -ProfileRoot $profile)
        }
        catch {
            $rejected = $true
            if ($_.Exception.Message -notlike '*must be new or empty*') {
                throw "Self-test: wrong rejection for non-empty target: $($_.Exception.Message)"
            }
        }
        Assert-Condition $rejected 'non-empty target was not rejected'
        Assert-Condition ([System.IO.File]::ReadAllText([System.IO.Path]::Combine($nonEmptyTarget, 'sentinel.txt')) -eq 'synthetic-sentinel') 'non-empty target changed'

        $keptRoot = $null
        if ($KeepTemp) {
            $keptRoot = $tempRoot
        }
        return [ordered]@{
            ok = $true
            command = 'self-test'
            applied = $true
            tempRoot = $keptRoot
            checks = [ordered]@{
                syntheticOnly = $true
                realClientGuardActive = $true
                allowedSourceRestrictions = $true
                switchPreviewNoWrite = $true
                switchApplyJunction = $true
                targetCopyVerified = $true
                rollbackPreviewNoWrite = $true
                rollbackIncrementsCopiedBack = $true
                rollbackConflictPreserved = $true
                rollbackTargetPreserved = $true
                nonEmptyTargetRejected = $true
            }
            note = 'Self-test used only temporary synthetic directories and kept the same Codex/WorkBuddy/Antigravity running-process guard as real apply.'
        }
    }
    catch {
        if ($KeepTemp) {
            throw "Self-test failed (temporary synthetic files kept at $tempRoot): $($_.Exception.Message)"
        }
        throw
    }
    finally {
        if (-not $KeepTemp) {
            try {
                Remove-TreeNoFollow $tempRoot
            }
            catch {
            }
        }
    }
}

function Assert-Condition {
    param([bool]$Condition, [string]$Message)

    if (-not $Condition) {
        throw "Self-test failed: $Message"
    }
}

if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
    [Console]::Error.WriteLine('ERROR: Windows only')
    exit 2
}

try {
    if ($SelfTest) {
        if ($Rollback -or $Apply -or -not [string]::IsNullOrWhiteSpace($Source) -or -not [string]::IsNullOrWhiteSpace($Target) -or -not [string]::IsNullOrWhiteSpace($Manifest)) {
            throw '-SelfTest must be used alone (optional -KeepTemp)'
        }
        $result = Invoke-SelfTest -KeepTemp:$KeepTemp
    }
    elseif ($Rollback) {
        if (-not [string]::IsNullOrWhiteSpace($Source) -or -not [string]::IsNullOrWhiteSpace($Target)) {
            throw '-Rollback takes only -Manifest (do not pass -Source or -Target)'
        }
        if ([string]::IsNullOrWhiteSpace($Manifest)) {
            throw '-Rollback requires -Manifest'
        }
        if ($KeepTemp) {
            throw '-KeepTemp is only valid with -SelfTest'
        }
        $profile = Get-RealProfileRoot
        $result = Invoke-RollbackCore -ManifestRaw $Manifest -Apply:$Apply -ProfileRoot $profile
    }
    else {
        if ($KeepTemp) {
            throw '-KeepTemp is only valid with -SelfTest'
        }
        if ([string]::IsNullOrWhiteSpace($Source) -or [string]::IsNullOrWhiteSpace($Target)) {
            throw 'Switch requires -Source and -Target (or use -Rollback -Manifest / -SelfTest)'
        }
        $profile = Get-RealProfileRoot
        $result = Invoke-SwitchCore -SourceRaw $Source -TargetRaw $Target -ManifestRaw $Manifest -Apply:$Apply -ProfileRoot $profile
    }

    $json = ConvertTo-Json -InputObject $result -Depth 12
    Write-Output $json
    exit 0
}
catch {
    [Console]::Error.WriteLine('ERROR: ' + $_.Exception.Message)
    exit 2
}
