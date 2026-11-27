$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Import-Module (Join-Path $here '..\lib\PopBlock.psm1') -Force

function New-Adapter($Name, $Description, $Status = 'Up', $Index = 1) {
    [pscustomobject]@{ Name = $Name; InterfaceDescription = $Description; Status = $Status; InterfaceIndex = $Index }
}

Describe 'Select-ActiveAdapters' {
    It 'keeps real adapters that are up' {
        $result = @(Select-ActiveAdapters -Adapters @(New-Adapter 'Ethernet' 'Intel(R) Ethernet Connection'))
        $result.Count | Should Be 1
    }
    It 'drops adapters that are down' {
        @(Select-ActiveAdapters -Adapters @(New-Adapter 'Wi-Fi' 'Intel Wi-Fi' 'Disconnected')).Count | Should Be 0
    }
    It 'drops loopback and host-only virtual switches' {
        $adapters = @(
            (New-Adapter 'Loopback' 'Microsoft KM-TEST Loopback Adapter'),
            (New-Adapter 'vEthernet (WSL)' 'Hyper-V Virtual Ethernet Adapter'),
            (New-Adapter 'VirtualBox' 'VirtualBox Host-Only Ethernet Adapter')
        )
        @(Select-ActiveAdapters -Adapters $adapters).Count | Should Be 0
    }
    It 'drops each known VPN adapter' {
        foreach ($vpn in 'WireGuard Tunnel', 'TAP-Windows Adapter V9', 'OpenVPN Data Channel Offload', 'Cisco AnyConnect', 'Fortinet Virtual Ethernet', 'PANGP Virtual Ethernet GlobalProtect', 'NordLynx Tunnel', 'Tailscale Tunnel') {
            @(Select-ActiveAdapters -Adapters @(New-Adapter 'VPN' $vpn)).Count | Should Be 0
        }
    }
}

Describe 'DNS backup' {
    $path = Join-Path $env:TEMP ("popblock-backup-" + [guid]::NewGuid() + '.json')
    AfterEach { Remove-Item $path -ErrorAction SilentlyContinue }

    It 'round-trips a DHCP and a static interface' {
        $entries = @(
            (New-DnsBackupEntry -Alias 'Ethernet' -Index 3 -Servers4 @('192.168.1.1') -Servers6 @() -Dhcp4 $true -Dhcp6 $true),
            (New-DnsBackupEntry -Alias 'Wi-Fi' -Index 4 -Servers4 @('1.1.1.1', '1.0.0.1') -Servers6 @('2606:4700:4700::1111') -Dhcp4 $false -Dhcp6 $false)
        )
        $null = Export-DnsBackup -Path $path -Entries $entries
        $read = @(Read-DnsBackup -Path $path)
        $read.Count | Should Be 2
        $read[0].alias | Should Be 'Ethernet'
        $read[0].dhcp4 | Should Be $true
        @($read[1].servers4).Count | Should Be 2
        $read[1].dhcp4 | Should Be $false
    }
    It 'refuses to overwrite an existing backup' {
        $entry = New-DnsBackupEntry -Alias 'Ethernet' -Index 3 -Servers4 @('192.168.1.1') -Dhcp4 $true -Dhcp6 $true
        $null = Export-DnsBackup -Path $path -Entries @($entry)
        { Export-DnsBackup -Path $path -Entries @($entry) } | Should Throw
    }
    It 'does not record an interface that already points at the sinkhole' {
        $entry = New-DnsBackupEntry -Alias 'Ethernet' -Index 3 -Servers4 @('127.0.0.1') -Servers6 @('::1') -Dhcp4 $false -Dhcp6 $false
        $kept = @(Export-DnsBackup -Path $path -Entries @($entry))
        $kept.Count | Should Be 0
    }
    It 'treats a null IPv6 server list as empty when checking for the sinkhole' {
        $entry = New-DnsBackupEntry -Alias 'Ethernet' -Index 3 -Servers4 @('127.0.0.1') -Servers6 $null -Dhcp4 $false -Dhcp6 $false
        @(Export-DnsBackup -Path $path -Entries @($entry)).Count | Should Be 0
    }
    It 'fails clearly when there is no backup' {
        { Read-DnsBackup -Path $path } | Should Throw
    }
}

Describe 'Get-RestorePlan' {
    It 'resets a DHCP interface' {
        $plan = Get-RestorePlan (New-DnsBackupEntry -Alias 'E' -Index 1 -Servers4 @('192.168.1.1') -Dhcp4 $true -Dhcp6 $true)
        $plan.Reset | Should Be $true
        $plan.Static.Count | Should Be 0
    }
    It 'restores static servers exactly' {
        $plan = Get-RestorePlan (New-DnsBackupEntry -Alias 'E' -Index 1 -Servers4 @('1.1.1.1', '1.0.0.1') -Servers6 @('2606:4700:4700::1111') -Dhcp4 $false -Dhcp6 $false)
        $plan.Reset | Should Be $false
        $plan.Static.Count | Should Be 3
    }
    It 'resets and keeps the static family for a mixed interface' {
        $plan = Get-RestorePlan (New-DnsBackupEntry -Alias 'E' -Index 1 -Servers4 @('10.0.0.1') -Servers6 @('fd00::1') -Dhcp4 $true -Dhcp6 $false)
        $plan.Reset | Should Be $true
        $plan.Static -contains 'fd00::1' | Should Be $true
        $plan.Static -contains '10.0.0.1' | Should Be $false
    }
}

Describe 'Get-WatchdogNextState' {
    function S($mode, $f = 0, $s = 0) { @{ Mode = $mode; Failures = $f; Successes = $s } }

    It 'stays in sinkhole mode on a healthy probe and clears failures' {
        $n = Get-WatchdogNextState -State (S 'sinkhole' 1) -ProbeOk $true -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'sinkhole'; $n.Failures | Should Be 0; $n.Action | Should Be 'none'
    }
    It 'counts one failure without switching' {
        $n = Get-WatchdogNextState -State (S 'sinkhole') -ProbeOk $false -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'sinkhole'; $n.Failures | Should Be 1; $n.Action | Should Be 'none'
    }
    It 'switches to fallback after two failures in a row' {
        $n = Get-WatchdogNextState -State (S 'sinkhole' 1) -ProbeOk $false -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'fallback'; $n.Action | Should Be 'to-fallback'; $n.Failures | Should Be 0
    }
    It 'does not switch when only the upstream is down' {
        $n = Get-WatchdogNextState -State (S 'sinkhole') -ProbeOk $true -UpstreamOk $false -Paused $false
        $n.Mode | Should Be 'sinkhole'; $n.Action | Should Be 'warn-upstream'
    }
    It 'needs three healthy runs to leave fallback' {
        $n = Get-WatchdogNextState -State (S 'fallback' 0 1) -ProbeOk $true -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'fallback'; $n.Successes | Should Be 2
        $n = Get-WatchdogNextState -State (S 'fallback' 0 2) -ProbeOk $true -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'sinkhole'; $n.Action | Should Be 'to-sinkhole'
    }
    It 'resets the success count on an unhealthy run in fallback' {
        $n = Get-WatchdogNextState -State (S 'fallback' 0 2) -ProbeOk $false -UpstreamOk $true -Paused $false
        $n.Mode | Should Be 'fallback'; $n.Successes | Should Be 0; $n.Action | Should Be 'none'
    }
    It 'does nothing while paused' {
        $n = Get-WatchdogNextState -State (S 'sinkhole' 1) -ProbeOk $false -UpstreamOk $false -Paused $true
        $n.Mode | Should Be 'sinkhole'; $n.Failures | Should Be 1; $n.Action | Should Be 'none'
    }
}

Describe 'Test-LoopbackPort53' {
    It 'reports whether 127.0.0.1 and ::1 port 53 can be bound, without throwing' {
        $r = Test-LoopbackPort53
        ($r.Free -is [bool]) | Should Be $true
        @($r.Failed).Count | Should Be $(if ($r.Free) { 0 } else { @($r.Failed).Count })
    }
}

Describe 'Get-Port53Advice' {
    function O($proc, $services = @(), $procId = 100) { [pscustomobject]@{ Protocol = 'UDP'; Pid = $procId; ProcessName = $proc; Services = $services } }

    It 'treats PopBlock itself as not blocking' {
        (Get-Port53Advice -Owners @(O 'node' @('PopBlock'))).Blocking | Should Be $false
    }
    It 'explains Internet Connection Sharing' {
        $a = Get-Port53Advice -Owners @(O 'svchost' @('SharedAccess'))
        $a.Blocking | Should Be $true
        $a.Message | Should Match 'SharedAccess'
    }
    It 'explains the Hyper-V and WSL proxy' {
        (Get-Port53Advice -Owners @(O 'svchost' @('hns'))).Message | Should Match 'networkingMode=mirrored'
    }
    It 'explains Docker Desktop' {
        (Get-Port53Advice -Owners @(O 'com.docker.backend')).Message | Should Match 'Docker'
    }
    It 'explains the DNS Server role' {
        (Get-Port53Advice -Owners @(O 'dns' @('DNS'))).Message | Should Match 'DNS Server'
    }
    It 'names an unknown process and never offers to kill it' {
        $a = Get-Port53Advice -Owners @(O 'weird' @() 4242)
        $a.Blocking | Should Be $true
        $a.Message | Should Match 'weird'
        $a.Message | Should Match 'will not stop it'
    }
}

Describe 'Expand-Template and Test-FileHash' {
    It 'fills placeholders' {
        Expand-Template -Template 'a={{A}} b={{B}}' -Values @{ A = '1'; B = '2' } | Should Be 'a=1 b=2'
    }
    It 'throws on an unfilled placeholder' {
        { Expand-Template -Template 'a={{A}} {{MISSING}}' -Values @{ A = '1' } } | Should Throw
    }
    It 'checks a file hash' {
        $file = Join-Path $env:TEMP ("popblock-hash-" + [guid]::NewGuid())
        Set-Content -Path $file -Value 'hello' -NoNewline
        $hash = (Get-FileHash $file -Algorithm SHA256).Hash
        Test-FileHash -Path $file -Expected $hash.ToLower() | Should Be $true
        Test-FileHash -Path $file -Expected ('0' * 64) | Should Be $false
        Test-FileHash -Path "$file.missing" -Expected $hash | Should Be $false
        Remove-Item $file
    }
}
