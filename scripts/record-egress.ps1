param(
  [Nullable[decimal]] $EgressGB,
  [Nullable[decimal]] $CachedEgressGB,
  [string] $CycleStart,
  [string] $CycleEnd,
  [string] $DashboardNote,
  [string] $OutputDirectory
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!$OutputDirectory) { $OutputDirectory = Join-Path $root '.local/egress-monitoring' }
if ($null -ne $EgressGB -and ($EgressGB -lt 0 -or !$CycleStart -or !$CycleEnd)) {
  throw 'Indica el consumo no negativo y las dos fechas del ciclo que muestra el panel.'
}
if ($null -eq $EgressGB -and !$DashboardNote) { throw 'Indica por qué falta la lectura del panel.' }
$observed = [DateTimeOffset]::UtcNow.ToOffset([TimeSpan]::FromHours(-5))
$sample = [ordered]@{
  observedAtColombia = $observed.ToString('o')
  cycleStart = $CycleStart
  cycleEnd = $CycleEnd
  dashboardEgressGB = $EgressGB
  dashboardCachedEgressGB = $CachedEgressGB
  dashboardNote = $DashboardNote
  database = $null
}
try {
  if ((Get-Content -Raw (Join-Path $root 'supabase/.temp/project-ref')).Trim() -ne 'nglfyhcrpxuuqqnaeevf') {
    throw 'El checkout no está vinculado a Granizados.'
  }
  $result = & supabase db query --workdir $root --linked --file (Join-Path $PSScriptRoot 'measure-egress.sql') -o json
  if ($LASTEXITCODE) { throw 'Falló la consulta de agregados.' }
  $sample.database = (($result -join "`n" | ConvertFrom-Json).rows)[0].measurement
  if (!$sample.database.at) { throw 'La respuesta no contiene una medición fechada.' }
} catch {
  $sample.database = $null
  $sample.databaseNote = 'Agregados no disponibles. Revisar el vínculo, los permisos y la CLI.'
  Write-Warning $sample.databaseNote
}
$null = New-Item -ItemType Directory -Force -Path $OutputDirectory
$path = Join-Path $OutputDirectory ($observed.ToString('yyyyMMdd-HHmmss-fff') + '-colombia.json')
$sample | ConvertTo-Json -Depth 8 | Out-File -Encoding utf8 -NoClobber -LiteralPath $path
Write-Output $path
