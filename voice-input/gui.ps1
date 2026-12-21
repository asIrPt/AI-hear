param(
  [string]$Node = "node"
)

# ai-hear voice input settings window (Windows PowerShell 5 / WinForms).
# This file is saved as UTF-8 with BOM so Windows PowerShell 5 parses the Chinese labels.

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class VoiceGuiNative {
  [DllImport("user32.dll")]
  public static extern short GetAsyncKeyState(int vKey);
}
"@

[System.Windows.Forms.Application]::EnableVisualStyles()

if (-not $Node -or $Node -eq "node") {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd) { $Node = $nodeCmd.Source } else { $Node = "node" }
}

$script:CliScript = Join-Path $PSScriptRoot "voice-input.mjs"
$script:MicValues = @("")
$script:RecordingHotkey = $false
$script:StoppedForCapture = $false
$script:WasRunningBeforeCapture = $false
$script:HotkeyBeforeCapture = ""
$script:Timer = $null
$script:RecTimer = $null
$script:HostRunning = $false
$script:ToggleLockUntil = [DateTime]::MinValue
$script:StateFile = Join-Path (Split-Path -Parent $PSScriptRoot) ".ai-hear\voice-host-state.txt"
$script:GuiHwndFile = Join-Path (Split-Path -Parent $PSScriptRoot) ".ai-hear\voice-gui.hwnd"
$script:ModifierKeyNames = @(
  "ControlKey", "LControlKey", "RControlKey",
  "Menu", "LMenu", "RMenu",
  "ShiftKey", "LShiftKey", "RShiftKey",
  "LWin", "RWin", "None"
)

$colorText = [System.Drawing.Color]::FromArgb(32, 36, 42)
$colorMuted = [System.Drawing.Color]::FromArgb(110, 118, 128)
$colorGreen = [System.Drawing.Color]::FromArgb(24, 128, 72)
$colorOrange = [System.Drawing.Color]::FromArgb(190, 110, 20)
$colorRed = [System.Drawing.Color]::FromArgb(190, 48, 48)
$colorWhite = [System.Drawing.Color]::White

function Invoke-VoiceCli {
  param([string[]]$CliArgs)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $output = ""
  $code = 1
  try {
    $output = (& $Node $script:CliScript @CliArgs 2>&1 | Out-String)
    $code = $LASTEXITCODE
  } catch {
    $output = $_.Exception.Message
    $code = 1
  } finally {
    $ErrorActionPreference = $previous
  }
  $parsed = $null
  if ($output -and $output.Trim()) {
    try { $parsed = $output | ConvertFrom-Json } catch { $parsed = $null }
  }
  if ($null -eq $parsed) {
    $message = if ($output -and $output.Trim()) { $output.Trim() } else { "命令执行失败（退出码 $code）" }
    return [pscustomobject]@{ ok = $false; error = $message }
  }
  return $parsed
}

function New-Group {
  param([string]$Title, [int]$X, [int]$Y, [int]$W, [int]$H)
  $group = New-Object System.Windows.Forms.GroupBox
  $group.Text = $Title
  $group.Location = [System.Drawing.Point]::new($X, $Y)
  $group.Size = [System.Drawing.Size]::new($W, $H)
  $group.BackColor = $colorWhite
  $group.ForeColor = $colorText
  return $group
}

function New-Label {
  param([string]$Text, [int]$X, [int]$Y, [int]$W, [int]$H, [int]$Size = 9, [bool]$Bold = $false)
  $label = New-Object System.Windows.Forms.Label
  $label.Text = $Text
  $label.Location = [System.Drawing.Point]::new($X, $Y)
  $label.Size = [System.Drawing.Size]::new($W, $H)
  $style = if ($Bold) { [System.Drawing.FontStyle]::Bold } else { [System.Drawing.FontStyle]::Regular }
  $label.Font = [System.Drawing.Font]::new("Microsoft YaHei UI", $Size, $style)
  $label.ForeColor = $colorText
  $label.BackColor = $colorWhite
  return $label
}

function New-Check {
  param([string]$Text, [int]$X, [int]$Y, [int]$W, [int]$H = 24)
  $check = New-Object System.Windows.Forms.CheckBox
  $check.Text = $Text
  $check.Location = [System.Drawing.Point]::new($X, $Y)
  $check.Size = [System.Drawing.Size]::new($W, $H)
  $check.BackColor = $colorWhite
  $check.ForeColor = $colorText
  return $check
}

# ---------------------------------------------------------------- form & controls

$script:form = New-Object System.Windows.Forms.Form
$script:form.Text = "ai-hear 语音输入"
$script:form.ClientSize = [System.Drawing.Size]::new(544, 696)
$script:form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$script:form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedSingle
$script:form.MaximizeBox = $false
$script:form.BackColor = $colorWhite
$script:form.Font = [System.Drawing.Font]::new("Microsoft YaHei UI", 9)
$script:form.KeyPreview = $true

$script:lblHost = New-Label "● 语音输入未运行" 20 14 504 26 11 $true
$script:lblHost.ForeColor = $colorMuted
$script:form.Controls.Add($script:lblHost)

$script:lblAsr = New-Label "ASR 服务：检测中…" 20 44 504 20
$script:lblAsr.ForeColor = $colorMuted
$script:form.Controls.Add($script:lblAsr)

$script:lblSaveDir = New-Label "录音目录：…" 20 66 504 20 8
$script:lblSaveDir.ForeColor = $colorMuted
$script:lblSaveDir.AutoEllipsis = $true
$script:form.Controls.Add($script:lblSaveDir)

$gbHotkey = New-Group "热键" 16 96 512 108
$script:form.Controls.Add($gbHotkey)

$script:txtHotkey = New-Object System.Windows.Forms.TextBox
$script:txtHotkey.Location = [System.Drawing.Point]::new(16, 28)
$script:txtHotkey.Size = [System.Drawing.Size]::new(220, 32)
$script:txtHotkey.ReadOnly = $true
$script:txtHotkey.TabStop = $false
$script:txtHotkey.TextAlign = [System.Windows.Forms.HorizontalAlignment]::Center
$script:txtHotkey.Font = [System.Drawing.Font]::new("Consolas", 13, [System.Drawing.FontStyle]::Bold)
$script:txtHotkey.BackColor = [System.Drawing.Color]::FromArgb(246, 248, 250)
$script:txtHotkey.ForeColor = $colorText
$gbHotkey.Controls.Add($script:txtHotkey)

$script:btnRecordHotkey = New-Object System.Windows.Forms.Button
$script:btnRecordHotkey.Location = [System.Drawing.Point]::new(248, 27)
$script:btnRecordHotkey.Size = [System.Drawing.Size]::new(120, 34)
$script:btnRecordHotkey.Text = "录制热键"
$gbHotkey.Controls.Add($script:btnRecordHotkey)

$script:btnResetHotkey = New-Object System.Windows.Forms.Button
$script:btnResetHotkey.Location = [System.Drawing.Point]::new(376, 27)
$script:btnResetHotkey.Size = [System.Drawing.Size]::new(120, 34)
$script:btnResetHotkey.Text = "恢复默认"
$gbHotkey.Controls.Add($script:btnResetHotkey)

$lblHotkeyHint = New-Label "点击「录制热键」后按下组合键（需含 Ctrl / Alt / Shift / Win），按 Esc 取消" 16 72 480 22 8
$lblHotkeyHint.ForeColor = $colorMuted
$gbHotkey.Controls.Add($lblHotkeyHint)

$gbQuick = New-Group "快捷录音" 16 212 512 88
$script:form.Controls.Add($gbQuick)

$script:btnToggleRecord = New-Object System.Windows.Forms.Button
$script:btnToggleRecord.Location = [System.Drawing.Point]::new(18, 28)
$script:btnToggleRecord.Size = [System.Drawing.Size]::new(220, 38)
$script:btnToggleRecord.Text = "开始录音（同热键）"
$script:btnToggleRecord.Font = [System.Drawing.Font]::new("Microsoft YaHei UI", 10, [System.Drawing.FontStyle]::Bold)
$gbQuick.Controls.Add($script:btnToggleRecord)

$lblQuickHint = New-Label "点一下开始，再点一下结束；结果粘贴到切换前的窗口" 252 26 246 40 8
$lblQuickHint.ForeColor = $colorMuted
$gbQuick.Controls.Add($lblQuickHint)

$gbContent = New-Group "插入内容" 16 308 512 150
$script:form.Controls.Add($gbContent)

$script:chkTranscript = New-Check "语音转写（ASR 识别出的文字）" 18 30 476
$gbContent.Controls.Add($script:chkTranscript)

$script:chkProsody = New-Check "语气分析（语速、停顿、音高起伏、音量变化、重音词）" 18 60 476
$gbContent.Controls.Add($script:chkProsody)

$script:chkSaved = New-Check "录音文件保存路径（[录音已保存：…]）" 18 90 476
$gbContent.Controls.Add($script:chkSaved)

$lblContentHint = New-Label "按上面顺序用空行分隔；至少勾选一项" 18 120 476 20 8
$lblContentHint.ForeColor = $colorMuted
$gbContent.Controls.Add($lblContentHint)

$gbRecord = New-Group "录音设置" 16 466 512 140
$script:form.Controls.Add($gbRecord)

$lblMic = New-Label "麦克风：" 18 32 76 22
$gbRecord.Controls.Add($lblMic)

$script:cmbMic = New-Object System.Windows.Forms.ComboBox
$script:cmbMic.Location = [System.Drawing.Point]::new(96, 28)
$script:cmbMic.Size = [System.Drawing.Size]::new(400, 26)
$script:cmbMic.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
$gbRecord.Controls.Add($script:cmbMic)

$lblMax = New-Label "最长录音：" 18 70 92 22
$gbRecord.Controls.Add($lblMax)

$script:numMax = New-Object System.Windows.Forms.NumericUpDown
$script:numMax.Location = [System.Drawing.Point]::new(112, 66)
$script:numMax.Size = [System.Drawing.Size]::new(84, 26)
$script:numMax.Minimum = 10
$script:numMax.Maximum = 1800
$script:numMax.Value = 300
$gbRecord.Controls.Add($script:numMax)

$lblSec = New-Label "秒" 204 70 40 22
$gbRecord.Controls.Add($lblSec)

$script:chkAutoPaste = New-Check "录完后自动粘贴到当前窗口（取消勾选则只复制到剪贴板）" 18 102 476
$gbRecord.Controls.Add($script:chkAutoPaste)

$script:lblMessage = New-Label "就绪" 20 614 504 22 9
$script:lblMessage.ForeColor = $colorMuted
$script:form.Controls.Add($script:lblMessage)

$script:btnSave = New-Object System.Windows.Forms.Button
$script:btnSave.Location = [System.Drawing.Point]::new(16, 644)
$script:btnSave.Size = [System.Drawing.Size]::new(110, 34)
$script:btnSave.Text = "保存设置"
$script:form.Controls.Add($script:btnSave)

$script:btnStart = New-Object System.Windows.Forms.Button
$script:btnStart.Location = [System.Drawing.Point]::new(134, 644)
$script:btnStart.Size = [System.Drawing.Size]::new(90, 34)
$script:btnStart.Text = "启动"
$script:form.Controls.Add($script:btnStart)

$script:btnStop = New-Object System.Windows.Forms.Button
$script:btnStop.Location = [System.Drawing.Point]::new(232, 644)
$script:btnStop.Size = [System.Drawing.Size]::new(90, 34)
$script:btnStop.Text = "停止"
$script:form.Controls.Add($script:btnStop)

$script:btnOpenDir = New-Object System.Windows.Forms.Button
$script:btnOpenDir.Location = [System.Drawing.Point]::new(330, 644)
$script:btnOpenDir.Size = [System.Drawing.Size]::new(104, 34)
$script:btnOpenDir.Text = "打开录音目录"
$script:form.Controls.Add($script:btnOpenDir)

$script:btnClose = New-Object System.Windows.Forms.Button
$script:btnClose.Location = [System.Drawing.Point]::new(442, 644)
$script:btnClose.Size = [System.Drawing.Size]::new(82, 34)
$script:btnClose.Text = "关闭"
$script:form.Controls.Add($script:btnClose)

# ---------------------------------------------------------------- behavior

function Set-Message {
  param([string]$Text, [string]$Kind = "info")
  $script:lblMessage.Text = $Text
  switch ($Kind) {
    "ok" { $script:lblMessage.ForeColor = $colorGreen }
    "warn" { $script:lblMessage.ForeColor = $colorOrange }
    "error" { $script:lblMessage.ForeColor = $colorRed }
    default { $script:lblMessage.ForeColor = $colorMuted }
  }
}

function Get-Status {
  param([switch]$Fast)
  if ($Fast) { return Invoke-VoiceCli -CliArgs @("status", "--fast") }
  return Invoke-VoiceCli -CliArgs @("status")
}

function Get-HostState {
  try {
    return (Get-Content -LiteralPath $script:StateFile -Raw -ErrorAction Stop).Trim()
  } catch {
    return ""
  }
}

function Update-RecordButton {
  $state = Get-HostState
  $enabled = -not $script:RecordingHotkey
  if (-not $script:HostRunning) {
    $script:btnToggleRecord.Text = "开始录音（同热键）"
    $script:btnToggleRecord.Enabled = $enabled
    return
  }
  if ($state -eq "RECORDING") {
    $script:btnToggleRecord.Text = "停止录音（同热键）"
    $script:btnToggleRecord.Enabled = $enabled
  } elseif ($state -eq "PROCESSING") {
    $script:btnToggleRecord.Text = "正在处理…"
    $script:btnToggleRecord.Enabled = $false
  } else {
    $script:btnToggleRecord.Text = "开始录音（同热键）"
    $script:btnToggleRecord.Enabled = $enabled
  }
}

function Update-Status {
  param([switch]$Fast)
  $s = Get-Status -Fast:$Fast
  if (-not $s.ok) {
    $script:lblHost.Text = "● 状态读取失败"
    $script:lblHost.ForeColor = $colorRed
    $script:HostRunning = $false
    Update-RecordButton
    return $null
  }
  $script:HostRunning = [bool]$s.running
  if ($s.running) {
    $script:lblHost.Text = "● 语音输入运行中（热键 $($s.hotkey)）"
    $script:lblHost.ForeColor = $colorGreen
  } else {
    $script:lblHost.Text = "● 语音输入未运行"
    $script:lblHost.ForeColor = $colorMuted
  }
  if ($null -ne $s.asr) {
    if ($s.asr.ok) {
      $script:lblAsr.Text = "ASR 服务：在线（$($s.asr.backend)）"
      $script:lblAsr.ForeColor = $colorGreen
    } else {
      $script:lblAsr.Text = "ASR 服务：未启动（语音转写与字数统计不可用，语气分析仍可用）"
      $script:lblAsr.ForeColor = $colorOrange
    }
  }
  $script:lblSaveDir.Text = "录音目录：$($s.saveDir)（已有 $($s.recordings) 个录音）"
  $script:btnStart.Enabled = -not [bool]$s.running
  $script:btnStop.Enabled = [bool]$s.running
  Update-RecordButton
  return $s
}

function Load-Devices {
  $res = Invoke-VoiceCli -CliArgs @("devices")
  $script:MicValues = @("")
  $script:cmbMic.Items.Clear()
  [void]$script:cmbMic.Items.Add("自动选择（第一个输入设备）")
  if ($res.ok) {
    foreach ($device in @($res.devices)) {
      if ($null -eq $device) { continue }
      $name = [string]$device.name
      if (-not $name) { continue }
      $script:MicValues += $name
      [void]$script:cmbMic.Items.Add($name)
    }
  }
  if ($script:cmbMic.Items.Count -gt 0) { $script:cmbMic.SelectedIndex = 0 }
}

function Load-ConfigToUi {
  $res = Invoke-VoiceCli -CliArgs @("config")
  if (-not $res.ok) {
    Set-Message ("读取配置失败：" + $res.error) "error"
    return
  }
  $c = $res.config
  $script:txtHotkey.Text = [string]$c.hotkey
  $script:chkTranscript.Checked = [bool]$c.includeTranscript
  $script:chkProsody.Checked = [bool]$c.includeProsody
  $script:chkSaved.Checked = [bool]$c.includeSaved
  $script:chkAutoPaste.Checked = [bool]$c.autoPaste
  $value = [int]$c.maxSeconds
  if ($value -lt [int]$script:numMax.Minimum) { $value = [int]$script:numMax.Minimum }
  if ($value -gt [int]$script:numMax.Maximum) { $value = [int]$script:numMax.Maximum }
  $script:numMax.Value = $value
  $mic = [string]$c.mic
  $index = 0
  for ($i = 0; $i -lt $script:MicValues.Count; $i++) {
    if ($script:MicValues[$i] -eq $mic) { $index = $i; break }
  }
  if ($mic -ne "" -and $index -eq 0) {
    $script:MicValues += $mic
    [void]$script:cmbMic.Items.Add($mic + "（当前不可用）")
    $index = $script:MicValues.Count - 1
  }
  if ($script:MicValues.Count -gt 0) { $script:cmbMic.SelectedIndex = $index }
}

function Start-HotkeyCapture {
  if ($script:RecordingHotkey) { return }
  if (-not $script:StoppedForCapture) {
    $st = Get-Status -Fast
    $script:WasRunningBeforeCapture = [bool]($st.ok -and $st.running)
    if ($script:WasRunningBeforeCapture) {
      $stopRes = Invoke-VoiceCli -CliArgs @("stop")
      if (-not $stopRes.ok) {
        Set-Message ("暂停语音输入失败：" + $stopRes.error) "error"
        return
      }
      $script:StoppedForCapture = $true
      Update-Status -Fast | Out-Null
    }
  }
  $script:HotkeyBeforeCapture = $script:txtHotkey.Text
  $script:RecordingHotkey = $true
  $script:btnRecordHotkey.Text = "取消录制"
  $script:txtHotkey.Text = "按下组合键…"
  if ($script:StoppedForCapture) {
    Set-Message "已暂时停止语音输入，请按下新的组合键（Esc 取消）" "info"
  } else {
    Set-Message "请按下新的组合键（需含 Ctrl / Alt / Shift / Win），Esc 取消" "info"
  }
  [void]$script:txtHotkey.Focus()
}

function Stop-HotkeyCapture {
  param([switch]$RestoreHost)
  $script:RecordingHotkey = $false
  $script:btnRecordHotkey.Text = "录制热键"
  if ($script:txtHotkey.Text -like "*…*" -or $script:txtHotkey.Text -like "需含*") {
    $script:txtHotkey.Text = $script:HotkeyBeforeCapture
  }
  if ($RestoreHost -and $script:StoppedForCapture) {
    $res = Invoke-VoiceCli -CliArgs @("start")
    if ($res.ok) {
      $script:StoppedForCapture = $false
      $script:WasRunningBeforeCapture = $false
      Set-Message "已取消录制，语音输入已恢复运行" "info"
    } else {
      Set-Message ("恢复语音输入失败：" + $res.error) "error"
    }
    Update-Status -Fast | Out-Null
  }
}

function Save-Settings {
  if (-not ($script:chkTranscript.Checked -or $script:chkProsody.Checked -or $script:chkSaved.Checked)) {
    [void][System.Windows.Forms.MessageBox]::Show("请至少勾选一项插入内容。", "ai-hear 语音输入", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
    return
  }
  if ($script:RecordingHotkey) {
    Set-Message "正在录制热键，请先按下组合键或按 Esc 取消" "warn"
    return
  }
  $hotkey = $script:txtHotkey.Text.Trim()
  if ($hotkey -eq "" -or $hotkey -notmatch "\+") {
    [void][System.Windows.Forms.MessageBox]::Show("热键无效，请点击「录制热键」重新设置。", "ai-hear 语音输入", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning)
    return
  }
  $mic = ""
  if ($script:cmbMic.SelectedIndex -ge 0 -and $script:cmbMic.SelectedIndex -lt $script:MicValues.Count) {
    $mic = [string]$script:MicValues[$script:cmbMic.SelectedIndex]
  }
  $autoPaste = if ($script:chkAutoPaste.Checked) { "true" } else { "false" }
  $includeTranscript = if ($script:chkTranscript.Checked) { "true" } else { "false" }
  $includeProsody = if ($script:chkProsody.Checked) { "true" } else { "false" }
  $includeSaved = if ($script:chkSaved.Checked) { "true" } else { "false" }

  $cliArgs = @("apply")
  if ($script:StoppedForCapture -and $script:WasRunningBeforeCapture) { $cliArgs += "--start" }
  $cliArgs += @("--set", "hotkey=$hotkey")
  $cliArgs += @("--set", "mic=$mic")
  $cliArgs += @("--set", "maxSeconds=$([int]$script:numMax.Value)")
  $cliArgs += @("--set", "autoPaste=$autoPaste")
  $cliArgs += @("--set", "includeTranscript=$includeTranscript")
  $cliArgs += @("--set", "includeProsody=$includeProsody")
  $cliArgs += @("--set", "includeSaved=$includeSaved")

  $res = Invoke-VoiceCli -CliArgs $cliArgs
  if (-not $res.ok) {
    Set-Message ("保存失败：" + $res.error) "error"
    [void][System.Windows.Forms.MessageBox]::Show([string]$res.error, "ai-hear 语音输入", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
    Update-Status -Fast | Out-Null
    return
  }
  $script:StoppedForCapture = $false
  $script:WasRunningBeforeCapture = $false
  $script:RecordingHotkey = $false
  $script:btnRecordHotkey.Text = "录制热键"
  Update-Status | Out-Null
  if ($res.restarted) {
    Set-Message ("设置已保存，语音输入已按热键 " + $res.config.hotkey + " 重新启动") "ok"
  } else {
    Set-Message "设置已保存（语音输入当前未运行，点击「启动」生效）" "ok"
  }
}

# ---------------------------------------------------------------- events

$script:btnRecordHotkey.Add_Click({
  if ($script:RecordingHotkey) { Stop-HotkeyCapture -RestoreHost } else { Start-HotkeyCapture }
})

$script:btnResetHotkey.Add_Click({
  if ($script:RecordingHotkey) { Stop-HotkeyCapture -RestoreHost }
  $script:txtHotkey.Text = "Ctrl+Alt+Space"
  Set-Message "已填回默认热键 Ctrl+Alt+Space，点击「保存设置」应用" "info"
})

$script:form.Add_PreviewKeyDown({
  param($sender, $e)
  if ($script:RecordingHotkey) { $e.IsInputKey = $true }
})

$script:form.Add_KeyDown({
  param($sender, $e)
  if (-not $script:RecordingHotkey) { return }
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
    $e.SuppressKeyPress = $true
    $e.Handled = $true
    Stop-HotkeyCapture -RestoreHost
    return
  }
  $name = $e.KeyCode.ToString()
  if ($script:ModifierKeyNames -contains $name) { return }
  $mods = @()
  $mk = [System.Windows.Forms.Control]::ModifierKeys
  if (($mk -band [System.Windows.Forms.Keys]::Control) -ne 0) { $mods += "Ctrl" }
  if (($mk -band [System.Windows.Forms.Keys]::Alt) -ne 0) { $mods += "Alt" }
  if (($mk -band [System.Windows.Forms.Keys]::Shift) -ne 0) { $mods += "Shift" }
  $winDown = (([VoiceGuiNative]::GetAsyncKeyState(0x5B) -band 0x8000) -ne 0) -or (([VoiceGuiNative]::GetAsyncKeyState(0x5C) -band 0x8000) -ne 0)
  if ($winDown) { $mods += "Win" }
  if ($mods.Count -eq 0) {
    $script:txtHotkey.Text = "需含 Ctrl/Alt/Shift/Win"
    $e.SuppressKeyPress = $true
    return
  }
  if ($name -eq "None" -or $name -eq "") { return }
  $combo = (($mods + $name) -join "+")
  $script:RecordingHotkey = $false
  $script:btnRecordHotkey.Text = "录制热键"
  $script:txtHotkey.Text = $combo
  $e.SuppressKeyPress = $true
  $e.Handled = $true
  Set-Message ("已录制热键 " + $combo + "，点击「保存设置」应用") "info"
})

$script:btnSave.Add_Click({ Save-Settings })

$script:btnToggleRecord.Add_Click({
  if ($script:RecordingHotkey) {
    Set-Message "正在录制热键，请先按下组合键或按 Esc 取消" "warn"
    return
  }
  $now = Get-Date
  if ($now -lt $script:ToggleLockUntil) { return }
  $script:ToggleLockUntil = $now.AddMilliseconds(700)
  $st = Get-Status -Fast
  $wasRunning = [bool]($st.ok -and $st.running)
  if (-not $wasRunning) {
    $startRes = Invoke-VoiceCli -CliArgs @("start")
    if (-not $startRes.ok) {
      Set-Message ("启动语音输入失败：" + $startRes.error) "error"
      [void][System.Windows.Forms.MessageBox]::Show([string]$startRes.error, "ai-hear 语音输入", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
      return
    }
  }
  $res = Invoke-VoiceCli -CliArgs @("toggle")
  if (-not $res.ok) {
    Set-Message ("无法开始/结束录音：" + $res.error) "error"
    return
  }
  if ($wasRunning -and $st.state -eq "RECORDING") {
    Set-Message "正在结束录音并分析…" "info"
  } elseif ($wasRunning) {
    Set-Message "已发送开始录音指令，听到提示音后再开口" "info"
  } else {
    Set-Message "已启动语音输入并发送开始录音指令，听到提示音后再开口" "info"
  }
  Update-Status -Fast | Out-Null
  Update-RecordButton
})

$script:btnStart.Add_Click({
  if ($script:StoppedForCapture) { Save-Settings; return }
  $res = Invoke-VoiceCli -CliArgs @("start")
  if (-not $res.ok) {
    Set-Message ("启动失败：" + $res.error) "error"
    [void][System.Windows.Forms.MessageBox]::Show([string]$res.error, "ai-hear 语音输入", [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)
  } elseif ($res.alreadyRunning) {
    Set-Message "语音输入已经在运行" "info"
  } else {
    Set-Message ("已启动，按 " + $res.hotkey + " 开始/结束录音") "ok"
  }
  Update-Status | Out-Null
})

$script:btnStop.Add_Click({
  if ($script:RecordingHotkey) { Stop-HotkeyCapture -RestoreHost; return }
  $res = Invoke-VoiceCli -CliArgs @("stop")
  if (-not $res.ok) {
    Set-Message ("停止失败：" + $res.error) "error"
  } elseif ($res.stopped) {
    Set-Message "语音输入已停止" "info"
  } else {
    Set-Message "语音输入当前未运行" "info"
  }
  Update-Status | Out-Null
})

$script:btnOpenDir.Add_Click({
  $s = Get-Status -Fast
  if (-not $s.ok -or -not $s.saveDir) {
    Set-Message "无法获取录音目录" "error"
    return
  }
  $dir = [string]$s.saveDir
  if (-not (Test-Path -LiteralPath $dir)) {
    [void](New-Item -ItemType Directory -Force -Path $dir)
  }
  Start-Process -FilePath "explorer.exe" -ArgumentList @($dir)
})

$script:btnClose.Add_Click({ $script:form.Close() })

$script:Timer = New-Object System.Windows.Forms.Timer
$script:Timer.Interval = 5000
$script:Timer.Add_Tick({
  if (-not $script:RecordingHotkey) { Update-Status -Fast | Out-Null }
})

$script:RecTimer = New-Object System.Windows.Forms.Timer
$script:RecTimer.Interval = 400
$script:RecTimer.Add_Tick({
  if (-not $script:RecordingHotkey) { Update-RecordButton }
})

$script:form.Add_Shown({
  $script:form.Cursor = [System.Windows.Forms.Cursors]::WaitCursor
  try {
    Load-Devices
    Load-ConfigToUi
    Update-Status | Out-Null
    $script:Timer.Start()
    $script:RecTimer.Start()
    try {
      $stateDir = Split-Path -Parent $script:StateFile
      if (-not (Test-Path -LiteralPath $stateDir)) { [void](New-Item -ItemType Directory -Force -Path $stateDir) }
      Set-Content -LiteralPath $script:GuiHwndFile -Value ([string]$script:form.Handle.ToInt64()) -Encoding ascii
    } catch {}
    Set-Message "就绪：按热键或点「开始录音」按钮开始，再按一次结束" "info"
  } finally {
    $script:form.Cursor = [System.Windows.Forms.Cursors]::Default
  }
})

$script:form.Add_FormClosing({
  if ($script:Timer) {
    try { $script:Timer.Stop(); $script:Timer.Dispose() } catch {}
  }
  if ($script:RecTimer) {
    try { $script:RecTimer.Stop(); $script:RecTimer.Dispose() } catch {}
  }
  try {
    if (Test-Path -LiteralPath $script:GuiHwndFile) { Remove-Item -Force -LiteralPath $script:GuiHwndFile -ErrorAction SilentlyContinue }
  } catch {}
  if ($script:StoppedForCapture) {
    $script:StoppedForCapture = $false
    [void](Invoke-VoiceCli -CliArgs @("start"))
  }
})

try {
  [void]$script:form.Handle
  $stateDir = Split-Path -Parent $script:StateFile
  if (-not (Test-Path -LiteralPath $stateDir)) { [void](New-Item -ItemType Directory -Force -Path $stateDir) }
  Set-Content -LiteralPath $script:GuiHwndFile -Value ([string]$script:form.Handle.ToInt64()) -Encoding ascii
} catch {}

[void]$script:form.ShowDialog()
