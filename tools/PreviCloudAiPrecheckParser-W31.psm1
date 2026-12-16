function ConvertFrom-PreviCloudBooleanRow {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory=$true)][AllowEmptyCollection()][object[]]$Output,
    [Parameter(Mandatory=$true)][ValidateRange(1,100)][int]$ExpectedCount
  )

  $lines = @($Output | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -ne '' })
  if ($lines.Count -ne 1) {
    throw "Expected one unaligned PostgreSQL boolean row; received $($lines.Count) non-empty lines."
  }

  $values = @($lines[0] -split '\|')
  if ($values.Count -ne $ExpectedCount -or @($values | Where-Object { $_ -notmatch '^[tf]$' }).Count -gt 0) {
    throw "Expected $ExpectedCount pipe-separated PostgreSQL booleans; received $($values.Count) fields."
  }
  return $values
}

Export-ModuleMember -Function ConvertFrom-PreviCloudBooleanRow
