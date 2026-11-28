param([switch]$Apply)
$ErrorActionPreference = 'Stop'

if (-not $Apply) { throw 'Pass -Apply only for the isolated PreviCloud stack.' }

$workdir = Join-Path $env:LOCALAPPDATA 'PreviCloud\Fase-01.3R-supabase-isolated'
$projectId = 'previcloud-fase-013r-isolated'
$expectedPort = 56322
$configPath = Join-Path $workdir 'supabase\config.jsonc'
$migrationPath = Join-Path $PSScriptRoot '20261127_preventivo_emission_ledger.sql'
$linkedPath = Join-Path $workdir 'supabase\.temp\linked-project.json'

if (-not (Test-Path -LiteralPath $configPath) -or -not (Test-Path -LiteralPath $migrationPath)) {
  throw 'Isolated workdir or migration file is missing.'
}
if (Test-Path -LiteralPath $linkedPath) {
  throw 'Remote link metadata exists in the isolated workdir; refusing to continue.'
}
$config = Get-Content -LiteralPath $configPath -Raw
if ($config -notmatch ('"project_id"\s*:\s*"' + [regex]::Escape($projectId) + '"')) {
  throw 'Unexpected local Supabase project ID.'
}

$dockerPortsRaw = & docker inspect --format '{{json .NetworkSettings.Ports}}' 'supabase_db_previcloud-fase-013r-isolated'
if ($LASTEXITCODE -ne 0) { throw 'Local database container is unavailable.' }
$dockerPorts = $dockerPortsRaw | ConvertFrom-Json
$bindings = @($dockerPorts.'5432/tcp')
if ($bindings.Count -ne 2 -or @($bindings | Where-Object { $_.HostPort -ne [string]$expectedPort -or $_.HostIp -notin @('127.0.0.1','::1') }).Count -ne 0) {
  throw 'Database port is not bound exclusively to the approved loopback addresses.'
}

$statusLines = @(& npx --offline supabase status --output env --workdir $workdir 2>$null)
if ($LASTEXITCODE -ne 0) { throw 'The isolated Supabase stack is not running.' }
$dbUrlLine = @($statusLines | Where-Object { $_ -match '^DB_URL=' })
if ($dbUrlLine.Count -ne 1) { throw 'Local status did not return exactly one database URL.' }
$dbUri = [Uri]($dbUrlLine[0].Substring('DB_URL='.Length).Trim().Trim('"').Trim("'"))
if ($dbUri.Scheme -ne 'postgresql' -or $dbUri.DnsSafeHost -ne '127.0.0.1' -or $dbUri.Port -ne $expectedPort -or $dbUri.AbsolutePath -ne '/postgres') {
  throw 'Database target differs from the explicitly approved local endpoint.'
}
$userInfo = $dbUri.UserInfo
$colon = $userInfo.IndexOf(':')
if ($colon -le 0) { throw 'Local database authentication details are unavailable.' }
$dbUser = [Uri]::UnescapeDataString($userInfo.Substring(0,$colon))
$dbPassword = [Uri]::UnescapeDataString($userInfo.Substring($colon + 1))
if ($dbUser -ne 'postgres' -or [string]::IsNullOrEmpty($dbPassword)) { throw 'Unexpected local database role.' }
if (-not (Get-Command psql -ErrorAction SilentlyContinue)) { throw 'psql is unavailable.' }

$names = @('PGHOST','PGPORT','PGUSER','PGDATABASE','PGPASSWORD')
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
try {
  $env:PGHOST = '127.0.0.1'
  $env:PGPORT = [string]$expectedPort
  $env:PGUSER = $dbUser
  $env:PGDATABASE = 'postgres'
  $env:PGPASSWORD = $dbPassword
  & psql -X --no-password --set=ON_ERROR_STOP=1 --single-transaction --file $migrationPath
  if ($LASTEXITCODE -ne 0) { throw 'Local additive SQL migration failed.' }
} finally {
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process') }
  $dbPassword = $null
  $dbUrlLine = $null
  $statusLines = $null
  $dbUri = $null
}
