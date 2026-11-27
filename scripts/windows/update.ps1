# Updates the sinkhole service after a `git pull` (spec 6.5). Run from an elevated PowerShell.
# The build runs while the service is still up, so DNS keeps working; only the restart is a gap.
# Afterwards: run `npm run build:extension` and press Reload on edge://extensions.
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\PopBlock.psm1') -Force

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated PowerShell.' }

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Push-Location $repo
try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw 'build failed' }
} finally {
    Pop-Location
}
Restart-Service -Name PopBlock

$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
    if (Test-SinkholeProbe) { Write-Host 'PopBlock is running.'; exit 0 }
    Start-Sleep -Seconds 2
}
throw 'The service did not answer after the update. See the logs in %ProgramData%\PopBlock\logs.'
