<#
.SYNOPSIS
  Registers or removes an optional elevated Windows logon Scheduled Task for Memento Desktop
  so Remote Desktop input injection can interact with UAC prompts and elevated windows.

.DESCRIPTION
  Standard Memento Desktop installs run in unprivileged user space for one-click convenience,
  which means Windows UIPI blocks mouse/keyboard injection on UAC prompts and admin windows.
  Running this script once from an elevated PowerShell prompt registers a logon task
  ("MementoDesktopElevated") running with HighestAvailable privileges.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install-remote-desktop-service.ps1 -Action Install
  powershell -ExecutionPolicy Bypass -File .\install-remote-desktop-service.ps1 -Action Uninstall
#>
[CmdletBinding()]
param(
  [ValidateSet("Install", "Uninstall", "Status")]
  [string]$Action = "Install",

  [string]$ExePath = ""
)

$ErrorActionPreference = "Stop"
$TaskName = "MementoDesktopElevated"

function Test-IsAdmin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Resolve-MementoExe([string]$ExplicitPath) {
  if ($ExplicitPath -and (Test-Path -LiteralPath $ExplicitPath)) {
    return (Resolve-Path -LiteralPath $ExplicitPath).Path
  }
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Memento\Memento.exe"),
    (Join-Path $env:ProgramFiles "Memento\Memento.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) {
      return $c
    }
  }
  throw "未找到 Memento.exe，请通过 -ExePath 指定实际安装路径。"
}

if ($Action -eq "Status") {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $task) {
    Write-Host "[Memento] 未注册管理员提权启动任务（当前为标准用户态运行）。"
  } else {
    Write-Host "[Memento] 已注册任务: $TaskName | 状态: $($task.State) | 权限级别: $($task.Principal.RunLevel)"
  }
  exit 0
}

if (-not (Test-IsAdmin)) {
  throw "请以「管理员身份运行 PowerShell」后重新执行本脚本。"
}

if ($Action -eq "Uninstall") {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -ne $existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[Memento] 已卸载管理员提权任务 $TaskName。"
  } else {
    Write-Host "[Memento] 未发现任务 $TaskName，无需卸载。"
  }
  exit 0
}

$resolvedExe = Resolve-MementoExe -ExplicitPath $ExePath
$currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$actionObj = New-ScheduledTaskAction -Execute $resolvedExe -Argument "--hidden"
$triggerObj = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$principalObj = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Highest
$settingsObj = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $actionObj `
  -Trigger $triggerObj `
  -Principal $principalObj `
  -Settings $settingsObj `
  -Force | Out-Null

Write-Host "[Memento] 已成功注册高权限登录任务 $TaskName -> $resolvedExe"
Write-Host "[Memento] 请退出当前用户态 Memento 后，运行 Start-ScheduledTask -TaskName $TaskName 立即切换生效。"
