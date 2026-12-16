param([string]$ExpectedProjectRef='xzvvsdnuurzsocsmrghi',[switch]$PromptForPassword)
$ErrorActionPreference='Stop'
$projectRef='xzvvsdnuurzsocsmrghi'
if($ExpectedProjectRef -ne $projectRef){throw 'Expected Supabase project differs from the reviewed target.'}
$root=Split-Path -Parent $PSScriptRoot
$dir=Join-Path $root 'supabase\production-candidates'
$migration=Join-Path $dir '20261216001600_ai_usage_controls.sql'
$precheck=Join-Path $dir '20261216001600_ai_usage_controls_precheck.sql'
$postcheck=Join-Path $dir '20261216001600_ai_usage_controls_postcheck.sql'
$expected=@{
  '20261216001600_ai_usage_controls.sql'='f4b0e343a1ba005aff149d0353e32d1f671058a1b5ff59c49f2c66334a63568c'
  '20261216001600_ai_usage_controls_precheck.sql'='f078761cdaa54a23c6dfb4021e0559e1dd0cc0afe78e7a5ee42cea0fe642bf7f'
  '20261216001600_ai_usage_controls_postcheck.sql'='48e1be6d31a0e0b8a2d71d414d6c57793d5228bf00ec81a787fedbf9be96aa90'
}
$parserModule=Join-Path $PSScriptRoot 'PreviCloudAiPrecheckParser-W31.psm1'
if(-not (Test-Path -LiteralPath $parserModule)){throw 'Precheck parser module is missing; no production SQL sent.'}
Import-Module -Name $parserModule -Force
foreach($path in @($migration,$precheck,$postcheck)){
  $name=[IO.Path]::GetFileName($path)
  if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expected[$name]){throw "Hash mismatch for $name; no production SQL sent."}
}
Write-Output 'Migration/precheck/postcheck hash: PASS.'
$migrationText=Get-Content -LiteralPath $migration -Raw
if(-not ($migrationText -match '(?m)^BEGIN;' -and $migrationText.TrimEnd().EndsWith('COMMIT;'))){throw 'Migration is not wrapped in a transaction; no production SQL sent.'}
$psql=(Get-Command psql.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if(-not $psql){foreach($candidate in @('C:\Program Files\PostgreSQL\18\bin\psql.exe','C:\Program Files\PostgreSQL\17\bin\psql.exe')){if(Test-Path -LiteralPath $candidate){$psql=$candidate;break}}}
if(-not $psql){throw 'psql.exe not found; no production SQL sent.'}
$credentialFile=Join-Path $env:LOCALAPPDATA 'PreviCloud\Secrets\production-apply.json'
if(-not (Test-Path -LiteralPath $credentialFile)){throw 'DPAPI-protected production access is unavailable; no production SQL sent.'}
$credential=Get-Content -LiteralPath $credentialFile -Raw | ConvertFrom-Json
if($credential.schema -ne 1 -or $credential.projectRef -ne $projectRef -or -not $credential.databaseUri){throw 'DPAPI credential metadata differs from the reviewed project; no production SQL sent.'}
$secureUri=ConvertTo-SecureString ([string]$credential.databaseUri)
$ptr=[IntPtr]::Zero;$plain=$null;$uriText=$null;$userInfo=$null;$pgPassword=$null;$oldPassword=$env:PGPASSWORD;$oldSsl=$env:PGSSLMODE;$oldTimeout=$env:PGCONNECT_TIMEOUT
try{
  $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureUri)
  $uriText=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  $uri=[Uri]$uriText
  if($uri.Scheme -notin @('postgres','postgresql')){throw 'Stored production credential is not a PostgreSQL URI; no SQL sent.'}
  $userInfo=[Uri]::UnescapeDataString($uri.UserInfo);$separator=$userInfo.IndexOf(':')
  if($separator -lt 1){throw 'Stored production credential is incomplete; no SQL sent.'}
  $user=$userInfo.Substring(0,$separator);$pgPassword=$userInfo.Substring($separator+1)
  $hostName=$uri.Host;$port=[string]$uri.Port;$database=$uri.AbsolutePath.Trim('/')
  if(('{0} {1}' -f $hostName,$user).ToLowerInvariant().IndexOf($projectRef.ToLowerInvariant()) -lt 0 -or $database -ne 'postgres'){
    throw 'Stored PostgreSQL target differs from the reviewed Supabase project/database; no SQL sent.'
  }
  if($PromptForPassword){
    $securePassword=Read-Host 'Password PostgreSQL Supabase production (input nascosto; non sarà salvata)' -AsSecureString
    $passwordPtr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
    try{$pgPassword=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPtr)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPtr);$securePassword.Dispose()}
  }
  $env:PGPASSWORD=$pgPassword;$env:PGSSLMODE='require';$env:PGCONNECT_TIMEOUT='15'
  $identitySql="BEGIN READ ONLY; SELECT current_database(),current_user,current_setting('transaction_read_only'),current_setting('server_version'); ROLLBACK;"
  $identity=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -c $identitySql 2>$null)
  if($LASTEXITCODE -ne 0 -or @($identity | Where-Object {$_ -match '^postgres\|postgres\|on\|17\.'}).Count -ne 1){throw 'NO-GO: Supabase target identity/version/read-only probe failed; no migration sent.'}
  Write-Output 'Production target identity: PASS (project, postgres database/user, PG17; probe read-only).'
  $pre=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -f $precheck 2>$null)
  if($LASTEXITCODE -ne 0){throw 'NO-GO: migration 016 precheck SQL failed; no migration sent.'}
  $preValues=@(ConvertFrom-PreviCloudBooleanRow -Output $pre -ExpectedCount 9)
  if($preValues.Count -ne 9 -or @($preValues | Where-Object {$_ -ne 't'}).Count -ne 0){throw "NO-GO: migration 016 precheck diverged ($($preValues.Count)/9); no migration sent."}
  Write-Output 'Production precheck: PASS 9/9.'
  Write-Output 'Applying only migration 016 once; ON_ERROR_STOP and SQL transaction enabled. No automatic retry.'
  & $psql -X -w -q -v ON_ERROR_STOP=1 -h $hostName -p $port -U $user -d $database -f $migration 2>$null | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Migration 016 returned an error. Halt; inspect production read-only before any retry.'}
  $post=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -f $postcheck 2>$null)
  if($LASTEXITCODE -ne 0){throw 'Migration 016 may be committed, but postcheck SQL failed. Halt; do not retry.'}
  $postValues=@(ConvertFrom-PreviCloudBooleanRow -Output $post -ExpectedCount 9)
  if($postValues.Count -ne 9 -or @($postValues | Where-Object {$_ -ne 't'}).Count -ne 0){throw "Migration 016 may be committed, postcheck diverged ($($postValues.Count)/9). Halt; do not retry."}
  Write-Output 'Migration 016 applied; production postcheck: PASS 9/9.'
  $activationSql=@'
BEGIN;
SELECT public.saas_ai_admin_set_policy(
  (SELECT id FROM public.profiles WHERE is_admin IS TRUE ORDER BY id LIMIT 1),
  'ai',true,150,NULL::bigint,NULL::bigint,7200,2000000,
  NULL::integer,NULL::bigint,NULL::bigint,true,false,NULL::bigint
);
COMMIT;
'@
  $activation=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -h $hostName -p $port -U $user -d $database -c $activationSql 2>$null)
  if($LASTEXITCODE -ne 0 -or @($activation | Where-Object {$_.ToString().Trim() -eq 'ok'}).Count -ne 1){throw 'Migration passed, but protected AI enforcement activation failed. Halt; do not retry migration.'}
  $controlsSql="BEGIN READ ONLY; SELECT (SELECT enforcement_enabled AND NOT hard_disabled FROM previcloud_saas.ai_control_settings WHERE singleton), (SELECT enabled AND monthly_request_limit=150 AND monthly_audio_seconds_limit=7200 AND monthly_cost_limit_usd_micros=2000000 FROM previcloud_saas.ai_plan_limits WHERE plan_code='ai'), (SELECT enabled AND monthly_request_limit=25 AND monthly_audio_seconds_limit=900 AND monthly_cost_limit_usd_micros=500000 AND trial_total_request_limit=25 AND trial_total_audio_seconds_limit=900 AND trial_total_cost_limit_usd_micros=500000 FROM previcloud_saas.ai_plan_limits WHERE plan_code='trial'), (SELECT NOT enabled FROM previcloud_saas.ai_plan_limits WHERE plan_code='base'), (SELECT enabled AND monthly_request_limit IS NULL AND monthly_audio_seconds_limit IS NULL AND monthly_cost_limit_usd_micros IS NULL FROM previcloud_saas.ai_plan_limits WHERE plan_code='legacy'); ROLLBACK;"
  $controls=@(& $psql -X -w -q -v ON_ERROR_STOP=1 -A -t -F '|' -h $hostName -p $port -U $user -d $database -c $controlsSql 2>$null)
  if($LASTEXITCODE -ne 0 -or @($controls | Where-Object {$_ -match '^t\|t\|t\|t\|t$'}).Count -ne 1){throw 'Migration and activation may be committed, but final control verification failed. Halt; do not retry migration.'}
  Write-Output 'AI enforcement: ACTIVE; Base AI remains disabled; Trial/Pro policy values and legacy capability: PASS.'
}finally{
  $env:PGPASSWORD=$oldPassword;$env:PGSSLMODE=$oldSsl;$env:PGCONNECT_TIMEOUT=$oldTimeout
  if($ptr -ne [IntPtr]::Zero){[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)}
  $plain=$null;$uriText=$null;$userInfo=$null;$pgPassword=$null;$credential=$null;$uri=$null
  if($secureUri){$secureUri.Dispose()}
}
