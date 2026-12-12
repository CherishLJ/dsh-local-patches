<#
.SYNOPSIS
  重启（或仅退出/核验）Windows 官方 DeepSeek Harness 桌面客户端。

.DESCRIPTION
  设计要点：真正执行“杀进程 + 重新拉起”的动作交给一个由“任务计划程序”启动的
  分离工作者（-Mode Worker）。因为调用方往往就是 DSH 会话里的 shell（它会随应用一起
  被杀），只有独立于应用进程树的调度器才能保证重启动作跑完。

  模式：
    Status   只读：报告实例、进程树、端口、日志目录。
    DryRun   只读：打印将要执行的全部动作，不产生任何副作用。
    SelfTest 安全自检：验证日志目录可写、任务计划往返、分离启动与子进程创建能力。
    Restart  真正重启：写计划文件 → 注册并启动任务计划工作者 → 交还控制权。
    Stop     只退出不重启：与 Restart 相同，只是不再拉起应用。
    Worker   由任务计划/分离启动器调用的内部模式，负责杀进程与重新拉起。
    Verify   只读：读取最近一次重启日志 + 当前实例状态，给出 PASS/FAIL 证据。

  安全护栏：
    - 只会操作路径位于 %LOCALAPPDATA%\Programs\ 下、文件名为 `DeepSeek Harness.exe` 的进程；
    - 在 DSH 会话内（存在 $env:DSH_SESSION_ID）执行 Restart/Stop 必须显式给出
      -AcknowledgeSessionLoss，否则拒绝执行并说明后果；
    - 不修改任何配置、不读写凭据、不动其它应用。

.NOTES
  兼容 Windows PowerShell 5.1（任务计划里用系统自带 powershell.exe 启动）。
  日志默认写入 %DSH_HOME%\logs\restart-desktop\ 。
#>
[CmdletBinding()]
param(
    [ValidateSet('Status', 'DryRun', 'SelfTest', 'Restart', 'Stop', 'Worker', 'Verify')]
    [string]$Mode = 'Status',

    [int]$DelaySeconds = 5,
    [int]$GracefulSeconds = 8,
    [int]$TimeoutSeconds = 150,

    [string]$LogRoot,
    [string]$PlanFile,

    [switch]$AcknowledgeSessionLoss,

    # 重启后把原 Session 的续跑提示词交还给宿主。
    [switch]$ContinueSession,
    [string]$SessionId,
    [string]$ContinuationPrompt = '客户端已重启，请从上次中断处继续。',

    [ValidateSet('Auto', 'Explorer', 'Task', 'Wmi', 'Process')]
    [string]$LaunchMethod = 'Auto',

    # 在「进程已停、尚未拉起」之间执行的脚本路径。
    #
    # 这个窗口很关键：桌面宿主**在关闭过程中**才写 profile 的 package.json，
    # 运行中改它会被下一次关闭覆盖。凡是"改了必须在启动时被读到"的东西
    # （典型：dsh.profile.bundles 的丢失条目修复），都必须挂在这里。
    [string]$PreRelaunchScript,

    [switch]$TestWmi,
    [int]$TailLines = 40,

    # 仅影响 DryRun 的预演内容：预览“重启”还是“只退出”
    [ValidateSet('Restart', 'Stop')]
    [string]$PreviewAction = 'Restart'
)

$ErrorActionPreference = 'Continue'
$TaskName = 'dsh-restart-desktop-worker'
$ExeLeaf = 'DeepSeek Harness.exe'
$TrustedRoots = @(
    (Join-Path $env:LOCALAPPDATA 'Programs')
)

# ---------------------------------------------------------------- 基础工具

function Get-DshHome {
    if ($env:DSH_HOME) { return $env:DSH_HOME }
    return (Join-Path $env:USERPROFILE '.dsh')
}

function Get-DefaultLogRoot {
    if ($LogRoot) { return $LogRoot }
    return (Join-Path (Get-DshHome) 'logs\restart-desktop')
}

function Write-Log {
    param([string]$Path, [string]$Message, [string]$Level = 'INFO')
    if (-not $Path) { return }
    $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    for ($i = 0; $i -lt 3; $i++) {
        try {
            Add-Content -LiteralPath $Path -Value $line -Encoding UTF8 -ErrorAction Stop
            return
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
}

function Write-Out {
    param([string]$Text = '')
    Write-Host $Text
}

function Test-TrustedDshExe {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    if ((Split-Path -Leaf $Path) -ne $ExeLeaf) { return $false }
    foreach ($root in $TrustedRoots) {
        if ($Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
    return $false
}

function Get-PortForPid {
    param([int]$ProcessId)
    try {
        $conn = Get-NetTCPConnection -State Listen -OwningProcess $ProcessId -ErrorAction Stop | Select-Object -First 1
        if ($conn) { return [int]$conn.LocalPort }
    } catch { }
    return $null
}

function Get-DshInstance {
    $info = [ordered]@{
        Running     = $false
        MainPid     = $null
        HostPid     = $null
        RunnerPids  = @()
        ExePath     = $null
        InstallDir  = $null
        Port        = $null
        Url         = $null
        ProfileDir  = $env:DSH_PROFILE_DIR
        UserDataDir = (Join-Path $env:APPDATA '@deepseek-ai\dsh-desktop')
        Procs       = @()
    }

    $procs = @()
    try {
        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='$ExeLeaf'" -ErrorAction Stop)
    } catch { $procs = @() }

    if ($procs.Count -gt 0) {
        $appPids = @($procs | ForEach-Object { [int]$_.ProcessId })
        $hostProc = $procs | Where-Object { $_.CommandLine -match 'dsh-desktop-host' } | Select-Object -First 1
        # 主进程＝父进程不在本应用进程集合内、且不是 Chromium 子进程/host 的那个进程；退回“最早创建”
        $main = $procs | Where-Object {
            $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'dsh-desktop-host' -and ($appPids -notcontains [int]$_.ParentProcessId)
        } | Sort-Object CreationDate | Select-Object -First 1
        if (-not $main) {
            $main = $procs | Where-Object { $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'dsh-desktop-host' } | Sort-Object CreationDate | Select-Object -First 1
        }

        if (-not $main -and $hostProc) {
            $cursor = $hostProc
            $guard = 0
            while ($cursor -and $cursor.ParentProcessId -and $guard -lt 12) {
                $guard++
                $parent = $null
                try { $parent = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $cursor.ParentProcessId) -ErrorAction Stop } catch { $parent = $null }
                if (-not $parent) { break }
                if ($parent.Name -eq $ExeLeaf -and $parent.CommandLine -notmatch '--type=') { $main = $parent; break }
                $cursor = $parent
            }
        }

        if ($main) {
            $info.Running = $true
            $info.MainPid = [int]$main.ProcessId
            $info.ExePath = $main.ExecutablePath
        }
        if ($hostProc) { $info.HostPid = [int]$hostProc.ProcessId }
        if (-not $info.ExePath -and $hostProc) { $info.ExePath = $hostProc.ExecutablePath }
        if (-not $info.ProfileDir -and $hostProc) {
            # Desktop host receives the profile directory as an argv token. The
            # tool shell does not inherit DSH_PROFILE_DIR, so derive it here.
            $match = [regex]::Match($hostProc.CommandLine, '(?i)([A-Z]:\\[^"]*?\\profiles\\[^\\"/]+)')
            if ($match.Success) { $info.ProfileDir = $match.Groups[1].Value.Trim() }
        }
        if (-not $info.ProfileDir) {
            $info.ProfileDir = Join-Path (Get-DshHome) 'profiles\desktop'
        }
        if ($info.ProfileDir) { $info.ProfileDir = $info.ProfileDir.Trim() }

        $info.Procs = @($procs | ForEach-Object {
            $cmd = $_.CommandLine
            $kind = 'other'
            if ($cmd -match 'dsh-desktop-host') { $kind = 'host' }
            elseif ($cmd -match 'subprocess-local.*runner\.js') { $kind = 'runner' }
            elseif ($cmd -match '--type=renderer') { $kind = 'renderer' }
            elseif ($cmd -match '--type=gpu-process') { $kind = 'gpu' }
            elseif ($cmd -match '--type=utility') { $kind = 'utility' }
            elseif ($cmd -notmatch '--type=') {
                if ($info.MainPid -and ([int]$_.ProcessId -eq [int]$info.MainPid)) { $kind = 'main' } else { $kind = 'main?' }
            }
            [pscustomobject]@{
                Pid    = [int]$_.ProcessId
                Parent = [int]$_.ParentProcessId
                Kind   = $kind
            }
        })
        $info.RunnerPids = @($info.Procs | Where-Object { $_.Kind -eq 'runner' -or $_.Kind -eq 'main?' } | ForEach-Object { $_.Pid })
    }

    if (-not $info.ExePath) {
        # 回退路径按「已安装但未运行」场景探测:实际安装布局是
        # %LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe(2026-10-11 重装后)。
        # 旧回退只拼 Programs\<leaf>,命中不存在的旧布局 → Test-TrustedDshExe 拒绝 → Restart 退出码 3。
        $candidates = @(
            (Join-Path $env:LOCALAPPDATA ('Programs\DeepSeek Harness\{0}' -f $ExeLeaf)),
            (Join-Path $env:LOCALAPPDATA ('Programs\{0}' -f $ExeLeaf))
        )
        foreach ($candidate in $candidates) {
            if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                $info.ExePath = $candidate
                break
            }
        }
        if (-not $info.ExePath) {
            # 两处候选都不存在时保留旧行为(让信任检查给出明确失败,而不是静默换路径)
            $info.ExePath = Join-Path $env:LOCALAPPDATA ('Programs\{0}' -f $ExeLeaf)
        }
    }
    $info.InstallDir = Split-Path -Parent $info.ExePath

    $port = $null
    if ($info.HostPid) { $port = Get-PortForPid -ProcessId $info.HostPid }
    if (-not $port -and $env:DSH_WEB_URL -and $env:DSH_WEB_URL -match ':(\d+)') { $port = [int]$Matches[1] }
    if ($port) {
        $info.Port = $port
        $info.Url = 'http://127.0.0.1:{0}' -f $port
    }
    return $info
}

function Get-DshTree {
    param([int]$RootPid)
    $all = @()
    try { $all = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) } catch { return @() }

    $byParent = @{}
    foreach ($p in $all) {
        $key = [int]$p.ParentProcessId
        if (-not $byParent.ContainsKey($key)) { $byParent[$key] = New-Object System.Collections.ArrayList }
        [void]$byParent[$key].Add($p)
    }

    $result = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue($RootPid)
    $seen = @{}
    while ($queue.Count -gt 0) {
        $current = [int]$queue.Dequeue()
        if ($seen.ContainsKey($current)) { continue }
        $seen[$current] = $true
        if ($byParent.ContainsKey($current)) {
            foreach ($child in $byParent[$current]) {
                [void]$result.Add($child)
                $queue.Enqueue([int]$child.ProcessId)
            }
        }
    }
    return $result
}

function Get-AppProcesses {
    param([string]$ExePath)
    $list = @()
    try {
        $list = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='$ExeLeaf'" -ErrorAction Stop)
    } catch { $list = @() }
    if ($ExePath) {
        $list = @($list | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -ieq $ExePath })
    }
    return $list
}

function Wait-For {
    param(
        [scriptblock]$Condition,
        [int]$TimeoutSeconds = 60,
        [int]$IntervalMs = 500
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $value = $false
        try { $value = [bool](& $Condition) } catch { $value = $false }
        if ($value) { return $true }
        Start-Sleep -Milliseconds $IntervalMs
    }
    return $false
}

function Get-NodeSidecars {
    $list = @()
    try {
        $nodes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    } catch { return @() }
    $dshHomeForMatch = Get-DshHome
    foreach ($n in $nodes) {
        $cmd = $n.CommandLine
        if (-not $cmd) { continue }
        if ($cmd -notmatch [regex]::Escape($dshHomeForMatch)) { continue }
        $port = Get-PortForPid -ProcessId ([int]$n.ProcessId)
        $list += [pscustomobject]@{
            Pid       = [int]$n.ProcessId
            Parent    = [int]$n.ParentProcessId
            Started   = $n.CreationDate
            Port      = $port
            Cmd       = ($cmd -replace '\s+', ' ')
        }
    }
    return $list
}

# ---------------------------------------------------------------- 计划文件

function New-RestartPlan {
    param(
        [object]$Instance,
        [bool]$Relaunch,
        [string]$LogPath
    )
    return [ordered]@{
        Schema          = 1
        Created         = (Get-Date).ToString('o')
        CreatedBy       = ('pid={0} session={1} user={2}' -f $PID, (Get-Process -Id $PID).SessionId, $env:USERNAME)
        TaskName        = $TaskName
        MainPid         = $Instance.MainPid
        HostPid         = $Instance.HostPid
        ExePath         = $Instance.ExePath
        InstallDir      = $Instance.InstallDir
        Port            = $Instance.Port
        Url             = $Instance.Url
        ProfileDir      = $Instance.ProfileDir
        DshSessionId    = $env:DSH_SESSION_ID
        Relaunch        = $Relaunch
        DelaySeconds    = $DelaySeconds
        GracefulSeconds = $GracefulSeconds
        TimeoutSeconds  = $TimeoutSeconds
        LogPath         = $LogPath
        ScriptPath      = $PSCommandPath
        PreRelaunchScript = $PreRelaunchScript
    }
}

function Show-Instance {
    param([object]$Instance)
    Write-Out '实例：'
    Write-Out ('  运行中          : {0}' -f $Instance.Running)
    Write-Out ('  主进程 PID      : {0}' -f $Instance.MainPid)
    Write-Out ('  host 进程 PID   : {0}' -f $Instance.HostPid)
    Write-Out ('  可执行文件      : {0}' -f $Instance.ExePath)
    Write-Out ('  安装目录        : {0}' -f $Instance.InstallDir)
    Write-Out ('  Web 端口/地址   : {0} / {1}' -f $Instance.Port, $Instance.Url)
    Write-Out ('  profile         : {0}' -f $Instance.ProfileDir)
    Write-Out ('  userData        : {0}' -f $Instance.UserDataDir)
    if ($Instance.Procs.Count -gt 0) {
        Write-Out '  进程树：'
        foreach ($p in ($Instance.Procs | Sort-Object Kind, Pid)) {
            Write-Out ('    {0,-9} pid={1,-7} parent={2}' -f $p.Kind, $p.Pid, $p.Parent)
        }
    } else {
        Write-Out '  进程树：        （无）'
    }
    $sidecars = Get-NodeSidecars
    if ($sidecars.Count -gt 0) {
        Write-Out '  DSH 相关 node 侧车进程：'
        foreach ($s in $sidecars) {
            Write-Out ('    pid={0,-7} parent={1,-7} port={2,-6} {3}' -f $s.Pid, $s.Parent, $s.Port, $s.Cmd)
        }
    }
}

# ---------------------------------------------------------------- 分离启动

function Start-DetachedWorker {
    param(
        [object]$Plan,
        [string]$LogPath,
        [string]$Method
    )
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
    $arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Mode Worker -PlanFile "{1}"' -f $Plan.ScriptPath, $Plan.PlanPath

    switch ($Method) {
        'Task' {
            $conhostExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
            if (Test-Path -LiteralPath $conhostExe) {
                $taskExe = $conhostExe
                $taskArgs = ('--headless "{0}" {1}' -f $psExe, $arguments)
            } else {
                $taskExe = $psExe
                $taskArgs = $arguments
            }
            $action = New-ScheduledTaskAction -Execute $taskExe -Argument $taskArgs
            $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddHours(2))
            $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
            $principal = New-ScheduledTaskPrincipal -UserId ('{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
            Register-ScheduledTask -TaskName $Plan.TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'DSH desktop restart worker (temporary)' -Force -ErrorAction Stop | Out-Null
            Start-ScheduledTask -TaskName $Plan.TaskName -ErrorAction Stop
            Write-Log -Path $LogPath -Message ('launcher=Task task={0} 已注册并启动（headless）' -f $Plan.TaskName)
            return ('Task:{0}' -f $Plan.TaskName)
        }
        'Explorer' {
            # Use the desktop Shell.Windows object, not Shell.Application directly:
            # the latter can still parent the child to the caller on some Windows builds.
            $shellWindows = (New-Object -ComObject 'Shell.Application').Windows()
            $desktop = $shellWindows.FindWindowSW([ref]0, [ref]0, 8, [ref]0, 1)
            if (-not $desktop) { throw '找不到 Explorer Desktop Shell.Windows 对象' }
            $desktop.Document.Application.ShellExecute($psExe, $arguments, $env:SystemRoot, 'open', 0)
            $workerPid = $null
            for ($i = 0; $i -lt 20; $i++) {
                $worker = Get-CimInstance -ClassName Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
                    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($Plan.PlanPath) } |
                    Select-Object -First 1
                if ($worker) { $workerPid = [int]$worker.ProcessId; break }
                Start-Sleep -Milliseconds 100
            }
            $handle = if ($workerPid) { "Explorer:{0}" -f $workerPid } else { 'Explorer:detached' }
            Write-Log -Path $LogPath -Message ('launcher={0}（父进程为 explorer.exe，与 DSH 进程树解耦）' -f $handle)
            return $handle
        }
        'Wmi' {
            $line = '{0} {1}' -f $psExe, $arguments
            $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line } -ErrorAction Stop
            if ($res.ReturnValue -ne 0) { throw ('WMI Win32_Process.Create 返回 {0}' -f $res.ReturnValue) }
            Write-Log -Path $LogPath -Message ('launcher=Wmi pid={0}' -f $res.ProcessId)
            return ('Wmi:{0}' -f $res.ProcessId)
        }
        'Process' {
            $argsList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $Plan.ScriptPath, '-Mode', 'Worker', '-PlanFile', $Plan.PlanPath)
            $p = Start-Process -FilePath $psExe -ArgumentList $argsList -WindowStyle Hidden -PassThru -ErrorAction Stop
            Write-Log -Path $LogPath -Message ('launcher=Process pid={0}（警告：该工作者位于应用进程树内，可能随杀进程一起终止）' -f $p.Id)
            return ('Process:{0}' -f $p.Id)
        }
    }
    throw ('未知 LaunchMethod: {0}' -f $Method)
}

function Invoke-WithFallback {
    param(
        [object]$Plan,
        [string]$LogPath,
        [string]$Preferred
    )
    $order = @()
    switch ($Preferred) {
        'Auto' { $order = @('Explorer', 'Wmi', 'Process') }
        default { $order = @($Preferred) }
    }
    $errors = @()
    foreach ($m in $order) {
        try {
            $handle = Start-DetachedWorker -Plan $Plan -LogPath $LogPath -Method $m
            return @{ Method = $m; Handle = $handle; Errors = $errors }
        } catch {
            $msg = '{0} 启动失败：{1}' -f $m, $_.Exception.Message
            $errors += $msg
            Write-Log -Path $LogPath -Message $msg -Level 'WARN'
        }
    }
    return @{ Method = $null; Handle = $null; Errors = $errors }
}

# ---------------------------------------------------------------- Worker 实现

function Invoke-WorkerKill {
    param([object]$Plan, [string]$LogPath)
    $killed = @()
    $mainPid = $Plan.MainPid

    if (-not $mainPid) {
        Write-Log -Path $LogPath -Message 'PHASE=KILL 跳过：计划中没有主进程 PID（应用本来就没有运行）'
        return $killed
    }

    $proc = Get-Process -Id $mainPid -ErrorAction SilentlyContinue
    if (-not $proc) {
        Write-Log -Path $LogPath -Message ('PHASE=KILL 跳过：主进程 {0} 已不存在' -f $mainPid)
        return $killed
    }

    $closed = $false
    try { $closed = $proc.CloseMainWindow() } catch { $closed = $false }
    Write-Log -Path $LogPath -Message ('PHASE=GRACE CloseMainWindow={0}（窗口可能只是隐藏到托盘，等待 {1}s 后强制结束）' -f $closed, $Plan.GracefulSeconds)
    if ($closed) {
        [void](Wait-For -Condition { -not (Get-Process -Id $mainPid -ErrorAction SilentlyContinue) } -TimeoutSeconds $Plan.GracefulSeconds)
    }

    if (Get-Process -Id $mainPid -ErrorAction SilentlyContinue) {
        Write-Log -Path $LogPath -Message ('PHASE=KILL taskkill /PID {0} /T /F' -f $mainPid)
        $out = ''
        try { $out = (& taskkill.exe /PID $mainPid /T /F 2>&1 | Out-String).Trim() } catch { $out = 'taskkill 调用异常：' + $_.Exception.Message }
        if ($out) { Write-Log -Path $LogPath -Message ('taskkill 输出：{0}' -f ($out -replace '\s+', ' ')) }
    }

    [void](Wait-For -Condition { -not (Get-Process -Id $mainPid -ErrorAction SilentlyContinue) } -TimeoutSeconds 30)

    # 兜底：清理仍在运行的同一可执行文件进程（例如与主进程树脱钩的孤儿）
    $strays = Get-AppProcesses -ExePath $Plan.ExePath
    foreach ($s in $strays) {
        $spid = [int]$s.ProcessId
        try {
            Stop-Process -Id $spid -Force -ErrorAction Stop
            $killed += $spid
            Write-Log -Path $LogPath -Message ('PHASE=KILL 兜底结束残留进程 pid={0}' -f $spid) -Level 'WARN'
        } catch {
            Write-Log -Path $LogPath -Message ('PHASE=KILL 无法结束残留进程 pid={0}：{1}' -f $spid, $_.Exception.Message) -Level 'WARN'
        }
    }

    $remaining = @(Get-AppProcesses -ExePath $Plan.ExePath)
    Write-Log -Path $LogPath -Message ('PHASE=KILL 完成，剩余应用进程数={0}' -f $remaining.Count)
    return $killed
}

function Invoke-WorkerRelaunch {
    param([object]$Plan, [string]$LogPath)
    $exePath = $Plan.ExePath
    if (-not (Test-TrustedDshExe -Path $exePath)) {
        Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH 拒绝：可执行文件不在受信任目录或文件名不符 -> {0}' -f $exePath) -Level 'ERROR'
        return $null
    }
    # 优先方式：通过 Windows Explorer (Shell.Application COM) 拉起应用
    # 核心优势：
    # 1. 由 explorer.exe 直接创建，父进程为 explorer.exe，与任务计划及工作者控制台完全解耦；
    # 2. 不附着于控制台，不继承任务计划 Job Object，关闭任何控制台窗口绝对不会连带杀死客户端；
    # 3. 行为与用户在桌面或开始菜单双击图标 100% 一致。
    $startedId = $null
    try {
        $shellWindows = (New-Object -ComObject 'Shell.Application').Windows()
        $desktop = $shellWindows.FindWindowSW([ref]0, [ref]0, 8, [ref]0, 1) # SWC_DESKTOP = 8, SWFO_NEEDDISPATCH = 1
        if ($desktop) {
            $desktop.Document.Application.ShellExecute($exePath, '', $Plan.InstallDir, 'open', 1)
            Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH 已通过 Explorer Desktop COM 启动 exe={0}' -f $exePath)
            $startedId = -1
        }
    } catch {
        Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH Explorer Desktop COM 启动异常：{0}' -f $_.Exception.Message) -Level 'WARN'
    }

    if (-not $startedId) {
        try {
            (New-Object -ComObject 'Shell.Application').ShellExecute($exePath, '', $Plan.InstallDir, 'open', 1)
            Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH 已通过 Shell.Application.ShellExecute 启动 exe={0}' -f $exePath)
            $startedId = -1
        } catch {
            Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH Shell.Application 回退异常：{0}' -f $_.Exception.Message) -Level 'WARN'
        }
    }

    if (-not $startedId) {
        try {
            $started = Start-Process -FilePath $exePath -WorkingDirectory $Plan.InstallDir -PassThru -ErrorAction Stop
            Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH 已通过 Start-Process 兜底启动 pid={0} exe={1}' -f $started.Id, $exePath)
            $startedId = $started.Id
        } catch {
            Write-Log -Path $LogPath -Message ('PHASE=RELAUNCH 启动失败：{0}' -f $_.Exception.Message) -Level 'ERROR'
            Write-Log -Path $LogPath -Message ('手动拉起命令：Start-Process -FilePath "{0}" -WorkingDirectory "{1}"' -f $exePath, $Plan.InstallDir) -Level 'ERROR'
            return $null
        }
    }
    return $startedId
}

function Invoke-WorkerVerifyPhase {
    param([object]$Plan, [string]$LogPath)
    $timeoutSec = [Math]::Min(30, [Math]::Max(10, [int]$Plan.TimeoutSeconds))

    $newMain = $null
    $detectedPort = $null
    $appOk = Wait-For -Condition {
        $inst = Get-DshInstance
        if ($inst.Running -and $inst.MainPid -and ($inst.MainPid -ne $Plan.MainPid)) {
            $newMain = $inst.MainPid
            if ($inst.Port) { $detectedPort = $inst.Port }
            return $true
        }
        return $false
    } -TimeoutSeconds $timeoutSec -IntervalMs 1000

    $appProcs = @(Get-AppProcesses -ExePath $Plan.ExePath)
    if (-not $newMain) {
        $candidate = $appProcs | Where-Object { $_.ProcessId -ne $Plan.MainPid } | Sort-Object CreationDate | Select-Object -Last 1
        if ($candidate) { $newMain = [int]$candidate.ProcessId }
    }

    $portOk = $null
    if ($detectedPort) {
        $portOk = $true
    } elseif ($Plan.Port) {
        $portOk = Wait-For -Condition {
            $conns = @(Get-NetTCPConnection -State Listen -LocalPort $Plan.Port -ErrorAction SilentlyContinue)
            return ($conns.Count -gt 0)
        } -TimeoutSeconds 5 -IntervalMs 1000
    }

    $windowOk = $false
    if ($newMain) {
        [void](Wait-For -Condition {
            $p = Get-Process -Id $newMain -ErrorAction SilentlyContinue
            return ($p -and $p.MainWindowHandle -ne 0)
        } -TimeoutSeconds 10 -IntervalMs 1000)
        $p2 = Get-Process -Id $newMain -ErrorAction SilentlyContinue
        if ($p2 -and $p2.MainWindowHandle -ne 0) { $windowOk = $true }
    }

    $finalPort = if ($detectedPort) { $detectedPort } else { $Plan.Port }
    Write-Log -Path $LogPath -Message ('PHASE=VERIFY 应用进程数={0} 新主进程={1} 端口{2}={3} 主窗口={4}' -f @($appProcs).Count, $newMain, $finalPort, $portOk, $windowOk)

    $ok = ($appOk -or (@($appProcs).Count -gt 0))
    if ($ok) {
        Write-Log -Path $LogPath -Message ('RESULT=OK 新主进程 pid={0}，Web 端口 {1}，主窗口={2}' -f $newMain, $finalPort, $windowOk)
    } else {
        Write-Log -Path $LogPath -Message ('RESULT=FAIL 应用进程={0} 新主进程={1} 端口={2}' -f @($appProcs).Count, $newMain, $portOk) -Level 'ERROR'
    }
    return $ok
}

function Invoke-Worker {
    param([string]$PlanPath)
    # 立即尝试隐藏控制台窗口（双重防护，彻底杜绝窗口可见）
    try {
        $sig = @'
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
'@
        $type = Add-Type -MemberDefinition $sig -Name ('WinApiHide' + [Guid]::NewGuid().ToString('N')) -Namespace Win32Util -PassThru -ErrorAction SilentlyContinue
        if ($type) {
            $hwnd = $type::GetConsoleWindow()
            if ($hwnd -and $hwnd -ne [IntPtr]::Zero) {
                [void]$type::ShowWindow($hwnd, 0)
            }
        }
    } catch { }

    if (-not $PlanPath -or -not (Test-Path -LiteralPath $PlanPath)) {
        Write-Host ('找不到计划文件：{0}' -f $PlanPath)
        exit 2
    }
    $plan = Get-Content -LiteralPath $PlanPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $logPath = $plan.LogPath
    Write-Log -Path $logPath -Message ('PHASE=START worker pid={0} session={1} plan={2}' -f $PID, (Get-Process -Id $PID).SessionId, $PlanPath)

    try {
        if ($plan.DelaySeconds -gt 0) {
            Write-Log -Path $logPath -Message ('PHASE=DELAY 等待 {0}s 让调用方收尾' -f $plan.DelaySeconds)
            Start-Sleep -Seconds $plan.DelaySeconds
        }

        [void](Invoke-WorkerKill -Plan $plan -LogPath $logPath)

        if ($plan.Port) {
            $portFree = Wait-For -Condition {
                $conns = @(Get-NetTCPConnection -State Listen -LocalPort $plan.Port -ErrorAction SilentlyContinue)
                return ($conns.Count -eq 0)
            } -TimeoutSeconds 30 -IntervalMs 500
            Write-Log -Path $logPath -Message ('PHASE=PORT 端口 {0} 释放={1}' -f $plan.Port, $portFree)
        }

        if ($plan.Relaunch) {
            # 拉起前钩子：进程已停、宿主不会再写盘，是唯一可靠的修复窗口。
            if ($plan.PreRelaunchScript) {
                if (-not (Test-Path -LiteralPath $plan.PreRelaunchScript -PathType Leaf)) {
                    throw ('PreRelaunchScript not found: {0}' -f $plan.PreRelaunchScript)
                }
                Write-Log -Path $logPath -Message ('PHASE=PRE_RELAUNCH 执行 {0}' -f $plan.PreRelaunchScript)
                try {
                    # $psExe 在其它函数里定义，工作函数作用域拿不到 —— 必须就地取。
                    $hookPs = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
                    if (-not (Test-Path -LiteralPath $hookPs)) { $hookPs = 'powershell.exe' }
                    $hookOut = & $hookPs -NoProfile -ExecutionPolicy Bypass -File $plan.PreRelaunchScript 2>&1 | Out-String
                    $hookCode = $LASTEXITCODE
                    Write-Log -Path $logPath -Message ('PHASE=PRE_RELAUNCH 退出码={0} 输出：{1}' -f $hookCode, ($hookOut -replace '\s+', ' ').Trim())
                } catch {
                    Write-Log -Path $logPath -Message ('PHASE=PRE_RELAUNCH 钩子异常：{0}' -f $_.Exception.Message) -Level 'WARN'
                    throw
                }
                if ($hookCode -ne 0) {
                    throw ('PreRelaunchScript failed with exit code {0}: {1}' -f $hookCode, $plan.PreRelaunchScript)
                }
            }
            $newPid = Invoke-WorkerRelaunch -Plan $plan -LogPath $logPath
            if ($newPid) { [void](Invoke-WorkerVerifyPhase -Plan $plan -LogPath $logPath) }
        } else {
            Write-Log -Path $logPath -Message 'RESULT=OK 按计划只退出，不重启（Relaunch=false）'
        }
    } catch {
        Write-Log -Path $logPath -Message ('RESULT=FAIL 工作者异常：{0}' -f $_.Exception.Message) -Level 'ERROR'
    } finally {
        try {
            if ($plan.TaskName -and (Get-ScheduledTask -TaskName $plan.TaskName -ErrorAction SilentlyContinue)) {
                Unregister-ScheduledTask -TaskName $plan.TaskName -Confirm:$false -ErrorAction Stop
                Write-Log -Path $logPath -Message ('PHASE=CLEANUP 已删除任务计划 {0}' -f $plan.TaskName)
            }
        } catch {
            Write-Log -Path $logPath -Message ('PHASE=CLEANUP 删除任务计划失败：{0}' -f $_.Exception.Message) -Level 'WARN'
        }
    }
    exit 0
}

# ---------------------------------------------------------------- 模式实现

function Invoke-Status {
    $instance = Get-DshInstance
    Show-Instance -Instance $instance
    Write-Out ''
    Write-Out ('日志目录        : {0}' -f (Get-DefaultLogRoot))
    Write-Out ('DSH 会话上下文  : DSH_SESSION_ID={0} DSH_WEB_URL={1} DSH_PROFILE={2}' -f $env:DSH_SESSION_ID, $env:DSH_WEB_URL, $env:DSH_PROFILE)
    Write-Out ('可信任 exe 检查 : {0}' -f (Test-TrustedDshExe -Path $instance.ExePath))
    Write-Out ''
    Write-Out '（只读模式，未做任何修改）'
}

function Invoke-DryRun {
    $instance = Get-DshInstance
    $logRoot = Get-DefaultLogRoot
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $logPath = Join-Path $logRoot ('restart-{0}.log' -f $stamp)
    $planPath = Join-Path $logRoot ('plan-{0}.json' -f $stamp)
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

    Write-Out '==== DryRun：以下为将要执行的动作，本模式不产生任何副作用 ===='
    Write-Out ''
    Show-Instance -Instance $instance
    Write-Out ''
    Write-Out '计划：'
    Write-Out ('  1. 写入日志          : {0}' -f $logPath)
    Write-Out ('  2. 写入计划文件      : {0}' -f $planPath)
    Write-Out ('  3. 启动分离工作者    : Explorer Desktop COM ShellExecute（父进程为 explorer.exe）')
    Write-Out ('     执行               : {0}' -f $psExe)
    Write-Out ('     参数               : -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Mode Worker -PlanFile "{1}"' -f $PSCommandPath, $planPath)
    Write-Out ('  4. 若 Explorer 启动失败，按 {0} 回退：Wmi → Process（Auto 不创建计划任务）' -f $LaunchMethod)
    Write-Out ('  5. 工作者等待 {0}s 后：CloseMainWindow 尝试优雅关闭，最多 {1}s 后 taskkill /PID {2} /T /F' -f $DelaySeconds, $GracefulSeconds, $instance.MainPid)
    $action = '只退出（不重启）'
    if ($PreviewAction -eq 'Restart') { $action = '重新启动 exe' }
    Write-Out ('  6. 工作者随后         : {0}（最多 30 秒验证）' -f $action)
    Write-Out ('  7. 重新拉起命令       : Explorer Desktop COM ShellExecute（父进程为 explorer.exe，与控制台及作业解耦）')
    Write-Out ('  8. 结果写入日志；之后可用 -Mode Verify 核验')
    if ($ContinueSession -and $PreviewAction -eq 'Restart') {
        $previewSession = if (-not [string]::IsNullOrWhiteSpace($SessionId)) { $SessionId } else { $env:DSH_SESSION_ID }
        $previewHandoff = Join-Path (Get-DshHome) 'logs\restart-desktop\pending-continuation.json'
        Write-Out ('  9. 写入续跑交接        : {0}（session={1}）' -f $previewHandoff, $(if ($previewSession) { $previewSession } else { '(未提供)' }))
        Write-Out ('     重启后提示词       : {0}' -f $ContinuationPrompt)
    }
    Write-Out ''
    Write-Out '风险提示：'
    Write-Out '  * 调用本脚本的会话（包括 DSH 里的 agent shell）会在第 5 步被强制终止，工具调用不会返回。'
    Write-Out '  * 应用进程树内所有子进程（含插件侧车进程）都会被结束。'
    Write-Out ''
    Write-Out '（DryRun 完成，未做任何修改）'
}

function Invoke-SelfTest {
    $logRoot = Get-DefaultLogRoot
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $marker = Join-Path $logRoot ('selftest-{0}.log' -f $stamp)
    $markerScript = Join-Path $logRoot ('selftest-{0}.ps1' -f $stamp)
    $taskName = 'dsh-restart-desktop-selftest'
    $results = @()

    Write-Out '==== SelfTest：安全自检（不重启应用） ===='
    Write-Out ''

    try {
        if (-not (Test-Path -LiteralPath $logRoot)) { New-Item -ItemType Directory -Force -Path $logRoot | Out-Null }
        Set-Content -LiteralPath (Join-Path $logRoot 'writetest.tmp') -Value 'ok' -Encoding UTF8
        Remove-Item -LiteralPath (Join-Path $logRoot 'writetest.tmp') -Force
        $results += 'PASS 日志目录可写：' + $logRoot
    } catch {
        $results += 'FAIL 日志目录不可写：' + $_.Exception.Message
    }

    $instance = Get-DshInstance
    if ($instance.ExePath) { $results += ('PASS 可执行文件解析：{0}（受信任={1}）' -f $instance.ExePath, (Test-TrustedDshExe -Path $instance.ExePath)) }
    else { $results += 'FAIL 无法解析可执行文件' }
    $results += ('INFO 当前实例：main={0} host={1} port={2} 进程数={3}' -f $instance.MainPid, $instance.HostPid, $instance.Port, $instance.Procs.Count)

    # 任务计划往返：证明“分离启动 + 子进程创建 + 交互会话”可用
    $childMarker = $marker + '.child'
    $script = @'
$out = '__OUT__'
$childOut = '__CHILD__'
function W($m) { Add-Content -LiteralPath $out -Value $m }
$me = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
$par = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $me.ParentProcessId)
W ("pid={0} session={1}" -f $PID, $me.SessionId)
W ("parent={0}/{1}" -f $par.Name, $me.ParentProcessId)
$gp = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $par.ParentProcessId)
W ("grandparent={0}/{1}" -f $gp.Name, $par.ParentProcessId)
try {
    $arg = "Set-Content -LiteralPath '{0}' -Value 'child-ok'" -f $childOut
    Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-Command',$arg -WindowStyle Hidden -ErrorAction Stop | Out-Null
    W 'spawn=requested'
} catch { W ('spawn=FAIL:' + $_.Exception.Message) }
Start-Sleep -Seconds 3
W ('child_marker_exists=' + (Test-Path -LiteralPath $childOut))
'@
    $script = $script.Replace('__OUT__', $marker).Replace('__CHILD__', $childMarker)
    Set-Content -LiteralPath $markerScript -Value $script -Encoding UTF8
    Remove-Item -LiteralPath $marker, $childMarker -ErrorAction SilentlyContinue

    try {
        $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $markerScript
        $conhostExe = Join-Path $env:SystemRoot 'System32\conhost.exe'
        if (Test-Path -LiteralPath $conhostExe) {
            $taskExe = $conhostExe
            $taskArgs = ('--headless "{0}" {1}' -f $psExe, $arguments)
        } else {
            $taskExe = $psExe
            $taskArgs = $arguments
        }
        $action = New-ScheduledTaskAction -Execute $taskExe -Argument $taskArgs
        $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddHours(2))
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
        $principal = New-ScheduledTaskPrincipal -UserId ('{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null
        Start-ScheduledTask -TaskName $taskName -ErrorAction Stop
        $appeared = Wait-For -Condition { Test-Path -LiteralPath $marker } -TimeoutSeconds 45 -IntervalMs 1000
        if ($appeared) {
            [void](Wait-For -Condition { (Get-Content -LiteralPath $marker -Raw -ErrorAction SilentlyContinue) -match 'child_marker_exists=' } -TimeoutSeconds 20 -IntervalMs 500)
            $markerText = (Get-Content -LiteralPath $marker -Raw -ErrorAction SilentlyContinue)
            $results += 'PASS 任务计划可注册并立即运行（分离工作者可用）'
            foreach ($line in (Get-Content -LiteralPath $marker)) { $results += ('      ' + $line) }
            if ($markerText -match 'child_marker_exists=True') {
                $results += 'PASS 分离工作者可以创建子进程（重启后能拉起 GUI）'
            } else {
                $results += 'FAIL 分离工作者未能创建子进程（重启后可能无法拉起 GUI）'
            }
        } else {
            $results += 'FAIL 任务计划已注册但标记文件未出现（工作者未运行）'
        }
    } catch {
        $results += ('FAIL 任务计划往返失败：' + $_.Exception.Message)
    } finally {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    }

    if ($TestWmi) {
        $wmiMarker = $marker + '.wmi'
        $wmiChildMarker = $wmiMarker + '.child'
        $wmiScript = Join-Path $logRoot ('selftest-{0}-wmi.ps1' -f $stamp)
        $wmiInner = Join-Path $logRoot ('selftest-{0}-wmi-child.ps1' -f $stamp)
        Set-Content -LiteralPath $wmiInner -Value ("Set-Content -LiteralPath '{0}' -Value 'wmi-child-ok'" -f $wmiChildMarker) -Encoding UTF8
        $wmiText = @'
$out = '__OUT__'
function W($m) { Add-Content -LiteralPath $out -Value $m }
W ("pid=$PID session=" + (Get-Process -Id $PID).SessionId)
try {
    Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','__INNER__' -WindowStyle Hidden -ErrorAction Stop | Out-Null
    W 'child_spawn=requested'
} catch { W ('child_spawn=FAIL:' + $_.Exception.Message) }
Start-Sleep -Seconds 3
W ('child_marker_exists=' + (Test-Path -LiteralPath '__CHILDMARK__'))
'@
        $wmiText = $wmiText.Replace('__OUT__', $wmiMarker).Replace('__INNER__', $wmiInner).Replace('__CHILDMARK__', $wmiChildMarker)
        Set-Content -LiteralPath $wmiScript -Value $wmiText -Encoding UTF8
        Remove-Item -LiteralPath $wmiMarker, $wmiChildMarker -ErrorAction SilentlyContinue
        try {
            $line = '{0} -NoProfile -ExecutionPolicy Bypass -File "{1}"' -f (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'), $wmiScript
            $res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line } -ErrorAction Stop
            $wmiAppeared = Wait-For -Condition { Test-Path -LiteralPath $wmiMarker } -TimeoutSeconds 45 -IntervalMs 1000
            if ($wmiAppeared) {
                $results += ('WMI 探针：Win32_Process.Create 返回 {0}，创建的进程写下了标记' -f $res.ReturnValue)
                foreach ($wmiLine in (Get-Content -LiteralPath $wmiMarker)) { $results += ('      ' + $wmiLine) }
            } else {
                $results += ('WMI 探针：Win32_Process.Create 返回 {0}，但标记文件未出现（该方式受限）' -f $res.ReturnValue)
            }
        } catch {
            $results += ('WMI 探针失败：' + $_.Exception.Message)
        }
    }
    Write-Out ($results -join [Environment]::NewLine)
    Write-Out ''
    Write-Out '（SelfTest 完成：未重启应用、未修改配置）'
}

function Invoke-Restart {
    param([bool]$Relaunch)
    $instance = Get-DshInstance
    $logRoot = Get-DefaultLogRoot
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $logPath = Join-Path $logRoot ('restart-{0}.log' -f $stamp)
    $planPath = Join-Path $logRoot ('plan-{0}.json' -f $stamp)

    if (-not (Test-TrustedDshExe -Path $instance.ExePath)) {
        Write-Out ('拒绝执行：可执行文件不在受信任位置或名称不符 -> {0}' -f $instance.ExePath)
        exit 3
    }
    $inSession = -not [string]::IsNullOrWhiteSpace($env:DSH_SESSION_ID)
    if ($inSession -and -not $AcknowledgeSessionLoss) {
        Write-Out '拒绝执行：当前处于 DSH 会话内，重启会终止该会话（连同正在进行的对话回合）。'
        Write-Out '确认后请加 -AcknowledgeSessionLoss 重新执行；或先用 -Mode DryRun 查看将要发生什么。'
        exit 4
    }

    if (-not (Test-Path -LiteralPath $logRoot)) { New-Item -ItemType Directory -Force -Path $logRoot | Out-Null }

    $effectiveSessionId = if (-not [string]::IsNullOrWhiteSpace($SessionId)) { $SessionId } else { $env:DSH_SESSION_ID }
    $handoffPath = Join-Path (Get-DshHome) 'logs\restart-desktop\pending-continuation.json'
    $handoffWritten = $false
    if ($ContinueSession -and $Relaunch) {
        if ([string]::IsNullOrWhiteSpace($effectiveSessionId)) {
            Write-Log -Path $logPath -Message 'ContinueSession requested but no DSH_SESSION_ID/-SessionId is available; continuation handoff skipped.' -Level 'WARN'
        } else {
            $handoffDir = Split-Path -Parent $handoffPath
            if (-not (Test-Path -LiteralPath $handoffDir)) { New-Item -ItemType Directory -Force -Path $handoffDir | Out-Null }
            $handoff = [ordered]@{
                version     = 1
                createdAt   = (Get-Date).ToString('o')
                profileDir  = $instance.ProfileDir
                sessionId   = $effectiveSessionId
                prompt      = $ContinuationPrompt
                sourcePid   = $PID
            }
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($handoffPath, ($handoff | ConvertTo-Json -Depth 4), $utf8NoBom)
            $handoffWritten = $true
            Write-Log -Path $logPath -Message ('Continuation handoff written: {0} session={1}' -f $handoffPath, $effectiveSessionId)
        }
    }

    $plan = New-RestartPlan -Instance $instance -Relaunch $Relaunch -LogPath $logPath
    $plan['PlanPath'] = $planPath
    $plan['ContinueSession'] = [bool]$ContinueSession
    $plan['SessionId'] = $effectiveSessionId
    $plan['ContinuationPrompt'] = $ContinuationPrompt
    $plan['HandoffPath'] = $handoffPath
    $plan | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $planPath -Encoding UTF8

    Write-Log -Path $logPath -Message ('======== 重启请求 ========')
    Write-Log -Path $logPath -Message ('实例：main={0} host={1} port={2} exe={3}' -f $instance.MainPid, $instance.HostPid, $instance.Port, $instance.ExePath)
    Write-Log -Path $logPath -Message ('调用方：pid={0} session={1} DSH_SESSION_ID={2}' -f $PID, (Get-Process -Id $PID).SessionId, $env:DSH_SESSION_ID)
    Write-Log -Path $logPath -Message ('计划文件：{0}（Relaunch={1} Delay={2}s Graceful={3}s）' -f $planPath, $Relaunch, $DelaySeconds, $GracefulSeconds)
    if ($instance.Port) {
        $owner = (Get-NetTCPConnection -State Listen -LocalPort $instance.Port -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($owner) { Write-Log -Path $logPath -Message ('端口 {0} 当前由 pid={1} 持有' -f $instance.Port, $owner.OwningProcess) }
    }

    $launch = Invoke-WithFallback -Plan $plan -LogPath $logPath -Preferred $LaunchMethod
    if (-not $launch.Method) {
        if ($handoffWritten -and (Test-Path -LiteralPath $handoffPath)) { Remove-Item -LiteralPath $handoffPath -Force -ErrorAction SilentlyContinue }
        Write-Log -Path $logPath -Message 'RESULT=FAIL 所有分离启动方式均失败，未重启' -Level 'ERROR'
        Write-Out '启动失败，未做任何破坏性操作。详情：'
        foreach ($e in $launch.Errors) { Write-Out ('  - ' + $e) }
        Write-Out ('日志：{0}' -f $logPath)
        exit 5
    }

    $verb = '重启'
    if (-not $Relaunch) { $verb = '退出' }
    Write-Out ('已通过 {0} 启动分离工作者（{1}）。' -f $launch.Method, $launch.Handle)
    Write-Out ('应用将在约 {0} 秒后被结束，并{1}。' -f $DelaySeconds, $(if ($Relaunch) { '重新启动' } else { '保持关闭' }))
    Write-Out ('日志：{0}' -f $logPath)
    Write-Out ('计划：{0}' -f $planPath)
    Write-Out ''
    if ($ContinueSession -and $Relaunch -and $handoffWritten) {
        Write-Out ('续跑交接已写入：{0}；客户端重启后由 local-patches 插件把提示词送回原 Session。' -f $handoffPath)
    } else {
        Write-Out '提示：本会话（含当前对话回合）即将被终止；重新打开应用后用 -Mode Verify 读取结论。'
    }
    exit 0
}

function Invoke-Verify {
    $logRoot = Get-DefaultLogRoot
    $instance = Get-DshInstance
    Write-Out '==== Verify：只读核验 ===='
    Write-Out ''
    Show-Instance -Instance $instance
    Write-Out ''

    $latest = $null
    $latestPlan = $null
    if (Test-Path -LiteralPath $logRoot) {
        $latest = Get-ChildItem -LiteralPath $logRoot -Filter 'restart-*.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        $latestPlan = Get-ChildItem -LiteralPath $logRoot -Filter 'plan-*.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    }

    if (-not $latest) {
        Write-Out ('未找到重启日志（目录：{0}）。' -f $logRoot)
        Write-Out '若应用当前正常运行，说明尚未执行过本技能的重启，或日志目录被清理。'
        exit 0
    }

    Write-Out ('最近日志：{0}（{1}，{2} 字节）' -f $latest.FullName, $latest.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'), $latest.Length)
    if ($latestPlan) { Write-Out ('对应计划：{0}' -f $latestPlan.FullName) }
    Write-Out ''
    Write-Out ('---- 日志尾部（最后 {0} 行）----' -f $TailLines)
    $lines = @(Get-Content -LiteralPath $latest.FullName -Encoding UTF8 -ErrorAction SilentlyContinue)
    $tail = $lines | Select-Object -Last $TailLines
    foreach ($l in $tail) { Write-Out $l }
    Write-Out ''

    $phases = @($lines | Where-Object { $_ -match 'PHASE=(\w+)' } | ForEach-Object { [regex]::Match($_, 'PHASE=(\w+)').Groups[1].Value })
    $resultLine = @($lines | Where-Object { $_ -match 'RESULT=' } | Select-Object -Last 1)
    $expectedPid = $null
    $okLine = @($lines | Where-Object { $_ -match 'RESULT=OK 新主进程 pid=(\d+)' } | Select-Object -Last 1)
    if ($okLine) { $expectedPid = [int][regex]::Match($okLine[0], 'pid=(\d+)').Groups[1].Value }

    Write-Out '---- 判定 ----'
    if ($phases.Count -gt 0) { Write-Out ('日志阶段序列      : {0}' -f ($phases -join ' → ')) }
    if ($resultLine.Count -gt 0) { Write-Out ('工作者结论        : {0}' -f $resultLine[0].Trim()) } else { Write-Out '工作者结论        : （日志中没有 RESULT 行，工作者可能在完成前被终止）' }
    Write-Out ('当前应用运行      : {0}（main={1}，host={2}）' -f $instance.Running, $instance.MainPid, $instance.HostPid)
    Write-Out ('当前 Web 地址     : {0}' -f $instance.Url)
    if ($expectedPid -and $instance.MainPid -and $expectedPid -eq $instance.MainPid) {
        Write-Out ('PID 一致性        : PASS（日志记录的新主进程 pid={0} 仍在运行）' -f $expectedPid)
    } elseif ($expectedPid) {
        Write-Out ('PID 一致性        : WARN（日志记录 pid={0}，当前主进程 pid={1}）' -f $expectedPid, $instance.MainPid)
    }

    $verdict = 'UNKNOWN'
    if ($resultLine.Count -gt 0 -and $resultLine[0] -match 'RESULT=OK') {
        if ($instance.Running -and ($instance.Port -or -not $instance.Port)) { $verdict = 'PASS' }
        if ($expectedPid -and $instance.MainPid -and $expectedPid -ne $instance.MainPid) { $verdict = 'PASS（应用已再次重启）' }
    } elseif ($resultLine.Count -gt 0) {
        $verdict = 'FAIL'
    } else {
        $verdict = 'INCOMPLETE'
    }
    Write-Out ('综合判定          : {0}' -f $verdict)
    if ($verdict -eq 'INCOMPLETE') {
        Write-Out '  说明：日志没有 RESULT 行，通常意味着工作者在结束应用之前就被终止（例如用 -LaunchMethod Process）。'
        Write-Out '  处置：按 SKILL.md 的“失败恢复”手动拉起应用，并用任务计划方式重试。'
    }
}

# ---------------------------------------------------------------- 入口

switch ($Mode) {
    'Status' { Invoke-Status }
    'DryRun' { Invoke-DryRun }
    'SelfTest' { Invoke-SelfTest }
    'Restart' { Invoke-Restart -Relaunch $true }
    'Stop' { Invoke-Restart -Relaunch $false }
    'Worker' { Invoke-Worker -PlanPath $PlanFile }
    'Verify' { Invoke-Verify }
}
