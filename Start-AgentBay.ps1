# AgentBay launcher for Windows PowerShell 5.1. Keep this file ASCII-only.
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Write-AgentBayInfo {
    param([string]$Message)
    Write-Host ("[AgentBay] " + $Message)
}

function Stop-AgentBay {
    param(
        [string]$Message,
        [int]$Code = 1
    )
    Write-Host ""
    Write-Host ("[AgentBay] ERROR: " + $Message) -ForegroundColor Red
    exit $Code
}

function Write-NodeInstallGuide {
    param([string]$Reason)
    Write-Host ""
    Write-Host ("[AgentBay] ERROR: " + $Reason) -ForegroundColor Red
    Write-Host "[AgentBay] AgentBay requires Node.js 24 or newer, including npm."
    Write-Host "[AgentBay] Install Node.js manually from the official website: https://nodejs.org/"
    Write-Host "[AgentBay] Use the official Windows installer, which includes npm."
    Write-Host "[AgentBay] It is not installed automatically. If you just installed it, close this window and double-click Launch-AgentBay.cmd again."
    exit 1
}

function Find-Application {
    param([string]$Name)
    $command = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        return $null
    }
    return $command.Source
}

function Get-LatestWriteTimeUtc {
    param([string]$LiteralPath)
    $latest = [datetime]::MinValue
    if (-not (Test-Path -LiteralPath $LiteralPath)) {
        return $latest
    }
    $item = Get-Item -LiteralPath $LiteralPath -Force -ErrorAction Stop
    if (-not $item.PSIsContainer) {
        return $item.LastWriteTimeUtc
    }
    foreach ($file in @(Get-ChildItem -LiteralPath $LiteralPath -Recurse -File -Force -ErrorAction Stop)) {
        if ($file.LastWriteTimeUtc -gt $latest) {
            $latest = $file.LastWriteTimeUtc
        }
    }
    return $latest
}

function Get-LatestTime {
    param([datetime[]]$Times)
    $latest = [datetime]::MinValue
    foreach ($time in $Times) {
        if ($time -gt $latest) {
            $latest = $time
        }
    }
    return $latest
}

try {
    $scriptDir = $PSScriptRoot
    if ([string]::IsNullOrEmpty($scriptDir)) {
        $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
    }
    if ([string]::IsNullOrEmpty($scriptDir)) {
        Stop-AgentBay "Could not locate the AgentBay folder."
    }
    $scriptDir = [System.IO.Path]::GetFullPath($scriptDir)
    Set-Location -LiteralPath $scriptDir

    $nodeExe = Find-Application 'node'
    if ($null -eq $nodeExe) {
        $nodeExe = Find-Application 'node.exe'
    }
    if ($null -eq $nodeExe) {
        Write-NodeInstallGuide "Node.js was not found on PATH."
    }

    $npmExe = Find-Application 'npm'
    if ($null -eq $npmExe) {
        $npmExe = Find-Application 'npm.cmd'
    }
    if ($null -eq $npmExe) {
        Write-NodeInstallGuide "npm was not found on PATH."
    }

    $nodeVersionText = & $nodeExe -v
    $nodeCheckExit = $LASTEXITCODE
    if ($nodeCheckExit -ne 0) {
        Write-NodeInstallGuide ("Node.js could not be started from: " + $nodeExe)
    }
    $nodeVersionString = ($nodeVersionText | Out-String).Trim()
    if ($nodeVersionString -notmatch '^v?([0-9]+)\.([0-9]+)\.([0-9]+)') {
        Write-NodeInstallGuide ("Could not read the Node.js version. Output: " + $nodeVersionString)
    }
    $nodeVersion = [version]::Parse($Matches[1] + "." + $Matches[2] + "." + $Matches[3])
    if ($nodeVersion -lt [version]'24.0.0') {
        Write-NodeInstallGuide ("Node.js 24 or newer is required, but version " + $nodeVersionString + " is active.")
    }

    $npmVersionText = & $npmExe --version
    $npmCheckExit = $LASTEXITCODE
    $npmVersionString = ($npmVersionText | Out-String).Trim()
    if ($npmCheckExit -ne 0 -or $npmVersionString -notmatch '[0-9]+\.[0-9]+') {
        Write-NodeInstallGuide "npm is present but could not run. Reinstall Node.js with the official installer."
    }

    $lockPath = Join-Path $scriptDir 'package-lock.json'
    if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
        Stop-AgentBay "package-lock.json was not found next to the launcher. Use a complete AgentBay repository checkout."
    }

    $nodeModulesPath = Join-Path $scriptDir 'node_modules'
    $statePath = Join-Path $nodeModulesPath '.agentbay-install.sha256'
    $lockHash = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash
    $hasValidInstallState = $false

    if ((Test-Path -LiteralPath $nodeModulesPath -PathType Container) -and (Test-Path -LiteralPath $statePath -PathType Leaf)) {
        try {
            $stateHash = [System.IO.File]::ReadAllText($statePath).Trim()
            if ($stateHash.Length -gt 0 -and $stateHash -eq $lockHash) {
                $hasValidInstallState = $true
            }
        } catch {
            $hasValidInstallState = $false
        }
    }

    if ($hasValidInstallState) {
        Write-AgentBayInfo "Dependencies match package-lock.json. Skipping npm ci."
    } else {
        if (Test-Path -LiteralPath $statePath -PathType Leaf) {
            Write-AgentBayInfo "package-lock.json changed since the last dependency installation."
        } else {
            Write-AgentBayInfo "First launch: local dependencies have not been installed yet."
        }
        Write-Host "[AgentBay] AgentBay needs to run: npm ci --ignore-scripts --no-audit --no-fund"
        Write-Host "[AgentBay] This downloads project dependencies only; it does not install system software."
        $answer = Read-Host "Continue? [y/N]"
        $accepted = $false
        if ($null -ne $answer) {
            $normalized = $answer.Trim().ToLowerInvariant()
            if ($normalized -eq 'y' -or $normalized -eq 'yes') {
                $accepted = $true
            }
        }
        if (-not $accepted) {
            Write-Host "[AgentBay] Cancelled. Nothing was installed. Double-click Launch-AgentBay.cmd again when ready."
            exit 1
        }

        Write-AgentBayInfo "Installing dependencies with npm ci. This can take a few minutes..."
        & $npmExe ci --ignore-scripts --no-audit --no-fund
        $installExit = $LASTEXITCODE
        if ($installExit -ne 0) {
            Stop-AgentBay ("Dependency installation failed (npm exit code " + $installExit + "). Check your network connection or npm registry settings, then try again. No system software was installed.")
        }
        if (-not (Test-Path -LiteralPath $nodeModulesPath -PathType Container)) {
            [System.IO.Directory]::CreateDirectory($nodeModulesPath) | Out-Null
        }

        $installedHash = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash
        try {
            [System.IO.File]::WriteAllText($statePath, $installedHash, [System.Text.Encoding]::ASCII)
        } catch {
            Stop-AgentBay ("Dependencies were installed, but the launcher could not save its install state: " + $_.Exception.Message)
        }
    }

    $coreSourcePath = Join-Path $scriptDir 'packages\core\src'
    $webSourcePath = Join-Path $scriptDir 'packages\web\src'
    $coreDistPath = Join-Path $scriptDir 'packages\core\dist'
    $webDistPath = Join-Path $scriptDir 'packages\web\dist'
    $coreEntry = Join-Path $coreDistPath 'index.js'
    $webEntry = Join-Path $webDistPath 'cli.js'
    $baseConfig = Join-Path $scriptDir 'tsconfig.base.json'
    $coreConfig = Join-Path $scriptDir 'packages\core\tsconfig.json'
    $webConfig = Join-Path $scriptDir 'packages\web\tsconfig.json'

    $coreInputTime = Get-LatestTime @(
        (Get-LatestWriteTimeUtc $coreSourcePath),
        (Get-LatestWriteTimeUtc $baseConfig),
        (Get-LatestWriteTimeUtc $coreConfig)
    )
    $webInputTime = Get-LatestTime @(
        (Get-LatestWriteTimeUtc $webSourcePath),
        (Get-LatestWriteTimeUtc $baseConfig),
        (Get-LatestWriteTimeUtc $webConfig)
    )
    $coreDistTime = Get-LatestWriteTimeUtc $coreDistPath
    $webDistTime = Get-LatestWriteTimeUtc $webDistPath

    $needsBuild = $false
    $buildReason = ""
    if (-not (Test-Path -LiteralPath $coreEntry -PathType Leaf)) {
        $needsBuild = $true
        $buildReason = "packages/core/dist/index.js is missing."
    } elseif (-not (Test-Path -LiteralPath $webEntry -PathType Leaf)) {
        $needsBuild = $true
        $buildReason = "packages/web/dist/cli.js is missing."
    } elseif ($coreInputTime -gt $coreDistTime) {
        $needsBuild = $true
        $buildReason = "Core sources are newer than the core build."
    } elseif ($webInputTime -gt $webDistTime) {
        $needsBuild = $true
        $buildReason = "Web sources are newer than the web build."
    } elseif ($coreInputTime -gt $webDistTime) {
        $needsBuild = $true
        $buildReason = "Core sources are newer than the web build."
    }

    if ($needsBuild) {
        Write-AgentBayInfo ($buildReason + " Building with npm run build...")
        & $npmExe run build
        $buildExit = $LASTEXITCODE
        if ($buildExit -ne 0) {
            Stop-AgentBay ("Build failed (npm exit code " + $buildExit + "). Read the build output above, fix the problem, then try again.")
        }
        if (-not (Test-Path -LiteralPath $coreEntry -PathType Leaf) -or -not (Test-Path -LiteralPath $webEntry -PathType Leaf)) {
            Stop-AgentBay "Build finished, but packages/web/dist/cli.js or packages/core/dist/index.js is still missing. Read the build output above and try again."
        }
    } else {
        Write-AgentBayInfo "Build output is up to date."
    }

    if (-not (Test-Path -LiteralPath $webEntry -PathType Leaf)) {
        Stop-AgentBay "Cannot start AgentBay: packages/web/dist/cli.js is missing."
    }

    Write-AgentBayInfo "Starting AgentBay..."
    $cliArgs = @('packages/web/dist/cli.js', '--open')
    $codexSkill = Join-Path $scriptDir '.agents\skills\agentbay-project-memory'
    $wbSkill = Join-Path $scriptDir '.workbuddy\skills\agentbay-project-memory'
    if ((Test-Path -LiteralPath $codexSkill -PathType Container) -or (Test-Path -LiteralPath $wbSkill -PathType Container)) {
        $cliArgs += @('--project-memory', $scriptDir)
        Write-AgentBayInfo ("Project shared memory enabled: " + $scriptDir)
    }
    try {
        & $nodeExe @cliArgs
        $runExit = $LASTEXITCODE
    } catch {
        Stop-AgentBay ("Could not start Node.js (" + $nodeExe + "): " + $_.Exception.Message)
    }

    if ($runExit -ne 0) {
        Stop-AgentBay ("AgentBay exited with code " + $runExit + ". Read the error above, then try again.")
    }
    exit 0
} catch {
    Write-Host ""
    Write-Host ("[AgentBay] ERROR: " + $_.Exception.Message) -ForegroundColor Red
    Write-Host "[AgentBay] Startup failed. Read the error above and try Launch-AgentBay.cmd again."
    exit 1
}
