# Emergency DNS restore. Standalone on purpose: it imports nothing from PopBlock, so it still
# works if the rest of the install is missing or broken. Run it from an elevated PowerShell:
#   powershell -ExecutionPolicy Bypass -File restore-dns.ps1
# A copy is kept in %ProgramData%\PopBlock\.
param(
    [string]$BackupPath = (Join-Path $env:ProgramData 'PopBlock\dns-backup.json')
)

$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Error 'Run this from an elevated (Administrator) PowerShell.'
    exit 1
}

function Test-Sinkhole($servers) {
    $list = @($servers)
    return ($list.Count -gt 0) -and (@($list | Where-Object { $_ -ne '127.0.0.1' -and $_ -ne '::1' }).Count -eq 0)
}

if (Test-Path $BackupPath) {
    $doc = Get-Content -Raw -Path $BackupPath | ConvertFrom-Json
    foreach ($entry in @($doc.interfaces)) {
        $adapter = Get-NetAdapter -Name $entry.alias -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $adapter) { Write-Warning "Adapter '$($entry.alias)' not found; skipped."; continue }
        $static = @()
        if (-not $entry.dhcp4) { $static += @($entry.servers4) }
        if (-not $entry.dhcp6) { $static += @($entry.servers6) }
        $static = @($static | Where-Object { $_ })
        if ($entry.dhcp4 -or $entry.dhcp6) { Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ResetServerAddresses }
        if ($static.Count -gt 0) { Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ServerAddresses $static }
        Write-Host "Restored $($entry.alias)"
    }
    # An adapter that is not in the backup (new since install) but still points at the sinkhole.
    foreach ($adapter in Get-NetAdapter) {
        $servers = (Get-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses
        if (Test-Sinkhole $servers) {
            Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ResetServerAddresses
            Write-Host "Reset $($adapter.Name)"
        }
    }
} else {
    Write-Warning "No backup at $BackupPath. Resetting every adapter that points at 127.0.0.1 or ::1 to automatic (DHCP) DNS."
    foreach ($adapter in Get-NetAdapter) {
        $servers = (Get-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses
        if (Test-Sinkhole $servers) {
            Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ResetServerAddresses
            Write-Host "Reset $($adapter.Name)"
        }
    }
}

Clear-DnsClientCache
Write-Host 'DNS restored.'
