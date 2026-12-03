# tests/fixture-window.ps1 - deterministic UI Automation target for the test suite.
#
# A real WinForms window exposes every pattern the suite needs (Value, Invoke,
# Toggle, ExpandCollapse, SelectionItem, Text) without touching the user's apps
# or documents. Each control's `Name` becomes its UI Automation AutomationId -
# the stable locator the tests use - while its visible Text stays the UIA Name,
# so a state change is observable through the accessibility tree.
#
# Prints the window handle on stdout, then runs until killed.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.Text = 'CU Test Fixture'
$form.Width = 540
$form.Height = 460
$form.StartPosition = 'CenterScreen'

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'lblLog'
$lbl.Text = 'idle'
$lbl.Location = New-Object System.Drawing.Point(20, 20)
$lbl.Width = 480
$form.Controls.Add($lbl)

$txt = New-Object System.Windows.Forms.TextBox
$txt.Name = 'txtInput'
$txt.Location = New-Object System.Drawing.Point(20, 50)
$txt.Width = 480
$form.Controls.Add($txt)

$chk = New-Object System.Windows.Forms.CheckBox
$chk.Name = 'chkToggle'
$chk.Text = 'Toggle me'
$chk.Location = New-Object System.Drawing.Point(20, 85)
$form.Controls.Add($chk)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'btnPing'
$btn.Text = 'Ping'
$btn.Location = New-Object System.Drawing.Point(20, 115)
$btn.Add_Click({
    $lbl.Text = 'pong'
    $btn.Text = 'Pong'
})
$form.Controls.Add($btn)

$cmb = New-Object System.Windows.Forms.ComboBox
$cmb.Name = 'cmbChoice'
$cmb.Location = New-Object System.Drawing.Point(20, 150)
$cmb.Width = 220
[void]$cmb.Items.AddRange(@('alpha', 'beta', 'gamma'))
$form.Controls.Add($cmb)

$doc = New-Object System.Windows.Forms.RichTextBox
$doc.Name = 'txtDoc'
$doc.Location = New-Object System.Drawing.Point(20, 185)
$doc.Size = New-Object System.Drawing.Size(480, 200)
$doc.Text = 'The quick brown fox jumps over the lazy dog.'
$form.Controls.Add($doc)

$form.Add_Shown({
    $form.Activate()
    [Console]::Out.WriteLine($form.Handle.ToInt64())
    [Console]::Out.Flush()
})

[void]$form.ShowDialog()
