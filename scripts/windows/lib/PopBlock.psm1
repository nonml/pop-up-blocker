# Shared functions for the PopBlock install, uninstall and watchdog scripts.
# Compatible with Windows PowerShell 5.1. Functions that decide things take plain data, so the
# Pester tests need no real network adapters.

Set-StrictMode -Version Latest

$script:VirtualPattern = 'Loopback|Hyper-V Virtual Ethernet|VirtualBox Host-Only|VMware Virtual Ethernet'
$script:VpnPattern = 'WireGuard|TAP|OpenVPN|Cisco|Fortinet|GlobalProtect|NordLynx|Tailscale'
$script:SinkholeV4 = '127.0.0.1'
$script:SinkholeV6 = '::1'
$script:FallbackServers = @('9.9.9.9', '149.112.112.112', '2620:fe::fe', '2620:fe::9')
$script:HealthName = 'health.popblock.invalid'

function Get-PopBlockHome {
    Join-Path $env:ProgramData 'PopBlock'
}

function Test-VpnAdapter {
    param([string]$Description)
    return [bool]($Description -match $script:VpnPattern)
}

# Pure: keep adapters that are up, and are not loopback, a host-only virtual switch or a VPN. Each adapter needs Name,
# InterfaceDescription, Status and InterfaceIndex.
function Select-ActiveAdapters {
    param([object[]]$Adapters)
    foreach ($adapter in @($Adapters)) {
        if ($adapter.Status -ne 'Up') { continue }
        if ($adapter.InterfaceDescription -match $script:VirtualPattern) { continue }
        if (Test-VpnAdapter $adapter.InterfaceDescription) { continue }
        $adapter
    }
}

function Get-ActiveInterfaces {
    Select-ActiveAdapters -Adapters (Get-NetAdapter -ErrorAction SilentlyContinue)
}

# Pure: one backup entry. Servers are split by family. Dhcp is per family.
function New-DnsBackupEntry {
    param(
        [string]$Alias,
        [int]$Index,
        [string[]]$Servers4 = @(),
        [string[]]$Servers6 = @(),
        [bool]$Dhcp4,
        [bool]$Dhcp6
    )
    [pscustomobject]@{
        alias    = $Alias
        index    = $Index
        servers4 = @($Servers4)
        servers6 = @($Servers6)
        dhcp4    = $Dhcp4
        dhcp6    = $Dhcp6
    }
}

function Test-PointsAtSinkhole {
    param([string[]]$Servers)
    $list = @($Servers | Where-Object { $_ })
    return ($list.Count -gt 0) -and (@($list | Where-Object { $_ -ne $script:SinkholeV4 -and $_ -ne $script:SinkholeV6 }).Count -eq 0)
}

# Reads the live state of one adapter.
function Get-DnsState {
    param([object]$Adapter)
    $v4 = Get-DnsClientServerAddress -InterfaceIndex $Adapter.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
    $v6 = Get-DnsClientServerAddress -InterfaceIndex $Adapter.InterfaceIndex -AddressFamily IPv6 -ErrorAction SilentlyContinue
    $if4 = Get-NetIPInterface -InterfaceIndex $Adapter.InterfaceIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue
    $if6 = Get-NetIPInterface -InterfaceIndex $Adapter.InterfaceIndex -AddressFamily IPv6 -ErrorAction SilentlyContinue
    $s4 = if ($v4) { @($v4.ServerAddresses) } else { @() }
    $s6 = if ($v6) { @($v6.ServerAddresses) } else { @() }
    # "Dhcp" on the interface says where the ADDRESS comes from, not the DNS servers. A DHCP address
    # with hand-set DNS must be restored as that hand-set DNS, so ask the registry whether DNS is static.
    $dhcp4 = [bool]($if4 -and $if4.Dhcp -eq 'Enabled') -and -not (Test-StaticDnsInRegistry -Adapter $Adapter -Family 'Tcpip')
    $dhcp6 = [bool]($if6 -and $if6.Dhcp -eq 'Enabled') -and -not (Test-StaticDnsInRegistry -Adapter $Adapter -Family 'Tcpip6')
    New-DnsBackupEntry -Alias $Adapter.Name -Index $Adapter.InterfaceIndex -Servers4 $s4 -Servers6 $s6 -Dhcp4 $dhcp4 -Dhcp6 $dhcp6
}

# True when the adapter has DNS servers set by hand (a non-empty NameServer value).
function Test-StaticDnsInRegistry {
    param([object]$Adapter, [string]$Family)
    try {
        $path = "HKLM:\SYSTEM\CurrentControlSet\Services\$Family\Parameters\Interfaces\$($Adapter.InterfaceGuid)"
        $value = (Get-ItemProperty -Path $path -Name NameServer -ErrorAction Stop).NameServer
        return -not [string]::IsNullOrWhiteSpace($value)
    } catch {
        return $false
    }
}

# Writes the backup. Refuses to overwrite an existing backup, because a second install would
# otherwise record 127.0.0.1 as the "original" DNS. Entries that already point at the sinkhole
# are skipped for the same reason.
function Export-DnsBackup {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][object[]]$Entries,
        [switch]$Force
    )
    if ((Test-Path $Path) -and -not $Force) {
        throw "A DNS backup already exists at $Path. Run uninstall.ps1 or restore-dns.ps1 first."
    }
    $keep = @($Entries | Where-Object { -not (Test-PointsAtSinkhole ($_.servers4 + $_.servers6)) })
    $doc = [pscustomobject]@{
        version   = 1
        createdAt = (Get-Date).ToUniversalTime().ToString('o')
        interfaces = $keep
    }
    $dir = Split-Path $Path -Parent
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    ($doc | ConvertTo-Json -Depth 5) | Set-Content -Path $Path -Encoding UTF8
    return $keep
}

function Read-DnsBackup {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path $Path)) { throw "No DNS backup at $Path" }
    $doc = Get-Content -Raw -Path $Path | ConvertFrom-Json
    if ($doc.version -ne 1) { throw "Unsupported DNS backup version: $($doc.version)" }
    return @($doc.interfaces)
}

# Pure: what to do for one backup entry when restoring.
# Returns @{ Reset = bool; Static = string[] }.
function Get-RestorePlan {
    param([object]$Entry)
    $static = @()
    if (-not $Entry.dhcp4) { $static += @($Entry.servers4) }
    if (-not $Entry.dhcp6) { $static += @($Entry.servers6) }
    @{ Reset = [bool]($Entry.dhcp4 -or $Entry.dhcp6); Static = @($static | Where-Object { $_ }) }
}

function Restore-DnsFromBackup {
    param([Parameter(Mandatory)][object[]]$Entries)
    foreach ($entry in $Entries) {
        $index = (Get-NetAdapter -Name $entry.alias -ErrorAction SilentlyContinue | Select-Object -First 1).InterfaceIndex
        if (-not $index) { Write-Warning "Adapter '$($entry.alias)' is gone; skipped."; continue }
        $plan = Get-RestorePlan $entry
        if ($plan.Reset) { Set-DnsClientServerAddress -InterfaceIndex $index -ResetServerAddresses }
        if ($plan.Static.Count -gt 0) { Set-DnsClientServerAddress -InterfaceIndex $index -ServerAddresses $plan.Static }
    }
    Reset-LoopbackAdapters
    Clear-DnsClientCache
}

# Any adapter that still points only at the sinkhole (it was not in the backup: it appeared after
# install, or was already on 127.0.0.1) goes back to automatic DNS, so no adapter is left with a
# dead resolver.
function Reset-LoopbackAdapters {
    foreach ($adapter in @(Get-NetAdapter -ErrorAction SilentlyContinue)) {
        $servers = (Get-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses
        if (Test-PointsAtSinkhole $servers) { Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ResetServerAddresses }
    }
}

# Sinkhole only, with no second server: a secondary would let Windows bypass the sinkhole.
function Set-SinkholeDns {
    param([object[]]$Adapters)
    foreach ($adapter in @($Adapters)) {
        Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ServerAddresses @($script:SinkholeV4, $script:SinkholeV6)
    }
    Clear-DnsClientCache
}

# Fallback only for adapters that currently point at the sinkhole. Returns the interface indexes it moved.
function Set-FallbackDns {
    param([object[]]$Adapters)
    $moved = @()
    foreach ($adapter in @($Adapters)) {
        $servers = (Get-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses
        if (Test-PointsAtSinkhole $servers) {
            Set-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ServerAddresses $script:FallbackServers
            $moved += [int]$adapter.InterfaceIndex
        }
    }
    Clear-DnsClientCache
    return ,$moved
}

# The adapters that are still on the fallback servers, i.e. the ones the watchdog moved and nobody
# changed since. Recovery moves only these back, never DNS that the user or a VPN set.
function Get-FallbackAdapters {
    param([object[]]$Adapters, [int[]]$MovedIndexes = @())
    $want = @($script:FallbackServers | Sort-Object)
    foreach ($adapter in @($Adapters)) {
        if ($MovedIndexes.Count -gt 0 -and $MovedIndexes -notcontains [int]$adapter.InterfaceIndex) { continue }
        $servers = @((Get-DnsClientServerAddress -InterfaceIndex $adapter.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses | Sort-Object)
        if (($servers -join ',') -eq ($want -join ',')) { $adapter }
    }
}

# Pure state machine for the watchdog (spec 6.3).
#   State: @{ Mode = 'sinkhole'|'fallback'; Failures = int; Successes = int }
#   Action: none | to-fallback | to-sinkhole | warn-upstream
function Get-WatchdogNextState {
    param(
        [hashtable]$State,
        [bool]$ProbeOk,
        [bool]$UpstreamOk,
        [bool]$Paused
    )
    $next = @{ Mode = $State.Mode; Failures = [int]$State.Failures; Successes = [int]$State.Successes; Action = 'none' }
    if ($Paused) { return $next }

    if ($State.Mode -eq 'sinkhole') {
        if ($ProbeOk) {
            $next.Failures = 0
            if (-not $UpstreamOk) { $next.Action = 'warn-upstream' }
        } else {
            $next.Failures = $next.Failures + 1
            if ($next.Failures -ge 2) {
                $next.Mode = 'fallback'; $next.Failures = 0; $next.Successes = 0; $next.Action = 'to-fallback'
            }
        }
    } else {
        if ($ProbeOk) {
            $next.Successes = $next.Successes + 1
            if ($next.Successes -ge 3) {
                $next.Mode = 'sinkhole'; $next.Failures = 0; $next.Successes = 0; $next.Action = 'to-sinkhole'
            }
        } else {
            $next.Successes = 0
        }
    }
    return $next
}

# Reads who holds port 53. Returns objects with Protocol, Pid, ProcessName, Services.
function Get-Port53Owners {
    $rows = @()
    foreach ($e in @(Get-NetUDPEndpoint -LocalPort 53 -ErrorAction SilentlyContinue)) {
        $rows += [pscustomobject]@{ Protocol = 'UDP'; Pid = [int]$e.OwningProcess }
    }
    foreach ($c in @(Get-NetTCPConnection -LocalPort 53 -State Listen -ErrorAction SilentlyContinue)) {
        $rows += [pscustomobject]@{ Protocol = 'TCP'; Pid = [int]$c.OwningProcess }
    }
    foreach ($row in $rows) {
        $proc = Get-Process -Id $row.Pid -ErrorAction SilentlyContinue
        $services = @(Get-CimInstance Win32_Service -Filter "ProcessId = $($row.Pid)" -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
        $row | Add-Member -NotePropertyName ProcessName -NotePropertyValue $(if ($proc) { $proc.ProcessName } else { 'unknown' })
        $row | Add-Member -NotePropertyName Services -NotePropertyValue $services
    }
    $rows
}

# Pure: advice for each owner. Blocking is false only when the owner is PopBlock itself.
# Tries the exact binds the sinkhole needs: UDP and TCP on 127.0.0.1 and ::1, port 53. A service that
# listens on all addresses (Internet Connection Sharing, the WSL / Hyper-V proxy) does not stop this
# from working, because Windows gives packets for 127.0.0.1 to the more specific listener.
# Returns @{ Free = bool; Failed = string[] }. Opens and closes sockets; changes nothing else.
function Test-LoopbackPort53 {
    $failed = @()
    foreach ($ip in @('127.0.0.1', '::1')) {
        $address = [System.Net.IPAddress]::Parse($ip)
        $udp = $null
        try { $udp = New-Object System.Net.Sockets.UdpClient (New-Object System.Net.IPEndPoint $address, 53) }
        catch { $failed += "UDP $ip" }
        finally { if ($udp) { $udp.Close() } }
        $tcp = $null
        try { $tcp = New-Object System.Net.Sockets.TcpListener $address, 53; $tcp.Start() }
        catch { $failed += "TCP $ip" }
        finally { if ($tcp) { $tcp.Stop() } }
    }
    @{ Free = ($failed.Count -eq 0); Failed = $failed }
}

function Get-Port53Advice {
    param([object[]]$Owners)
    foreach ($owner in @($Owners)) {
        $services = @($owner.Services)
        $name = [string]$owner.ProcessName
        if ($services -contains 'PopBlock') {
            [pscustomobject]@{ Owner = $owner; Blocking = $false; Message = 'PopBlock is already installed and running.' }
        } elseif ($services -contains 'SharedAccess') {
            [pscustomobject]@{ Owner = $owner; Blocking = $true; Message = 'Internet Connection Sharing (SharedAccess) uses port 53 on all addresses. PopBlock only needs 127.0.0.1, which usually still works, so leave it running (WSL and Docker need it). Only if the loopback test below fails: Stop-Service SharedAccess; Set-Service SharedAccess -StartupType Disabled' }
        } elseif ($services -contains 'hns' -or $services -contains 'vmcompute') {
            [pscustomobject]@{ Owner = $owner; Blocking = $true; Message = 'The Hyper-V / WSL network service (hns) runs a DNS proxy on port 53. In %UserProfile%\.wslconfig use [wsl2] networkingMode=mirrored or dnsTunneling=true, then run wsl --shutdown.' }
        } elseif ($name -eq 'com.docker.backend') {
            [pscustomobject]@{ Owner = $owner; Blocking = $true; Message = 'Docker Desktop is using port 53. Quit Docker Desktop, or change its DNS settings, then run the install again.' }
        } elseif ($services -contains 'DNS') {
            [pscustomobject]@{ Owner = $owner; Blocking = $true; Message = 'The Windows DNS Server role is running on this computer. PopBlock cannot share port 53 with it.' }
        } else {
            [pscustomobject]@{ Owner = $owner; Blocking = $true; Message = "Process '$name' (PID $($owner.Pid)) is using port 53. Stop it, then run the install again. PopBlock will not stop it for you." }
        }
    }
}

# Pure: fill {{NAME}} placeholders. Throws when a placeholder has no value, so a half-filled
# service definition is never installed.
function Expand-Template {
    param([string]$Template, [hashtable]$Values)
    $result = $Template
    foreach ($key in $Values.Keys) {
        $result = $result.Replace("{{$key}}", [string]$Values[$key])
    }
    if ($result -match '\{\{[A-Za-z0-9_]+\}\}') { throw "Unfilled placeholder in template: $($Matches[0])" }
    return $result
}

# Pure: whether a file's SHA-256 matches the pinned value (case-insensitive).
function Test-FileHash {
    param([string]$Path, [string]$Expected)
    if (-not (Test-Path $Path)) { return $false }
    return ((Get-FileHash -Path $Path -Algorithm SHA256).Hash -eq $Expected.Trim())
}

function Invoke-ControlApi {
    param(
        [ValidateSet('GET', 'POST')][string]$Method = 'GET',
        [string]$Path,
        [object]$Body,
        [int]$Port = 5380
    )
    $token = (Get-Content -Raw -Path (Join-Path (Get-PopBlockHome) 'control.token')).Trim()
    $params = @{
        Method      = $Method
        Uri         = "http://127.0.0.1:$Port$Path"
        Headers     = @{ Authorization = "Bearer $token" }
        TimeoutSec  = 5
    }
    if ($null -ne $Body) { $params.Body = ($Body | ConvertTo-Json -Compress); $params.ContentType = 'application/json' }
    Invoke-RestMethod @params
}

function Test-SinkholeProbe {
    param([string]$Name = $script:HealthName)
    try {
        $null = Resolve-DnsName -Name $Name -Server '127.0.0.1' -DnsOnly -QuickTimeout -ErrorAction Stop
        return $true
    } catch { return $false }
}

Export-ModuleMember -Function *
