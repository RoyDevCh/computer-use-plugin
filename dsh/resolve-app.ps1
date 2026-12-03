<#
.SYNOPSIS
  Prints the process name that owns a window, for the Computer Use approval prompt.

.PARAMETER Hwnd
  Window handle. 0 (the default) means the current foreground window.
#>
param([int]$Hwnd = 0)

Add-Type -Namespace CuApproval -Name Win -MemberDefinition @'
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
'@

try {
  $handle = if ($Hwnd -ne 0) { [IntPtr]$Hwnd } else { [CuApproval.Win]::GetForegroundWindow() }
  if ($handle -eq [IntPtr]::Zero) { "this app"; exit 0 }

  $processId = 0
  [void][CuApproval.Win]::GetWindowThreadProcessId($handle, [ref]$processId)
  if ($processId -eq 0) { "this app"; exit 0 }

  $name = (Get-Process -Id $processId -ErrorAction Stop).ProcessName
  if ([string]::IsNullOrWhiteSpace($name)) { "this app" } else { $name.ToLowerInvariant() }
} catch {
  "this app"
}
