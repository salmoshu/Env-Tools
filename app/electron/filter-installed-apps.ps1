using namespace System.Windows.Automation

$ErrorActionPreference = 'Stop'
$query = $env:ENV_TOOLS_INSTALLED_APP
if ([string]::IsNullOrWhiteSpace($query)) { exit 1 }

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$desktop = [AutomationElement]::RootElement
$frames = [PropertyCondition]::new([AutomationElement]::ClassNameProperty, 'ApplicationFrameWindow')
# This is the Installed apps list filter, distinct from the global Settings search.
$filter = [PropertyCondition]::new([AutomationElement]::AutomationIdProperty,
    'SystemSettings_StorageSense_AppSizesListFilter_DisplayStringValue')

function Find-InstalledAppsFilter {
    $settings = Get-Process -Name SystemSettings -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq "$env:SystemRoot\ImmersiveControlPanel\SystemSettings.exe" } |
        Select-Object -First 1
    if (!$settings) { return }

    # Settings may be hosted in ApplicationFrameHost or own its top-level window.
    $owner = [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, $settings.Id)
    $window = $desktop.FindFirst([TreeScope]::Children, $owner)
    if (!$window) {
        foreach ($frame in $desktop.FindAll([TreeScope]::Children, $frames)) {
            $window = $frame.FindFirst([TreeScope]::Children, $owner)
            if ($window) { break }
        }
    }
    if (!$window) { return }
    $box = $window.FindFirst([TreeScope]::Descendants, $filter)
    if ($box -and $box.Current.ProcessId -eq $settings.Id -and
        $box.Current.ControlType -eq [ControlType]::Edit -and
        $box.Current.IsEnabled -and !$box.Current.IsOffscreen) {
        return $box
    }
}

# The protocol launch returns before Settings has finished navigating.
$timer = [Diagnostics.Stopwatch]::StartNew()
do {
    try {
        $box = Find-InstalledAppsFilter
        if ($box) {
            $value = $box.GetCurrentPattern([ValuePattern]::Pattern)
            $previous = $value.Current.Value
            if ($previous -ceq $query) { exit 0 }
            if ($value.Current.IsReadOnly) { exit 1 }
            # Settings retains the last filter and its focus when reopened.
            # Replace an old search, but leave an active edit alone.
            if ($box.Current.HasKeyboardFocus) {
                Start-Sleep -Milliseconds 220
                if ($value.Current.Value -cne $previous) { exit 1 }
            }
            $value.SetValue($query)
            Start-Sleep -Milliseconds 120
            if ($value.Current.Value -ceq $query) { exit 0 }
            exit 1
        }
    } catch [ElementNotAvailableException] {
        # A previous Settings page can disappear while we are looking it up.
    }
    Start-Sleep -Milliseconds 180
} while ($timer.ElapsedMilliseconds -lt 6000)
exit 1
