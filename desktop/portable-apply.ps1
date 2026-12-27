param(
    [string]$ZipPath = $env:REMMIN_UPDATE_ZIP,
    [string]$AppDir = $env:REMMIN_UPDATE_APPDIR,
    [string]$ExeName = $env:REMMIN_UPDATE_EXE,
    [string]$LogPath = $env:REMMIN_UPDATE_LOG,
    [string]$ReadyPath = $env:REMMIN_UPDATE_READY,
    [int]$ParentProcessId = $env:REMMIN_UPDATE_PARENT_PID,
    [string]$VbsPath = $env:REMMIN_UPDATE_VBS
)

$ErrorActionPreference = 'Stop'

function Write-UpdateLog([string]$Message) {
    $line = '{0} portable-update-helper: {1}' -f [DateTime]::Now.ToString('o'), $Message
    try { Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 } catch { }
}

function Test-AppProcessRunning {
    $prefix = [IO.Path]::GetFullPath($AppDir).TrimEnd('\') + '\'
    $running = Get-CimInstance Win32_Process | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
    }
    return @($running).Count -gt 0
}

function Start-RemminDetached([string]$Exe, [string]$Dir) {
    # Start Remmin through cmd's start with NO console at all (CreateNoWindow): the fresh
    # Remmin is not a child of this helper's console, so closing a leftover window or
    # killing the helper can never take the new Remmin down with it. Verified with paths
    # containing spaces; the GUI app keeps running after this script exits.
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'cmd.exe'
    $psi.Arguments = '/c start "" /D "{0}" "{1}"' -f $Dir, $Exe
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WorkingDirectory = $Dir
    [System.Diagnostics.Process]::Start($psi) | Out-Null
}

Write-UpdateLog "helper started (PID $PID)"
$form = $null
$new = $null
$old = $null
$swapCompleted = $false

try {
    if (-not $ZipPath -or -not $AppDir -or -not $ExeName -or -not $LogPath -or -not $ReadyPath -or -not $ParentProcessId) {
        throw 'The update helper did not receive all required paths.'
    }

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Remmin update'
    $form.Size = New-Object System.Drawing.Size(540, 210)
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.ControlBox = $false
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
    $form.TopMost = $true
    $form.BackColor = [System.Drawing.Color]::FromArgb(23, 23, 26)
    $form.ForeColor = [System.Drawing.Color]::FromArgb(230, 226, 255)

    $statusLabel = New-Object System.Windows.Forms.Label
    $statusLabel.Location = New-Object System.Drawing.Point(22, 20)
    $statusLabel.Size = New-Object System.Drawing.Size(480, 42)
    $statusLabel.Font = New-Object System.Drawing.Font('Segoe UI', 11)
    $statusLabel.Text = 'Preparing the update...'

    $progress = New-Object System.Windows.Forms.ProgressBar
    $progress.Location = New-Object System.Drawing.Point(22, 72)
    $progress.Size = New-Object System.Drawing.Size(480, 24)
    $progress.Minimum = 0
    $progress.Maximum = 100
    $progress.Value = 0

    $detailLabel = New-Object System.Windows.Forms.Label
    $detailLabel.Location = New-Object System.Drawing.Point(22, 110)
    $detailLabel.Size = New-Object System.Drawing.Size(480, 45)
    $detailLabel.Font = New-Object System.Drawing.Font('Segoe UI', 9)
    $detailLabel.ForeColor = [System.Drawing.Color]::FromArgb(154, 148, 192)
    $detailLabel.Text = 'Your notes and settings stay safe in AppData.'

    $form.Controls.Add($statusLabel)
    $form.Controls.Add($progress)
    $form.Controls.Add($detailLabel)

    function Show-Status([string]$Text, [int]$Percent, [string]$Detail = '') {
        $statusLabel.Text = $Text
        if ($Percent -ge 0 -and $Percent -le 100) { $progress.Value = $Percent }
        if ($Detail) { $detailLabel.Text = $Detail }
        [System.Windows.Forms.Application]::DoEvents()
    }

    # Do not keep the folder being replaced as this process's working directory.
    Set-Location -LiteralPath (Split-Path -Parent $AppDir)
    $form.Show()
    Show-Status 'Waiting for Remmin to close...' 0
    Set-Content -LiteralPath $ReadyPath -Value ([string]$PID) -Encoding ASCII
    Write-UpdateLog 'progress window is ready'

    $waitStart = [DateTime]::Now
    while (Get-Process -Id $ParentProcessId -ErrorAction SilentlyContinue) {
        if (([DateTime]::Now - $waitStart).TotalSeconds -gt 90) {
            throw 'Remmin did not close within 90 seconds. The update was cancelled.'
        }
        Show-Status 'Waiting for Remmin to close...' 0
        Start-Sleep -Milliseconds 200
    }

    $settleStart = [DateTime]::Now
    while (([DateTime]::Now - $settleStart).TotalSeconds -lt 2) {
        Show-Status 'Waiting for Remmin to finish closing...' 2
        Start-Sleep -Milliseconds 100
    }

    $processWaitStart = [DateTime]::Now
    while (Test-AppProcessRunning) {
        if (([DateTime]::Now - $processWaitStart).TotalSeconds -gt 15) {
            throw 'Another Remmin process is still running. Close all Remmin windows and try again.'
        }
        Show-Status 'Waiting for Remmin processes to close...' 3
        Start-Sleep -Milliseconds 200
    }

    $parent = Split-Path -Parent $AppDir
    $new = Join-Path $parent ('Remmin-new-' + [guid]::NewGuid().ToString('N'))
    $old = Join-Path $parent ('Remmin-old-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $new | Out-Null
    Write-UpdateLog "extracting $ZipPath"

    $archive = $null
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($ZipPath)
        $entries = @($archive.Entries)
        $totalBytes = [long](($entries | Measure-Object -Property Length -Sum).Sum)
        if ($totalBytes -le 0) { $totalBytes = 1 }
        $copiedBytes = [long]0
        $newPrefix = [IO.Path]::GetFullPath($new).TrimEnd('\') + '\'

        foreach ($entry in $entries) {
            $relative = $entry.FullName.Replace('/', '\')
            $destination = [IO.Path]::GetFullPath((Join-Path $new $relative))
            if (-not $destination.StartsWith($newPrefix, [StringComparison]::OrdinalIgnoreCase)) {
                throw "The update contains an unsafe path: $($entry.FullName)"
            }
            if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) {
                New-Item -ItemType Directory -Path $destination -Force | Out-Null
                continue
            }
            $percent = 5 + [int](85 * $copiedBytes / $totalBytes)
            Show-Status "Extracting update... $percent%" $percent $entry.Name
            New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destination, $true)
            $copiedBytes += $entry.Length
            $percent = 5 + [int](85 * $copiedBytes / $totalBytes)
            Show-Status "Extracting update... $percent%" $percent $entry.Name
        }
    } finally {
        if ($archive) { $archive.Dispose() }
    }

    Show-Status 'Installing the update...' 92 'Replacing the portable app folder.'
    Write-UpdateLog 'replacing the app folder'
    Move-Item -LiteralPath $AppDir -Destination $old
    try {
        Move-Item -LiteralPath $new -Destination $AppDir
        $swapCompleted = $true
    } catch {
        Move-Item -LiteralPath $old -Destination $AppDir -ErrorAction SilentlyContinue
        throw
    }

    Show-Status 'Update installed. Restarting Remmin...' 98
    $exePath = Join-Path $AppDir $ExeName
    Start-RemminDetached -Exe $exePath -Dir $AppDir
    Write-UpdateLog 'update installed; relaunched Remmin (detached from the helper)'
    Show-Status 'Update complete. Remmin is restarting.' 100 'Remmin will appear shortly.'
    Start-Sleep -Milliseconds 1500
    [System.Windows.Forms.Application]::DoEvents()
    $form.Close()

    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ZipPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $ReadyPath -Force -ErrorAction SilentlyContinue
    if ($VbsPath) { Remove-Item -LiteralPath $VbsPath -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
    exit 0
} catch {
    $message = $_.Exception.Message
    Write-UpdateLog "update failed: $message"
    $restarted = $false

    if (-not $swapCompleted) {
        if ($old -and (Test-Path $old) -and -not (Test-Path $AppDir)) {
            Move-Item -LiteralPath $old -Destination $AppDir -ErrorAction SilentlyContinue
            Write-UpdateLog 'restored the previous app folder'
        }
        if ($new -and (Test-Path $new)) {
            Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue
        }
        $exePath = Join-Path $AppDir $ExeName
        if ((Test-Path $exePath) -and -not (Test-AppProcessRunning)) {
            try {
                Start-RemminDetached -Exe $exePath -Dir $AppDir
                $restarted = $true
                Write-UpdateLog 'restarted the previous Remmin version (detached)'
            } catch {
                Write-UpdateLog "could not restart Remmin: $($_.Exception.Message)"
            }
        }
    }

    if ($ReadyPath) { Remove-Item -LiteralPath $ReadyPath -Force -ErrorAction SilentlyContinue }
    if ($VbsPath) { Remove-Item -LiteralPath $VbsPath -Force -ErrorAction SilentlyContinue }
    if ($form) {
        $statusLabel.Text = if ($swapCompleted) { 'Update installed, but Remmin could not be restarted.' } elseif ($restarted) { 'Update failed. Remmin was restored and restarted.' } else { 'The update could not be completed.' }
        $detailLabel.Text = $message
        $progress.Value = 0
        [System.Windows.Forms.MessageBox]::Show($form,
            "$message`n`nLog: $LogPath",
            'Remmin update failed',
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Error) | Out-Null
        $form.Close()
    }
    exit 1
}
