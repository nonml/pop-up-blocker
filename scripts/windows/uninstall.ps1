# Removes PopBlock and puts DNS back exactly as it was (spec 6.2). Run from an elevated PowerShell.
#   powershell -ExecutionPolicy Bypass -File scripts\windows\uninstall.ps1 [-DeleteData]
# Without -DeleteData it asks before deleting %ProgramData%\PopBlock.
param([switch]$DeleteData)

$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated PowerShell.' }

$pop = Join-Path $env:ProgramData 'PopBlock'
$restore = if (Test-Path (Join-Path $pop 'restore-dns.ps1')) { Join-Path $pop 'restore-dns.ps1' } else { Join-Path $PSScriptRoot 'restore-dns.ps1' }

# The watchdog goes first: a run already in progress could otherwise point DNS back at the sinkhole
# right after the restore. Then DNS, so the internet keeps working whatever happens next.
Write-Host '==> Removing the watchdog'
if (Get-ScheduledTask -TaskName 'PopBlock Watchdog' -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName 'PopBlock Watchdog' -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName 'PopBlock Watchdog' -Confirm:$false
}
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*PopBlock*watchdog.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Host '==> Restoring DNS'
& $restore
if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) { throw 'DNS restore failed. Do not continue until DNS works.' }

Write-Host '==> Removing the service'
if (Get-Service -Name PopBlock -ErrorAction SilentlyContinue) {
    Stop-Service -Name PopBlock -Force -ErrorAction SilentlyContinue
    $exe = Join-Path $pop 'PopBlockService.exe'
    if (Test-Path $exe) { & $exe uninstall } else { & sc.exe delete PopBlock | Out-Null }
}

Write-Host '==> Edge policy'
$statePath = Join-Path $pop 'install-state.json'
if (Test-Path $statePath) {
    $state = Get-Content -Raw $statePath | ConvertFrom-Json
    $key = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
    if ($state.edgePolicyCreated -eq $true) {
        Remove-ItemProperty -Path $key -Name DnsOverHttpsMode -ErrorAction SilentlyContinue
    } elseif ($null -ne $state.edgePolicyPrevious) {
        Set-ItemProperty -Path $key -Name DnsOverHttpsMode -Value $state.edgePolicyPrevious
    }
}

$menu = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\PopBlock'
if (Test-Path $menu) { Remove-Item -Recurse -Force $menu }
Clear-DnsClientCache

if (Test-Path $pop) {
    $delete = $DeleteData
    if (-not $delete) { $delete = ((Read-Host "Delete $pop (lists, logs, token, DNS backup)? [y/N]") -match '^(y|yes)$') }
    if ($delete) { Remove-Item -Recurse -Force $pop } else { Write-Host "Kept $pop." }
}
Write-Host 'PopBlock is removed. Remove the extension in edge://extensions.'
