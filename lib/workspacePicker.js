import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$owner = New-Object System.Windows.Forms.Form
try {
  $dialog.Description = $env:DSH_BACKUP_PICKER_TITLE
  $dialog.ShowNewFolderButton = $false
  $initial = $env:DSH_BACKUP_PICKER_INITIAL
  if ($initial -and [System.IO.Directory]::Exists($initial)) { $dialog.SelectedPath = $initial }
  $owner.ShowInTaskbar = $false
  $owner.TopMost = $true
  $owner.Opacity = 0
  $owner.Show()
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write($dialog.SelectedPath)
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`
const encodedScript = Buffer.from(script, 'utf16le').toString('base64')

export const supportsWorkspacePicker = process.platform === 'win32'

export async function pickWorkspaceFolder({ initialPath, language }) {
  if (!supportsWorkspacePicker) {
    throw Object.assign(new Error('当前宿主不支持 Windows 文件夹选择窗口，请手动填写目录。'), { status: 501 })
  }
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  try {
    const { stdout } = await run(executable, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedScript], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024,
      env: {
        ...process.env,
        DSH_BACKUP_PICKER_INITIAL: initialPath || '',
        DSH_BACKUP_PICKER_TITLE: language === 'en' ? 'Choose the workspace folder to back up' : '选择要备份的工作区文件夹',
      },
    })
    return stdout.trim() || null
  } catch (err) {
    const message = err.killed ? '文件夹选择已超时，请重新打开。' : '无法打开 Windows 文件夹选择窗口，请手动填写目录。'
    throw Object.assign(new Error(message), { status: 502 })
  }
}
