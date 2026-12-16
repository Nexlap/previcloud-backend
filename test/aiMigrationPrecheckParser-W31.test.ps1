$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '..\tools\PreviCloudAiPrecheckParser-W31.psm1') -Force

$allPass='t|t|t|t|t|t|t|t|t'
$parsed=@(ConvertFrom-PreviCloudBooleanRow -Output @($allPass) -ExpectedCount 9)
if($parsed.Count -ne 9 -or @($parsed | Where-Object {$_ -ne 't'}).Count -ne 0){throw 'Nine true pipe-separated columns did not parse as PASS.'}

$mixed='t|f|t|t|f|t|t|t|t'
$parsed=@(ConvertFrom-PreviCloudBooleanRow -Output @($mixed) -ExpectedCount 9)
if($parsed.Count -ne 9 -or $parsed[1] -ne 'f' -or $parsed[4] -ne 'f'){throw 'Mixed pipe-separated booleans did not preserve failed controls.'}

$rejected=$false
try{[void](ConvertFrom-PreviCloudBooleanRow -Output @('t|t|t') -ExpectedCount 9)}catch{$rejected=$true}
if(-not $rejected){throw 'Parser accepted a row with the wrong number of columns.'}

$rejected=$false
try{[void](ConvertFrom-PreviCloudBooleanRow -Output @('t|yes|t|t|t|t|t|t|t') -ExpectedCount 9)}catch{$rejected=$true}
if(-not $rejected){throw 'Parser accepted a non-PostgreSQL boolean value.'}

Write-Output 'W31 precheck parser tests: PASS (nine-column row, mixed booleans, count and value validation).'
