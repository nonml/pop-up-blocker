# Installs the PopBlock DNS sinkhole (spec 6.1). Run from an elevated PowerShell.
#   powershell -ExecutionPolicy Bypass -File scripts\windows\install.ps1 [-Yes]
# -Yes answers the questions with their defaults (it does not set the Edge policy).
# DNS is changed only after the service answers. Any failure after that restores the old DNS.
param([switch]$Yes)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\PopBlock.psm1') -Force

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pop = Get-PopBlockHome
$backupPath = Join-Path $pop 'dns-backup.json'
$statePath = Join-Path $pop 'install-state.json'
$dnsChanged = $false

function Confirm-Step([string]$Question) {
    if ($Yes) { return $false }
    return ((Read-Host "$Question [y/N]") -match '^(y|yes)$')
}

function Write-Step([string]$Text) { Write-Host "==> $Text" }

# 1. Preflight
Write-Step 'Preflight'
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run this from an elevated (Administrator) PowerShell.' }
$node = (Get-Command node -ErrorAction Stop).Source
$nodeMajor = [int]((& $node --version).TrimStart('v').Split('.')[0])
if ($nodeMajor -lt 22) { throw "Node 22 or newer is required (found $nodeMajor)." }
if ([Environment]::OSVersion.Version.Build -lt 22000) { throw 'Windows 11 (build 22000 or newer) is required.' }

# 2. Port 53
Write-Step 'Checking port 53'
& (Join-Path $PSScriptRoot 'check-port53.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Port 53 is in use. Fix the item above and run the install again.' }

try {
    # 3. Folders, ACLs, token, config (kept if they already exist)
    Write-Step "Creating $pop"
    foreach ($dir in 'data', 'lists', 'logs', 'lib') { New-Item -ItemType Directory -Force -Path (Join-Path $pop $dir) | Out-Null }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $pop /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "${user}:(OI)(CI)RX" | Out-Null
    foreach ($dir in 'data', 'lists', 'logs') { & icacls (Join-Path $pop $dir) /grant '*S-1-5-19:(OI)(CI)M' | Out-Null }
    & icacls $pop /grant '*S-1-5-19:(RX)' | Out-Null
    # LocalService runs node from the repo and writes the extension's delta file.
    & icacls $repo /grant '*S-1-5-19:(OI)(CI)RX' | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $repo 'extension\rules') | Out-Null
    & icacls (Join-Path $repo 'extension\rules') /grant '*S-1-5-19:(OI)(CI)M' | Out-Null

    $tokenPath = Join-Path $pop 'control.token'
    if (-not (Test-Path $tokenPath)) {
        $bytes = New-Object byte[] 32
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        Set-Content -Path $tokenPath -Value (($bytes | ForEach-Object { $_.ToString('x2') }) -join '') -NoNewline -Encoding ascii
        & icacls $tokenPath /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' "${user}:R" '*S-1-5-19:R' | Out-Null
    }

    # 4. Back up the current DNS state (never overwrites an earlier backup)
    Write-Step 'Backing up current DNS settings'
    $adapters = @(Get-ActiveInterfaces)
    if ($adapters.Count -eq 0) { throw 'No active network adapter found.' }
    if (-not (Test-Path $backupPath)) {
        $entries = @($adapters | ForEach-Object { Get-DnsState $_ })
        $null = Export-DnsBackup -Path $backupPath -Entries $entries
    }
    $original = @(Read-DnsBackup -Path $backupPath)
    $forwarders = @($original | ForEach-Object { $_.servers4 + $_.servers6 } | Where-Object { $_ -and $_ -notmatch '^(127\.|::1$)' } | Select-Object -Unique)

    $configPath = Join-Path $pop 'config.json'
    if (-not (Test-Path $configPath)) {
        $config = [ordered]@{
            localForwarders = $forwarders
            dataDir         = Join-Path $pop 'data'
            listsDir        = Join-Path $pop 'lists'
            configDir       = Join-Path $repo 'config'
            extensionDir    = Join-Path $repo 'extension\rules'
            tokenFile       = $tokenPath
            logDir          = Join-Path $pop 'logs'
            extensionId     = $null
        }
        $config | ConvertTo-Json | Set-Content -Path $configPath -Encoding UTF8
    }

    # 5. Build, then the first list download (falls back to the seed list)
    Write-Step 'Building and downloading the lists'
    Push-Location $repo
    try {
        & npm ci
        if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw 'build failed' }
        & $node (Join-Path $repo 'packages\lists\dist\cli.js') update --data (Join-Path $pop 'data') --config (Join-Path $repo 'config') --lists (Join-Path $pop 'lists')
        if ($LASTEXITCODE -ne 0) {
            Write-Warning 'The list download failed. Installing with the small seed list; the service retries on its own.'
            $seed = @(Get-Content (Join-Path $repo 'config\seed-blocklist.txt') | Where-Object { $_ -and $_ -notmatch '^\s*#' })
            Set-Content -Path (Join-Path $pop 'data\blocklist.txt') -Value $seed -Encoding ascii
            [pscustomobject]@{ generatedAt = (Get-Date).AddDays(-2).ToUniversalTime().ToString('o'); count = $seed.Count } |
                ConvertTo-Json | Set-Content -Path (Join-Path $pop 'data\blocklist.meta.json') -Encoding ascii
        }
    } finally { Pop-Location }

    # 6. Service (WinSW, pinned and hash-checked)
    Write-Step 'Installing the service'
    $pin = @{}
    Get-Content (Join-Path $PSScriptRoot 'winsw.sha256') | ForEach-Object { if ($_ -match '^(\w+)=(.+)$') { $pin[$Matches[1]] = $Matches[2].Trim() } }
    $exe = Join-Path $pop 'PopBlockService.exe'
    if (-not (Test-Path $exe) -or -not (Test-FileHash -Path $exe -Expected $pin.sha256)) {
        $download = Join-Path $pop 'winsw.download'
        Invoke-WebRequest -UseBasicParsing -Uri $pin.url -OutFile $download
        if (-not (Test-FileHash -Path $download -Expected $pin.sha256)) {
            Remove-Item $download -Force
            throw 'The downloaded service wrapper does not match the pinned SHA-256. Not installing it.'
        }
        Move-Item -Force -Path $download -Destination $exe
    }
    $template = Get-Content -Raw -Path (Join-Path $PSScriptRoot 'PopBlock.xml.template')
    $xml = Expand-Template -Template $template -Values @{ NODE = $node; REPO = $repo; CONFIG = $configPath; LOGS = (Join-Path $pop 'logs') }
    Set-Content -Path (Join-Path $pop 'PopBlockService.xml') -Value $xml -Encoding UTF8
    if (-not (Get-Service -Name PopBlock -ErrorAction SilentlyContinue)) {
        & $exe install
        if ($LASTEXITCODE -ne 0) { throw 'Service install failed.' }
    }
    & sc.exe config PopBlock obj= 'NT AUTHORITY\LocalService' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not set the service account to LocalService.' }

    # 7. Start, and wait until it answers
    Write-Step 'Starting the service'
    Start-Service -Name PopBlock
    $deadline = (Get-Date).AddSeconds(45)
    while (-not (Test-SinkholeProbe)) {
        if ((Get-Date) -gt $deadline) { throw "The service did not answer. See $(Join-Path $pop 'logs'). DNS was not changed." }
        Start-Sleep -Seconds 2
    }

    # 8. Point DNS at the sinkhole, then check normal lookups still work
    Write-Step 'Switching DNS to the sinkhole'
    $dnsChanged = $true
    Set-SinkholeDns -Adapters $adapters
    Start-Sleep -Seconds 2
    $null = Resolve-DnsName -Name 'example.com' -DnsOnly -ErrorAction Stop

    # 9. Edge Secure DNS
    $state = @{ edgePolicyCreated = $false; edgePolicyPrevious = $null }
    if (Test-Path $statePath) { $state = @{} ; (Get-Content -Raw $statePath | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $state[$_.Name] = $_.Value } }
    Write-Step 'Edge Secure DNS'
    Write-Host 'Edge can send DNS over its own encrypted channel and skip PopBlock. Turning that off uses a'
    Write-Host 'browser policy, so Edge will show "Managed by your organization".'
    if (Confirm-Step 'Turn off Edge Secure DNS?') {
        $key = 'HKLM:\SOFTWARE\Policies\Microsoft\Edge'
        if (-not (Test-Path $key)) { New-Item -Path $key -Force | Out-Null }
        $previous = (Get-ItemProperty -Path $key -Name DnsOverHttpsMode -ErrorAction SilentlyContinue).DnsOverHttpsMode
        if ($null -eq $previous) { $state.edgePolicyCreated = $true } else { $state.edgePolicyPrevious = $previous }
        Set-ItemProperty -Path $key -Name DnsOverHttpsMode -Value 'off'
    } else {
        Write-Host 'Skipped. Do it by hand: edge://settings/privacy > Use secure DNS > Off.'
    }
    $state | ConvertTo-Json | Set-Content -Path $statePath -Encoding UTF8

    # 10. Watchdog and helpers
    Write-Step 'Registering the watchdog'
    foreach ($file in 'watchdog.ps1', 'restore-dns.ps1', 'popblock.ps1') { Copy-Item -Force (Join-Path $PSScriptRoot $file) $pop }
    Copy-Item -Force (Join-Path $PSScriptRoot 'lib\PopBlock.psm1') (Join-Path $pop 'lib\PopBlock.psm1')
    if (-not [System.Diagnostics.EventLog]::SourceExists('PopBlock')) { New-EventLog -LogName Application -Source PopBlock }
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $pop 'watchdog.ps1')`""
    $triggers = @(
        (New-ScheduledTaskTrigger -AtStartup),
        (New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650))
    )
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 50) -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    $principalTask = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    Register-ScheduledTask -TaskName 'PopBlock Watchdog' -Action $action -Trigger $triggers -Settings $settings -Principal $principalTask -Force | Out-Null

    $menu = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\PopBlock'
    New-Item -ItemType Directory -Force -Path $menu | Out-Null
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $menu 'PopBlock - pause 15 min (captive portal).lnk'))
    $link.TargetPath = 'powershell.exe'
    $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $pop 'popblock.ps1')`" pause 15"
    $link.Save()
} catch {
    Write-Error "Install failed: $($_.Exception.Message)"
    if ($dnsChanged -and (Test-Path $backupPath)) {
        Write-Warning 'Restoring the original DNS settings.'
        Restore-DnsFromBackup -Entries (Read-DnsBackup -Path $backupPath)
    }
    exit 1
}

# 11. Next steps
Write-Host ''
Write-Host 'PopBlock DNS protection is on. Now load the extension:'
Write-Host '  1. Open edge://extensions and turn on Developer mode.'
Write-Host "  2. Load unpacked: $(Join-Path $repo 'extension')"
Write-Host '  3. Copy the extension ID, put it in "extensionId" in'
Write-Host "     $configPath"
Write-Host '     then run: Restart-Service PopBlock'
Write-Host '  4. In the extension options, Sinkhole tab: paste the token from'
Write-Host "     $tokenPath"
Write-Host ''
Write-Host "To undo everything: scripts\windows\uninstall.ps1 (or, in an emergency: $(Join-Path $pop 'restore-dns.ps1'))"
