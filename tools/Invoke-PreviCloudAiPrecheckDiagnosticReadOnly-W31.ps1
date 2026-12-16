param([string]$ExpectedProjectRef='xzvvsdnuurzsocsmrghi',[switch]$PromptForPassword)
$ErrorActionPreference='Stop'
$projectRef='xzvvsdnuurzsocsmrghi'
if($ExpectedProjectRef -ne $projectRef){throw 'Expected Supabase project differs from the reviewed target.'}
$diagSql=Join-Path (Split-Path -Parent $PSScriptRoot) 'supabase\production-candidates\20261216001600_ai_usage_controls_precheck_diagnostic_readonly.sql'
$parserModule=Join-Path $PSScriptRoot 'PreviCloudAiPrecheckParser-W31.psm1'
if(-not (Test-Path -LiteralPath $diagSql) -or -not (Test-Path -LiteralPath $parserModule)){throw 'Read-only diagnostic assets are unavailable.'}
Import-Module -Name $parserModule -Force
$psql=(Get-Command psql.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if(-not $psql){foreach($candidate in @('C:\Program Files\PostgreSQL\18\bin\psql.exe','C:\Program Files\PostgreSQL\17\bin\psql.exe')){if(Test-Path -LiteralPath $candidate){$psql=$candidate;break}}}
if(-not $psql){throw 'psql.exe not found.'}
$credentialFile=Join-Path $env:LOCALAPPDATA 'PreviCloud\Secrets\production-apply.json'
if(-not (Test-Path -LiteralPath $credentialFile)){throw 'DPAPI-protected production connection metadata is unavailable.'}
$credential=Get-Content -LiteralPath $credentialFile -Raw | ConvertFrom-Json
if($credential.schema -ne 1 -or $credential.projectRef -ne $projectRef -or -not $credential.databaseUri){throw 'Protected target metadata differs from the reviewed project.'}
$secureUri=ConvertTo-SecureString ([string]$credential.databaseUri)
$ptr=[IntPtr]::Zero;$uriText=$null;$userInfo=$null;$pgPassword=$null
$oldPassword=$env:PGPASSWORD;$oldSsl=$env:PGSSLMODE;$oldTimeout=$env:PGCONNECT_TIMEOUT
try{
  $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureUri)
  $uriText=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $uri=[Uri]$uriText
  if($uri.Scheme -notin @('postgres','postgresql')){throw 'Protected target is not a PostgreSQL URI.'}
  $userInfo=[Uri]::UnescapeDataString($uri.UserInfo);$separator=$userInfo.IndexOf(':')
  if($separator -lt 1){throw 'Protected PostgreSQL connection metadata is incomplete.'}
  $user=$userInfo.Substring(0,$separator);$pgPassword=$userInfo.Substring($separator+1)
  $hostName=$uri.Host;$port=[string]$uri.Port;$database=$uri.AbsolutePath.Trim('/')
  if(('{0} {1}' -f $hostName,$user).ToLowerInvariant().IndexOf($projectRef.ToLowerInvariant()) -lt 0 -or $database -ne 'postgres'){throw 'Protected PostgreSQL target differs from the reviewed project/database.'}
  if($PromptForPassword){
    $securePassword=Read-Host 'Password PostgreSQL Supabase production (input nascosto; non sarà salvata)' -AsSecureString
    $passwordPtr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
    try{$pgPassword=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPtr)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPtr);$securePassword.Dispose()}
  }
  $env:PGPASSWORD=$pgPassword;$env:PGSSLMODE='require';$env:PGCONNECT_TIMEOUT='15'
  $identitySql="BEGIN READ ONLY; SELECT current_database(),current_user,current_setting('transaction_read_only'),current_setting('server_version'); ROLLBACK;"
  $identity=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -c $identitySql 2>$null)
  if($LASTEXITCODE -ne 0 -or @($identity | Where-Object {$_ -match '^postgres\|postgres\|on\|17\.'}).Count -ne 1){throw 'Read-only production target identity probe failed.'}
  Write-Output 'Production target identity: PASS (project, postgres database/user, PG17; probe read-only).'
  $rows=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -f $diagSql 2>$null)
  if($LASTEXITCODE -ne 0){throw 'Read-only precheck diagnostic SQL failed.'}
  $expectedNames=@('saas_schema_present','plans_present','entitlement_rpc_present','profiles_present','legacy_ai_usage_present','auth_users_present','ai_tables_absent','ai_rpc_absent','service_role_present')
  $results=@()
  foreach($line in @($rows | ForEach-Object {[string]$_} | Where-Object {$_ -match '\|'})){
    $fields=@($line -split '\|')
    if($fields.Count -ne 4 -or $fields[1] -notmatch '^[tf]$' -or $fields[2] -notmatch '^[tf]$' -or $fields[3] -notin @('PASS','FAIL')){throw 'Read-only diagnostic output format was unexpected.'}
    $results += [pscustomobject]@{Name=$fields[0];Expected=$fields[1];Actual=$fields[2];Result=$fields[3]}
  }
  if($results.Count -ne 9 -or @($results | ForEach-Object Name) -join ',' -ne ($expectedNames -join ',')){throw "Read-only diagnostic returned $($results.Count)/9 named checks; no changes were sent."}
  $results | Format-Table -AutoSize | Out-String | Write-Output
  $passed=@($results | Where-Object Result -eq 'PASS').Count
  Write-Output "Production precheck diagnostic: $passed/9 PASS (read-only; no migration sent)."
}finally{
  $env:PGPASSWORD=$oldPassword;$env:PGSSLMODE=$oldSsl;$env:PGCONNECT_TIMEOUT=$oldTimeout
  if($ptr -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}
  $uriText=$null;$userInfo=$null;$pgPassword=$null;$credential=$null;$uri=$null
  if($secureUri){$secureUri.Dispose()}
}
