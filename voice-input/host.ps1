param(
  [string]$Hotkey = "Ctrl+Alt+Space",
  [string]$Mic = "",
  [string]$Node = "node",
  [string]$Processor = "",
  [int]$MaxSeconds = 300,
  [switch]$NoPaste
)

# ai-hear standalone voice input host (Windows).
# Global hotkey toggles microphone recording via ffmpeg dshow; on stop it runs
# `node voice-input.mjs process <wav>` (ASR transcript + prosody + save recording,
# content chosen in the settings window) and pastes the returned text into the
# foreground window. Tray menu opens the settings window (gui.ps1).
# Keep this file ASCII-only: Windows PowerShell 5 reads BOM-less files as ANSI.

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public class VoiceNative {
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")]
  public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")]
  public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")]
  public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")]
  public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  public static string WindowTitle(IntPtr hWnd) {
    try {
      var sb = new StringBuilder(256);
      GetWindowText(hWnd, sb, 256);
      return sb.ToString();
    } catch { return ""; }
  }
  public static bool ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return false;
    if (GetForegroundWindow() == hWnd) return true;
    IntPtr fg = GetForegroundWindow();
    uint fgPid;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curThread = GetCurrentThreadId();
    bool attached = false;
    try {
      if (fgThread != 0 && fgThread != curThread) {
        attached = AttachThreadInput(curThread, fgThread, true);
      }
      ShowWindow(hWnd, 9);
      BringWindowToTop(hWnd);
      return SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(curThread, fgThread, false);
    }
  }
}

public class VoiceHotkeyWindow : NativeWindow {
  private const int WM_HOTKEY = 0x0312;
  private const int HotkeyId = 0x4156;
  public event EventHandler Hotkey;
  public bool Register(uint modifiers, uint vk) {
    CreateHandle(new CreateParams());
    return VoiceNative.RegisterHotKey(this.Handle, HotkeyId, modifiers, vk);
  }
  public void Unregister() {
    try { VoiceNative.UnregisterHotKey(this.Handle, HotkeyId); } catch {}
    try { DestroyHandle(); } catch {}
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_HOTKEY && (int)m.WParam == HotkeyId) {
      EventHandler handler = Hotkey;
      if (handler != null) handler(this, EventArgs.Empty);
      return;
    }
    base.WndProc(ref m);
  }
}
"@

function Parse-Hotkey([string]$text) {
  $parts = @($text.Split("+") | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" })
  if ($parts.Count -lt 2) { throw "Hotkey must be like Ctrl+Alt+Space: $text" }
  $mods = 0
  $keyName = $parts[$parts.Count - 1]
  for ($i = 0; $i -lt $parts.Count - 1; $i++) {
    switch ($parts[$i].ToLower()) {
      "ctrl" { $mods = $mods -bor 0x0002 }
      "control" { $mods = $mods -bor 0x0002 }
      "alt" { $mods = $mods -bor 0x0001 }
      "shift" { $mods = $mods -bor 0x0004 }
      "win" { $mods = $mods -bor 0x0008 }
      default { throw "Unknown modifier: $($parts[$i])" }
    }
  }
  try {
    $key = [Enum]::Parse([System.Windows.Forms.Keys], $keyName, $true)
  } catch {
    throw "Unknown key name: $keyName"
  }
  $vk = [int]$key -band 0xFFFF
  if ($vk -le 0) { throw "Invalid key: $keyName" }
  return @{ Mods = [uint32]$mods; Vk = [uint32]$vk }
}

function Resolve-Mic {
  if ($Mic -and $Mic.Trim() -ne "") { return $Mic.Trim() }
  if ($env:AI_HEAR_MIC -and $env:AI_HEAR_MIC.Trim() -ne "") { return $env:AI_HEAR_MIC.Trim() }
  $previousEap = $ErrorActionPreference
  try {
    # ffmpeg writes the device list to stderr and exits 1; with EAP=Stop that
    # would throw NativeCommandError before we can parse the lines.
    $ErrorActionPreference = "Continue"
    $lines = & $script:Ffmpeg -hide_banner -list_devices true -f dshow -i dummy 2>&1 | ForEach-Object { $_.ToString() }
    foreach ($line in $lines) {
      if ($line -match '"([^"]+)"\s*\(audio\)') { return $Matches[1] }
    }
  } catch {} finally {
    $ErrorActionPreference = $previousEap
  }
  throw "No audio input device found. Pass --mic or set AI_HEAR_MIC."
}

function Write-Log([string]$message) {
  try {
    $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message
    [Console]::Error.WriteLine($line)
  } catch {}
}

function Show-Tip([string]$message, [string]$title = "ai-hear") {
  try {
    if ($message.Length -gt 240) { $message = $message.Substring(0, 240) }
    $script:Notify.BalloonTipTitle = $title
    $script:Notify.BalloonTipText = $message
    $script:Notify.ShowBalloonTip(1500)
  } catch {}
}

function Set-HostState([string]$value) {
  $script:State = $value
  try {
    if ($script:StateFile) { [System.IO.File]::WriteAllText($script:StateFile, $value) }
  } catch {}
}

function Get-GuiHwnd {
  try {
    if (-not (Test-Path -LiteralPath $script:GuiHwndFile)) { return [IntPtr]::Zero }
    $raw = (Get-Content -LiteralPath $script:GuiHwndFile -Raw -ErrorAction Stop).Trim()
    if ($raw -match '^\d+$') { return [IntPtr][long]$raw }
  } catch {}
  return [IntPtr]::Zero
}

function Set-Idle {
  Set-HostState "IDLE"
  try { $script:Notify.Text = "ai-hear voice: idle ($Hotkey)" } catch {}
}

function Play-Cue([string]$kind) {
  try {
    if ($kind -eq "start") { [System.Media.SystemSounds]::Asterisk.Play() }
    elseif ($kind -eq "stop") { [System.Media.SystemSounds]::Exclamation.Play() }
  } catch {}
}

function Start-Recording {
  if ($script:State -ne "IDLE") { return }
  $wav = Join-Path $env:TEMP ("ai-hear-voice-" + [guid]::NewGuid().ToString("N") + ".wav")
  $micName = $script:MicName.Replace('"', '')
  $argLine = '-y -hide_banner -loglevel error -f dshow -i audio="' + $micName + '" -ac 1 -ar 16000 -c:a pcm_s16le "' + $wav + '"'
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $script:Ffmpeg
  $psi.Arguments = $argLine
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardError = $true
  try {
    $p = [System.Diagnostics.Process]::Start($psi)
  } catch {
    Write-Log ("failed to start ffmpeg: " + $_.Exception.Message)
    Show-Tip ("Failed to start ffmpeg: " + $_.Exception.Message)
    return
  }
  # ffmpeg dshow needs about 0.4s to open the device and the first frames are
  # digital silence. Do not beep before capture is actually running, otherwise
  # the user starts speaking into the lost window and short clips lose their
  # first word (Whisper then hallucinates on the remaining noise).
  Start-Sleep -Milliseconds 800
  if ($p.HasExited) {
    $err = ""
    try { $err = $p.StandardError.ReadToEnd() } catch {}
    try { $p.Dispose() } catch {}
    if ($err.Length -gt 200) { $err = $err.Substring(0, 200) }
    Play-Cue "stop"
    Write-Log ("recording failed: " + $err)
    Show-Tip ("Recording failed: " + $err)
    try { Remove-Item -Force -LiteralPath $wav -ErrorAction SilentlyContinue } catch {}
    return
  }
  $script:RecordProc = $p
  $script:TempWav = $wav
  Set-HostState "RECORDING"
  Play-Cue "start"
  Write-Log "recording started (mic=$($script:MicName))"
  try { $script:Notify.Text = "ai-hear voice: recording ($Hotkey)" } catch {}
  Show-Tip ("Recording... press $Hotkey again to stop")
  $script:AutoTimer = New-Object System.Windows.Forms.Timer
  $script:AutoTimer.Interval = [Math]::Max(10, $script:MaxSecondsValue) * 1000
  $script:AutoTimer.Add_Tick({
    try { $script:AutoTimer.Stop() } catch {}
    Stop-Recording
  })
  $script:AutoTimer.Start()
}

function Stop-Recording {
  if ($script:State -ne "RECORDING" -or $null -eq $script:RecordProc) { return }
  Set-HostState "PROCESSING"
  Play-Cue "stop"
  if ($script:AutoTimer) {
    try { $script:AutoTimer.Stop(); $script:AutoTimer.Dispose() } catch {}
    $script:AutoTimer = $null
  }
  try { $script:Notify.Text = "ai-hear voice: processing..." } catch {}
  Show-Tip "Processing voice..."
  # Remember the window focused when the stop hotkey was pressed (usually Trae input).
  # When recording is toggled from the settings window, the foreground window is the
  # settings window itself; paste into the last external window instead.
  try {
    $fg = [VoiceNative]::GetForegroundWindow()
    $gui = Get-GuiHwnd
    $last = $script:LastExternalWindow
    if ($gui.ToInt64() -ne 0 -and $fg.ToInt64() -eq $gui.ToInt64()) {
      if ($last.ToInt64() -ne 0 -and $last.ToInt64() -ne $gui.ToInt64()) {
        $fg = $last
        Write-Log "stop from settings window: using last external window"
      }
    } elseif ($fg.ToInt64() -eq 0 -and $last.ToInt64() -ne 0 -and ($gui.ToInt64() -eq 0 -or $last.ToInt64() -ne $gui.ToInt64())) {
      $fg = $last
    }
    $script:TargetWindow = $fg
    Write-Log ("target window: hwnd=" + $script:TargetWindow + " title=" + [VoiceNative]::WindowTitle($script:TargetWindow))
  } catch {
    $script:TargetWindow = [IntPtr]::Zero
  }

  $p = $script:RecordProc
  try {
    if (-not $p.HasExited) {
      try {
        $p.StandardInput.WriteLine("q")
        $p.StandardInput.Flush()
        $p.StandardInput.Close()
      } catch {}
      if (-not $p.WaitForExit(3000)) {
        try { $p.Kill() } catch {}
        [void]$p.WaitForExit(1000)
      }
    }
  } catch {}
  $wav = $script:TempWav
  $script:RecordProc = $null
  $script:TempWav = $null
  try { $p.Dispose() } catch {}

  $hasAudio = $false
  $bytes = 0
  if ($wav -and (Test-Path -LiteralPath $wav)) {
    try {
      $bytes = (Get-Item -LiteralPath $wav).Length
      # 8000 bytes ~= 0.25 sec at 16 kHz mono 16-bit; shorter taps are almost
      # always accidental and Whisper hallucinates on them.
      if ($bytes -gt 8000) {
        $hasAudio = $true
        Write-Log ("recorded " + [Math]::Round($bytes / 32000, 1) + " sec")
      }
    } catch {}
  }
  if (-not $hasAudio) {
    if ($bytes -gt 44) {
      Write-Log ("recording stopped: too short (" + [Math]::Round($bytes / 32000, 2) + " sec)")
      Show-Tip "Recording too short, please try again"
    } else {
      Write-Log "recording stopped: no audio captured"
      Show-Tip "No audio recorded"
    }
    if ($wav) { try { Remove-Item -Force -LiteralPath $wav -ErrorAction SilentlyContinue } catch {} }
    Set-Idle
    return
  }
  Write-Log "recording stopped, processing audio"

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Node
  $psi.Arguments = '"' + $Processor + '" process "' + $wav + '"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $out = ""
  $err = ""
  $code = -1
  try {
    $np = [System.Diagnostics.Process]::Start($psi)
    $errTask = $np.StandardError.ReadToEndAsync()
    $out = $np.StandardOutput.ReadToEnd()
    $np.WaitForExit()
    $err = $errTask.Result
    $code = $np.ExitCode
    $np.Dispose()
  } catch {
    $err = $_.Exception.Message
  }
  if ($wav) { try { Remove-Item -Force -LiteralPath $wav -ErrorAction SilentlyContinue } catch {} }

  if ($code -ne 0 -or [string]::IsNullOrWhiteSpace($out)) {
    $msg = $err.Trim()
    if ($msg.Length -gt 200) { $msg = $msg.Substring(0, 200) }
    Write-Log "analysis failed (code=$code): $msg"
    Show-Tip ("Voice analysis failed: " + $msg)
    Set-Idle
    return
  }

  $text = $out.TrimEnd()
  try {
    Set-Clipboard -Value $text
    Write-Log ("clipboard set, chars=" + $text.Length)
    if (-not $script:NoPaste) {
      try {
        if ($script:TargetWindow -and $script:TargetWindow -ne [IntPtr]::Zero) {
          $restored = [VoiceNative]::ForceForeground($script:TargetWindow)
          Start-Sleep -Milliseconds 280
          $fgNow = [VoiceNative]::GetForegroundWindow()
          Write-Log ("foreground restore=" + $restored + " fg=" + $fgNow + " title=" + [VoiceNative]::WindowTitle($fgNow))
        }
      } catch {
        Write-Log ("foreground restore failed: " + $_.Exception.Message)
      }
      [VoiceNative]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
      [VoiceNative]::keybd_event(0x56, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
      [VoiceNative]::keybd_event(0x56, 0, 2, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 40
      [VoiceNative]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)
      Write-Log "paste sent"
    }
  } catch {
    Write-Log ("clipboard/paste failed: " + $_.Exception.Message)
    Show-Tip ("Clipboard/paste failed: " + $_.Exception.Message)
  }
  # Ignore hotkey briefly after paste to avoid repeat triggers from focus changes
  $script:IgnoreHotkeyUntil = (Get-Date).AddSeconds(3)
  Set-Idle
  Show-Tip "Voice input inserted"
}

function Test-HotkeyDown {
  try {
    $ctrl = ([VoiceNative]::GetAsyncKeyState(0x11) -band 0x8000) -ne 0
    $alt = ([VoiceNative]::GetAsyncKeyState(0x12) -band 0x8000) -ne 0
    $space = ([VoiceNative]::GetAsyncKeyState(0x20) -band 0x8000) -ne 0
    return ($ctrl -or $alt -or $space)
  } catch {
    return $false
  }
}

function Handle-Hotkey {
  param([switch]$FromGui)
  $now = Get-Date
  if ($FromGui) {
    Write-Log "toggle requested from settings window (state=$($script:State))"
  } else {
    Write-Log "hotkey fired (state=$($script:State))"
  }
  if (-not $FromGui) {
    if ($script:WaitingRelease) {
      Write-Log "hotkey ignored (keys still down)"
      return
    }
    if ($now -lt $script:IgnoreHotkeyUntil) {
      Write-Log "hotkey ignored (cooldown after paste)"
      return
    }
  }
  if (($now - $script:LastHotkeyAt).TotalMilliseconds -lt 400) {
    Write-Log "toggle ignored (debounce)"
    return
  }
  $script:LastHotkeyAt = $now
  if (-not $FromGui) {
    # Require all keys released before accepting the next hotkey (avoid key-repeat toggles)
    $script:WaitingRelease = $true
    if ($script:ReleaseTimer) {
      try { $script:ReleaseTimer.Stop(); $script:ReleaseTimer.Dispose() } catch {}
    }
    $script:ReleaseTimer = New-Object System.Windows.Forms.Timer
    $script:ReleaseTimer.Interval = 60
    $script:ReleaseTimer.Add_Tick({
      if (-not (Test-HotkeyDown)) {
        $script:WaitingRelease = $false
        try { $script:ReleaseTimer.Stop() } catch {}
      }
    })
    $script:ReleaseTimer.Start()
  }
  switch ($script:State) {
    "IDLE" { Start-Recording }
    "RECORDING" { Stop-Recording }
    default { }
  }
}

function Exit-Host {
  try { if ($script:RecordProc -and -not $script:RecordProc.HasExited) { $script:RecordProc.Kill() } } catch {}
  try { if ($script:AutoTimer) { $script:AutoTimer.Stop(); $script:AutoTimer.Dispose() } } catch {}
  try { if ($script:FgTimer) { $script:FgTimer.Stop(); $script:FgTimer.Dispose() } } catch {}
  try { if ($script:ToggleTimer) { $script:ToggleTimer.Stop(); $script:ToggleTimer.Dispose() } } catch {}
  try { if ($script:TempWav -and (Test-Path -LiteralPath $script:TempWav)) { Remove-Item -Force -LiteralPath $script:TempWav -ErrorAction SilentlyContinue } } catch {}
  try { if ($script:StateFile) { [System.IO.File]::WriteAllText($script:StateFile, "IDLE") } } catch {}
  try { if ($script:Notify) { $script:Notify.Visible = $false; $script:Notify.Dispose() } } catch {}
  try { if ($script:HotkeyWindow) { $script:HotkeyWindow.Unregister() } } catch {}
  [System.Windows.Forms.Application]::ExitThread()
}

try {
  $script:Ffmpeg = if ($env:FFMPEG_PATH) { $env:FFMPEG_PATH } else { "ffmpeg" }
  $script:MaxSecondsValue = $MaxSeconds
  $script:NoPaste = [bool]$NoPaste
  $script:State = "IDLE"
  $script:RecordProc = $null
  $script:TempWav = $null
  $script:AutoTimer = $null
  $script:Notify = $null
  $script:HotkeyWindow = $null
  $script:TargetWindow = [IntPtr]::Zero
  $script:LastExternalWindow = [IntPtr]::Zero
  $script:IgnoreHotkeyUntil = [DateTime]::MinValue
  $script:LastHotkeyAt = [DateTime]::MinValue
  $script:WaitingRelease = $false
  $script:ReleaseTimer = $null
  $script:FgTimer = $null
  $script:ToggleTimer = $null
  $script:StateFile = $null
  $script:GuiHwndFile = $null
  $script:ToggleFile = $null
  if (-not [string]::IsNullOrWhiteSpace($Processor)) {
    $stateDir = Join-Path (Split-Path -Parent (Split-Path -Parent $Processor)) ".ai-hear"
    try { [System.IO.Directory]::CreateDirectory($stateDir) | Out-Null } catch {}
    $script:StateFile = Join-Path $stateDir "voice-host-state.txt"
    $script:GuiHwndFile = Join-Path $stateDir "voice-gui.hwnd"
    $script:ToggleFile = Join-Path $stateDir "voice-toggle.req"
  }

  $parsed = Parse-Hotkey $Hotkey
  $script:MicName = Resolve-Mic

  $script:HotkeyWindow = New-Object VoiceHotkeyWindow
  $script:HotkeyWindow.add_Hotkey({ Handle-Hotkey })
  if (-not $script:HotkeyWindow.Register($parsed.Mods, $parsed.Vk)) {
    throw "RegisterHotKey failed for $Hotkey (already in use?)"
  }

  $script:Notify = New-Object System.Windows.Forms.NotifyIcon
  $script:Notify.Icon = [System.Drawing.SystemIcons]::Application
  $script:Notify.Text = "ai-hear voice: idle ($Hotkey)"
  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $itemToggle = $menu.Items.Add("Start / Stop recording")
  $itemToggle.Add_Click({ Handle-Hotkey })
  $itemSettings = $menu.Items.Add("Settings...")
  $itemSettings.Add_Click({
    try {
      $gui = Join-Path (Split-Path -Parent $Processor) "gui.ps1"
      if (Test-Path -LiteralPath $gui) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = "powershell.exe"
        $psi.Arguments = '-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $gui + '" -Node "' + $Node + '"'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        [void][System.Diagnostics.Process]::Start($psi)
      }
    } catch {}
  })
  $itemExit = $menu.Items.Add("Exit")
  $itemExit.Add_Click({ Exit-Host })
  $script:Notify.ContextMenuStrip = $menu
  $script:Notify.Visible = $true

  Set-HostState "IDLE"
  $script:FgTimer = New-Object System.Windows.Forms.Timer
  $script:FgTimer.Interval = 250
  $script:FgTimer.Add_Tick({
    try {
      $fg = [VoiceNative]::GetForegroundWindow()
      if ($fg.ToInt64() -eq 0) { return }
      $gui = Get-GuiHwnd
      if ($gui.ToInt64() -ne 0) {
        if ($fg.ToInt64() -eq $gui.ToInt64()) { return }
        if ($script:LastExternalWindow.ToInt64() -eq $gui.ToInt64()) { $script:LastExternalWindow = [IntPtr]::Zero }
      }
      $script:LastExternalWindow = $fg
    } catch {}
  })
  $script:FgTimer.Start()

  if ($script:ToggleFile) {
    $script:ToggleTimer = New-Object System.Windows.Forms.Timer
    $script:ToggleTimer.Interval = 100
    $script:ToggleTimer.Add_Tick({
      try {
        if (Test-Path -LiteralPath $script:ToggleFile) {
          Remove-Item -Force -LiteralPath $script:ToggleFile -ErrorAction SilentlyContinue
          Handle-Hotkey -FromGui
        }
      } catch {}
    })
    $script:ToggleTimer.Start()
  }

  Write-Log ("host ready (hotkey=$Hotkey, mic=$($script:MicName), noPaste=$($script:NoPaste))")
  Show-Tip ("Voice input ready ($Hotkey)")
  [System.Windows.Forms.Application]::Run()
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  try {
    if ($script:Notify) { $script:Notify.Visible = $false; $script:Notify.Dispose() }
  } catch {}
  try {
    if ($script:HotkeyWindow) { $script:HotkeyWindow.Unregister() }
  } catch {}
  exit 1
}
