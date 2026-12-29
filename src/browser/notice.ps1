param([ValidateSet('Verification', 'Offer')][string]$Kind)
$ErrorActionPreference = 'Stop'
if ($Kind -eq 'Verification') {
  Add-Type -AssemblyName System.Windows.Forms
  $icon = [Windows.Forms.NotifyIcon]::new()
  try {
    $icon.Icon = [Drawing.SystemIcons]::Information
    $icon.Text = "chatgpt-cli: 専用 Edge で本人確認 $env:CHATGPT_CLI_DEADLINE まで"
    $icon.Visible = $true
    $icon.ShowBalloonTip(15000, 'chatgpt-cli', "$env:CHATGPT_CLI_DEADLINE までに専用 Edge を開いて Cloudflare の本人確認をしてください. 確認後に処理を再開します.", 'Info')
    [void][Console]::ReadLine()
  } finally { $icon.Dispose() }
  return
}

Add-Type -AssemblyName PresentationFramework
$window = [Windows.Markup.XamlReader]::Parse(@'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        Title="ChatGPT の特典" Width="390" SizeToContent="Height" ResizeMode="NoResize"
        ShowActivated="False" Topmost="True" ShowInTaskbar="False" WindowStyle="ToolWindow">
  <StackPanel Margin="16">
    <TextBlock Name="Profile" TextWrapping="Wrap" FontWeight="Bold" FontSize="14" />
    <TextBlock Name="Offer" TextWrapping="Wrap" Margin="0,10" FontSize="16" />
    <TextBlock Name="Hint" TextWrapping="Wrap" Text="60 秒後に自動送信を再開します." />
    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,14,0,0">
      <Button Name="Review" Padding="12,5" Content="専用 Edge で確認" />
      <Button Name="Resume" Padding="12,5" Margin="8,0,0,0" Content="続行" />
    </StackPanel>
  </StackPanel>
</Window>
'@)
$window.FindName('Profile').Text = $env:CHATGPT_CLI_PROFILE
$window.FindName('Offer').Text = $env:CHATGPT_CLI_OFFER
$window.Add_Loaded({
  $area = [Windows.SystemParameters]::WorkArea
  $window.Left = $area.Right - $window.ActualWidth - 16
  $window.Top = $area.Bottom - $window.ActualHeight - 16
})
$review = $window.FindName('Review')
$review.Add_Click({
  $review.IsEnabled = $false
  $window.FindName('Hint').Text = '確認後に特典画面を閉じ, 続行を押してください.'
  [Console]::WriteLine('review')
})
$window.FindName('Resume').Add_Click({ $window.Close() })
$window.Add_Closed({ $window.Dispatcher.InvokeShutdown() })
$inputClosed = [IO.StreamReader]::new([Console]::OpenStandardInput()).ReadLineAsync()
$timer = [Windows.Threading.DispatcherTimer]::new()
$timer.Interval = [TimeSpan]::FromSeconds(1)
$timer.Add_Tick({
  if ($inputClosed.IsCompleted -or ($review.IsEnabled -and $elapsed.Elapsed.TotalSeconds -ge 60)) {
    $window.Close()
  }
})
$elapsed = [Diagnostics.Stopwatch]::StartNew()
$timer.Start()
$window.Show()
[Windows.Threading.Dispatcher]::Run()
