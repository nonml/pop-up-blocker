# PopBlock command line (spec 6.4).
#   popblock.ps1 status
#   popblock.ps1 pause [minutes]     default 15, 1 to 60 (use this for captive portals)
#   popblock.ps1 resume
#   popblock.ps1 allow <domain>
#   popblock.ps1 update
param(
    [Parameter(Position = 0)][ValidateSet('status', 'pause', 'resume', 'allow', 'update')][string]$Command = 'status',
    [Parameter(Position = 1)][string]$Value
)

$ErrorActionPreference = 'Stop'
$moduleDir = if (Test-Path (Join-Path $PSScriptRoot 'lib\PopBlock.psm1')) { $PSScriptRoot } else { Join-Path $env:ProgramData 'PopBlock' }
Import-Module (Join-Path $moduleDir 'lib\PopBlock.psm1') -Force

switch ($Command) {
    'status' { Invoke-ControlApi -Path '/status' | ConvertTo-Json }
    'pause' {
        $minutes = if ($Value) { [int]$Value } else { 15 }
        if ($minutes -lt 1 -or $minutes -gt 60) { throw 'Minutes must be from 1 to 60.' }
        Invoke-ControlApi -Method POST -Path '/pause' -Body @{ minutes = $minutes } | ConvertTo-Json
    }
    'resume' { Invoke-ControlApi -Method POST -Path '/resume' | ConvertTo-Json }
    'allow' {
        if (-not $Value) { throw 'Usage: popblock.ps1 allow <domain>' }
        Invoke-ControlApi -Method POST -Path '/allow' -Body @{ domain = $Value } | ConvertTo-Json
    }
    'update' { Invoke-ControlApi -Method POST -Path '/update' | ConvertTo-Json }
}
