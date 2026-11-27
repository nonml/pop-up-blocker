# PopBlock watchdog (spec 6.3). Runs as SYSTEM from a scheduled task at startup and every minute.
# If the sinkhole stops answering, DNS moves to Quad9 so the internet keeps working. When the
# sinkhole is healthy again, DNS moves back. It never overwrites DNS that another program (a VPN)
# set; it only warns about it.
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\PopBlock.psm1') -Force

$popHome = $PSScriptRoot
$statePath = Join-Path $popHome 'watchdog.json'
$source = 'PopBlock'
$driftWarnEveryMinutes = 60

function Write-PopBlockEvent([string]$Message, [string]$Type = 'Information', [int]$Id = 1000) {
    try {
        if (-not [System.Diagnostics.EventLog]::SourceExists($source)) { New-EventLog -LogName Application -Source $source }
        Write-EventLog -LogName Application -Source $source -EntryType $Type -EventId $Id -Message $Message
    } catch { }
}

function Read-State {
    $default = @{ Mode = 'sinkhole'; Failures = 0; Successes = 0; LastChange = $null; LastDriftWarning = $null; FallbackIndexes = @() }
    if (-not (Test-Path $statePath)) { return $default }
    try {
        $raw = Get-Content -Raw -Path $statePath | ConvertFrom-Json
        return @{
            Mode = [string]$raw.mode; Failures = [int]$raw.failures; Successes = [int]$raw.successes
            LastChange = $raw.lastChange; LastDriftWarning = $raw.lastDriftWarning
            FallbackIndexes = @($raw.fallbackIndexes | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ })
        }
    } catch { return $default }
}

function Write-State($State) {
    [pscustomobject]@{
        mode = $State.Mode; failures = $State.Failures; successes = $State.Successes
        lastChange = $State.LastChange; lastDriftWarning = $State.LastDriftWarning
        fallbackIndexes = @($State.FallbackIndexes)
    } | ConvertTo-Json | Set-Content -Path $statePath -Encoding UTF8
}

$state = Read-State

# Up to 3 probes, 10 s apart. One success is healthy.
$probeOk = $false
for ($i = 0; $i -lt 3 -and -not $probeOk; $i++) {
    if ($i -gt 0) { Start-Sleep -Seconds 10 }
    $probeOk = Test-SinkholeProbe
}

# The control API tells us about pause and the upstream. If it cannot be reached, assume neither.
$paused = $false
$upstreamOk = $true
if ($probeOk) {
    try {
        $status = Invoke-ControlApi -Path '/status'
        $paused = [bool]$status.paused
        $upstreamOk = [bool]$status.upstreamOk
    } catch { }
}

$next = Get-WatchdogNextState -State $state -ProbeOk $probeOk -UpstreamOk $upstreamOk -Paused $paused
$state.Mode = $next.Mode; $state.Failures = $next.Failures; $state.Successes = $next.Successes

switch ($next.Action) {
    'to-fallback' {
        $state.FallbackIndexes = @(Set-FallbackDns -Adapters @(Get-ActiveInterfaces))
        $state.LastChange = (Get-Date).ToUniversalTime().ToString('o')
        Write-PopBlockEvent 'The PopBlock DNS sinkhole stopped answering. DNS was switched to Quad9 and the service restart was requested.' 'Warning' 1001
        try { Restart-Service -Name PopBlock -ErrorAction Stop } catch { Write-PopBlockEvent "Could not restart the PopBlock service: $($_.Exception.Message)" 'Error' 1002 }
    }
    'to-sinkhole' {
        Set-SinkholeDns -Adapters @(Get-FallbackAdapters -Adapters @(Get-ActiveInterfaces) -MovedIndexes @($state.FallbackIndexes))
        $state.FallbackIndexes = @()
        $state.LastChange = (Get-Date).ToUniversalTime().ToString('o')
        Write-PopBlockEvent 'The PopBlock DNS sinkhole is healthy again. DNS was switched back to 127.0.0.1.' 'Information' 1003
    }
    'warn-upstream' {
        Write-PopBlockEvent 'The sinkhole answers, but its upstream DNS (Quad9 over HTTPS) is not reachable.' 'Warning' 1004
    }
}

# Drift: in sinkhole mode, an adapter that no longer points at the sinkhole was changed by another
# program. Warn (rate limited) and leave it alone.
if ($state.Mode -eq 'sinkhole' -and -not $paused) {
    $drifted = @(Get-ActiveInterfaces | Where-Object {
        -not (Test-PointsAtSinkhole (Get-DnsClientServerAddress -InterfaceIndex $_.InterfaceIndex -ErrorAction SilentlyContinue).ServerAddresses)
    })
    if ($drifted.Count -gt 0) {
        $last = if ($state.LastDriftWarning) { [datetime]$state.LastDriftWarning } else { [datetime]::MinValue }
        if (((Get-Date) - $last).TotalMinutes -ge $driftWarnEveryMinutes) {
            Write-PopBlockEvent ("DNS on {0} was changed by another program (possibly a VPN). PopBlock is bypassed there." -f (($drifted | ForEach-Object { $_.Name }) -join ', ')) 'Warning' 1005
            $state.LastDriftWarning = (Get-Date).ToString('o')
        }
    }
}

Write-State $state
