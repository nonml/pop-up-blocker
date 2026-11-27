# Reports who is using port 53 and what to do about it. Exit code 0 when the port is free (or
# PopBlock itself holds it), 1 when something else blocks the install. Never stops a process.
Import-Module (Join-Path $PSScriptRoot 'lib\PopBlock.psm1') -Force

$owners = @(Get-Port53Owners)
if ($owners.Count -eq 0) {
    Write-Host 'Port 53 is free.'
    exit 0
}

$blocked = $false
foreach ($advice in @(Get-Port53Advice -Owners $owners)) {
    $o = $advice.Owner
    Write-Host ("{0} port 53: {1} (PID {2}) {3}" -f $o.Protocol, $o.ProcessName, $o.Pid, ($o.Services -join ','))
    Write-Host ("  {0}" -f $advice.Message)
    if ($advice.Blocking) { $blocked = $true }
}
if ($blocked) {
    # Something is on port 53, but PopBlock only needs 127.0.0.1 and ::1. Try exactly that.
    $test = Test-LoopbackPort53
    if ($test.Free) {
        Write-Host 'PopBlock only needs port 53 on 127.0.0.1 and ::1, and both are free, so the program above does not stop the install.'
        exit 0
    }
    Write-Host ('These binds failed, so the install cannot continue: ' + ($test.Failed -join ', '))
    exit 1
}
exit 0
