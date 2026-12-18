param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('enable', 'disable', 'snapshot')]
  [string]$Action,
  [string]$Proxy = '127.0.0.1:7898',
  [string]$PrevJson = ''
)

$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$bypass = '<local>;localhost;127.*;10.*;172.16.*;172.17.*;172.18.*;172.19.*;172.2*;172.30.*;172.31.*;192.168.*;*.local'

Add-Type -Namespace HatsuneWin -Name WinInet -MemberDefinition @'
[DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
'@

function Refresh-Proxy {
  [HatsuneWin.WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null
  [HatsuneWin.WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null
}

function Get-Snapshot {
  $item = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue
  $result = [ordered]@{
    ProxyEnable  = if ($null -ne $item.ProxyEnable) { [int]$item.ProxyEnable } else { 0 }
    ProxyServer  = if ($null -ne $item.ProxyServer) { [string]$item.ProxyServer } else { '' }
    ProxyOverride = if ($null -ne $item.ProxyOverride) { [string]$item.ProxyOverride } else { '' }
  }
  return ($result | ConvertTo-Json -Compress)
}

function Set-StringOrRemove([string]$name, [string]$value) {
  if ([string]::IsNullOrEmpty($value)) {
    Remove-ItemProperty -Path $key -Name $name -ErrorAction SilentlyContinue
  } else {
    Set-ItemProperty -Path $key -Name $name -Value $value -Type String
  }
}

if (-not (Test-Path $key)) {
  New-Item -Path $key -Force | Out-Null
}

switch ($Action) {
  'snapshot' {
    Get-Snapshot
  }
  'enable' {
    Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value 1 -Type DWord
    Set-ItemProperty -Path $key -Name 'ProxyServer' -Value $Proxy -Type String
    Set-ItemProperty -Path $key -Name 'ProxyOverride' -Value $bypass -Type String
    Refresh-Proxy
    'ok'
  }
  'disable' {
    if ($PrevJson) {
      $prev = $PrevJson | ConvertFrom-Json
      Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value ([int]$prev.ProxyEnable) -Type DWord
      Set-StringOrRemove 'ProxyServer' ([string]$prev.ProxyServer)
      Set-StringOrRemove 'ProxyOverride' ([string]$prev.ProxyOverride)
    } else {
      Set-ItemProperty -Path $key -Name 'ProxyEnable' -Value 0 -Type DWord
      Set-StringOrRemove 'ProxyServer' ''
      Set-StringOrRemove 'ProxyOverride' ''
    }
    Refresh-Proxy
    'ok'
  }
}
