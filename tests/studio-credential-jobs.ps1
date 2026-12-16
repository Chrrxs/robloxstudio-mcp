# Offline Windows/WSL test. The victim is a sleeping PowerShell process; only
# the randomized mutexes in this temporary copy of the guard can be taken.
param([switch]$Outer)
$ErrorActionPreference = 'Stop'
$scripts = Join-Path $PSScriptRoot '..\scripts'
$id = 'rsmcp-guard-' + [Guid]::NewGuid().ToString('N')
$fixture = Join-Path ([IO.Path]::GetTempPath()) $id
$null = [IO.Directory]::CreateDirectory($fixture)
try {
    $source = [IO.File]::ReadAllText((Join-Path $scripts 'studio-credential-guard.cs'))
    $source = $source.Replace('www.roblox.com-RefreshingAccessTokenMutex-Studio', "$id-first").Replace('www.roblox.com-oauth2RefreshToken-Studio', "$id-second")
    if ($source.Contains('www.roblox.com') -or !$source.Contains("$id-first") -or !$source.Contains("$id-second")) { throw 'Unrecognized guard mutexes' }
    $source = $source.Replace('WaitMs = 30000', 'WaitMs = 1500')
    if ($Outer) {
        # Compile only the production job class. Never run the account launcher.
        $errors = $null
        $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $scripts 'studio-test-profile.ps1'), [ref]$null, [ref]$errors)
        if ($errors.Count) { throw ($errors | Out-String) }
        $initializer = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Initialize-StudioHarnessJob' }, $true)
        . ([scriptblock]::Create($initializer.Extent.Text))
        Initialize-StudioHarnessJob $source
    } else {
        [IO.File]::WriteAllText((Join-Path $fixture 'studio-credential-guard.cs'), $source)
        foreach ($name in @('studio-worker-job.cs', 'studio-worker-job.ps1')) { [IO.File]::Copy((Join-Path $scripts $name), (Join-Path $fixture $name)) }
        & (Join-Path $fixture 'studio-worker-job.ps1') -Mode Library
    }

    function Test-Refresh($mode, $lock, [bool]$busy) {
        $ready = [Threading.EventWaitHandle]::new($false, 'ManualReset', "$id-ready")
        $saved = [Threading.EventWaitHandle]::new($false, 'ManualReset', "$id-saved")
        $ms = if ($busy) { 30000 } else { 900 }
        $command = @"
`$mutex = [Threading.Mutex]::new(`$false, '$id-$lock')
`$null = `$mutex.WaitOne()
`$null = [Threading.EventWaitHandle]::OpenExisting('$id-ready').Set()
Start-Sleep -Milliseconds $ms
`$null = [Threading.EventWaitHandle]::OpenExisting('$id-saved').Set()
`$mutex.ReleaseMutex()
Start-Sleep -Seconds 30
"@
        $exe = Join-Path $PSHOME 'powershell.exe'
        $arguments = [string[]]@('-NoProfile', '-NonInteractive', '-EncodedCommand', [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command)))
        $job = $null
        $victim = $null
        $conflict = $null
        try {
            if ($mode -eq 'outer') {
                $job = New-Object StudioHarnessJob
                $victim = Start-Process $exe -ArgumentList $arguments -WindowStyle Hidden -PassThru
                $job.Assign($victim.Handle)
            } else {
                $name = 'Local\RsmcpStudioWorker-' + [Guid]::NewGuid().ToString('N')
                $job = [StudioWorkerJob]::Create($name, $false)
                $launcher = [StudioWorkerJob]::Open($name)
                try { $victim = [Diagnostics.Process]::GetProcessById($launcher.Launch($exe, $arguments, $fixture)) }
                finally { $launcher.Dispose() }
                $null = $victim.Handle
            }
            if (!$ready.WaitOne(10000)) { throw "$mode victim did not start its refresh" }
            if ($mode -eq 'lock-error') {
                # Opening a mutex fails when the name identifies an event.
                $conflict = [Threading.EventWaitHandle]::new($false, 'ManualReset', "$id-second")
            }
            $refused = $false
            try {
                if ($mode -in @('worker', 'lock-error')) { $job.Drain(0, 5000, [string[]]@()) }
                if ($mode -eq 'failed-drain') {
                    try { $job.Drain(0, 5000, [string[]]@('powershell.exe')); throw 'Expected installer grace failure' }
                    catch { if ($_.Exception.Message -notmatch 'installer did not finish') { throw } }
                }
                $job.Dispose()
            } catch {
                if ($_.Exception.Message -notmatch 'refusing to terminate') { throw }
                $refused = $true
            }
            # The real broker/supervisor reaches finally even after a refusal.
            $job.Dispose()
            if ($busy -or $conflict) {
                if (!$refused -or $victim.WaitForExit(100)) { throw "$mode killed with an unavailable lock" }
            } elseif ($refused -or !$victim.HasExited -or !$saved.WaitOne(0)) {
                throw "$mode did not wait for $lock refresh persistence and then confirm exit"
            }
            Write-Output "guard passed: $mode $lock busy=$busy"
        } finally {
            if ($victim) {
                if (!$victim.HasExited) { $victim.Kill(); $victim.WaitForExit() }
                $victim.Dispose()
            }
            if ($job) { $job.Dispose() }
            if ($conflict) { $conflict.Dispose() }
            $ready.Dispose()
            $saved.Dispose()
        }
    }
    if ($Outer) {
        Test-Refresh outer first $false
        Test-Refresh outer second $true
    } else {
        Test-Refresh worker second $false
        Test-Refresh worker first $true
        Test-Refresh lock-error first $false
        Test-Refresh failed-drain first $false
        # Each production supervisor compiles the shared type in its own host.
        & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $PSCommandPath -Outer
        if ($LASTEXITCODE -ne 0) { throw 'Outer job fixture failed.' }
    }
} finally { [IO.Directory]::Delete($fixture, $true) }
