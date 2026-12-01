# 把百度网盘备份注册成 Windows 计划任务（DSH 关着也能跑）。
# 用当前用户身份运行，不需要管理员。
#
#   .\scripts\install-task.ps1                      # 每天 03:30
#   .\scripts\install-task.ps1 -DailyAt "02:00"     # 指定钟点
#   .\scripts\install-task.ps1 -Hourly 6            # 每 6 小时
#   .\scripts\install-task.ps1 -Uninstall           # 删除任务
#
# 注意：本文件必须存为 UTF-8 带 BOM（本机 pwsh 是 Windows PowerShell 5.1）。

[CmdletBinding()]
param(
  [string]$DailyAt = '03:30',
  [int]$Hourly = 0,
  [string]$TaskName = 'DSH 百度网盘备份',
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$cliPath = Join-Path $PSScriptRoot 'backup-cli.mjs'
$nodeCandidates = @(
  'H:\node\node.exe',
  (Join-Path $env:ProgramFiles 'nodejs\node.exe')
) | Where-Object { $_ -and (Test-Path $_) }
$nodePath = $nodeCandidates | Select-Object -First 1

if (-not $nodePath) {
  throw '找不到 node.exe。请把 node 路径加到 $nodeCandidates 里，或装上 Node.js。'
}
if (-not (Test-Path $cliPath)) {
  throw "找不到备份脚本：$cliPath"
}

if ($Uninstall) {
  $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "已删除计划任务：$TaskName" -ForegroundColor Green
  } else {
    Write-Host "计划任务不存在：$TaskName" -ForegroundColor Yellow
  }
  return
}

$action = New-ScheduledTaskAction -Execute $nodePath -Argument "`"$cliPath`"" -WorkingDirectory (Split-Path $cliPath)

if ($Hourly -gt 0) {
  # 每 N 小时一次。用 TimeTrigger + Repetition，起点取下一个整点。
  $startAt = (Get-Date).Date.AddHours((Get-Date).Hour + 1)
  $trigger = New-ScheduledTaskTrigger -Once -At $startAt -RepetitionInterval (New-TimeSpan -Hours $Hourly)
  $trigger.Repetition.StopAtDurationEnd = $false
  $desc = "每 $Hourly 小时"
} else {
  $trigger = New-ScheduledTaskTrigger -Daily -At $DailyAt
  $desc = "每天 $DailyAt"
}

# 只在「有网络」时跑；错过的触发点不要堆积（备份自身有闸门判断，堆积会重复排队）
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 12) `
  -RestartCount 2 `
  -RestartInterval (New-TimeSpan -Minutes 10)

$settings.DisallowStartIfOnBatteries = $false

if ($DryRun) {
  Write-Host '【预演，未注册】' -ForegroundColor Cyan
  Write-Host "  任务名：$TaskName"
  Write-Host "  执行：$nodePath `"$cliPath`""
  Write-Host "  触发：$desc"
  return
}

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "已移除旧任务，准备重新注册" -ForegroundColor Yellow
}

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings | Out-Null
$task = Get-ScheduledTask -TaskName $TaskName
$info = Get-ScheduledTaskInfo -TaskName $TaskName

Write-Host "已注册计划任务：$TaskName" -ForegroundColor Green
Write-Host "  状态：$($task.State)"
Write-Host "  触发：$desc"
Write-Host "  下次运行：$($info.NextRunTime)"
Write-Host ''
Write-Host '提示：这个 CLI 读的是插件同一份 schedule.json，' -ForegroundColor DarkGray
Write-Host '      所以可以在 DSH 里用 baidu_backup_schedule 调整范围与档位。' -ForegroundColor DarkGray
Write-Host "      也可手动试跑：& `"$nodePath`" `"$cliPath`" --dry-run" -ForegroundColor DarkGray