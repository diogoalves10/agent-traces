# Arranca o agent-traces (build + servidor escondido) e abre a página.
#
# Uso:
#   .\scripts\start.ps1                      # pasta atual, porta 4310
#   .\scripts\start.ps1 -Port 4320 -Dir D:\proj
#   .\scripts\start.ps1 -Calls C:\logs\calls.jsonl   # registo do proxy (T09)
#
# O servidor fica a correr escondido, desligado desta shell: o processo
# filho sobrevive ao fecho da janela PowerShell. Para o parar, feche a
# janela do servidor ou termine o processo node correspondente.
# Sem saídas nativas redirecionadas com Stop (regra do repo).
param(
    [int]$Port = 4310,
    [string]$Dir = '',
    [string]$Calls = ''
)
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$projectDir = if ([string]::IsNullOrWhiteSpace($Dir)) { $repo } else { (Resolve-Path $Dir).Path }

Push-Location $repo
try {
    Write-Host 'A compilar a UI (npm run build)...'
    $buildOut = & npm run build 2>&1
    if ($LASTEXITCODE -ne 0) {
        Write-Host ($buildOut -join "`n") -ForegroundColor Red
        throw "A compilação falhou (código $LASTEXITCODE)."
    }
} finally {
    Pop-Location
}

Write-Host "A arrancar o agent-traces em http://127.0.0.1:$Port (projeto: $projectDir)..."
$server = Join-Path $repo 'src\server\main.ts'
$nodeArgs = @("`"$server`"", '--port', "$Port", '--dir', "`"$projectDir`"")
if (-not [string]::IsNullOrWhiteSpace($Calls)) {
    $nodeArgs += @('--calls', "`"$Calls`"")
}
$proc = Start-Process -FilePath 'node' -ArgumentList $nodeArgs -WorkingDirectory $repo -WindowStyle Hidden -PassThru

# Espera até à primeira resposta (o servidor arranca o seu próprio
# opencode serve, o que pode demorar alguns segundos). Sem Stop.
$url = "http://127.0.0.1:$Port"
$deadline = (Get-Date).AddSeconds(60)
$ready = $false
while ((Get-Date) -lt $deadline) {
    try {
        $resp = Invoke-WebRequest -Uri "$url/api/projects" -UseBasicParsing -TimeoutSec 3
        if ($resp.StatusCode -eq 200) { $ready = $true; break }
    } catch {
        Start-Sleep -Milliseconds 500
    }
    if ($proc.HasExited) { break }
}
if (-not $ready) {
    Write-Host "O servidor não respondeu em $url (processo $(if ($proc.HasExited) { 'terminou' } else { 'ainda está a arrancar' }))." -ForegroundColor Yellow
    exit 1
}

Write-Host 'A abrir o browser...'
Start-Process $url
