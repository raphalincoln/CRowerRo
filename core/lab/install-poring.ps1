param([string]$LabDir = (Join-Path $PSScriptRoot '../../../work/rathena-lab'))
$ErrorActionPreference = 'Stop'
$lab = (Resolve-Path -LiteralPath $LabDir).Path
$client = Join-Path $lab 'mariadb-11.4.14-winx64/bin/mariadb.exe'
$options = Join-Path $lab 'database-admin.cnf'
$reader = Join-Path $lab 'crowerro-readonly.cnf'
$online = & $client "--defaults-file=$options" --batch --skip-column-names ragnarok -e 'SELECT COUNT(*) FROM `char` WHERE online=1;'
if ($LASTEXITCODE -ne 0 -or $online -ne '0') {
    throw 'Feche as sessões de jogo antes de instalar o ensaio.'
}

$server = Join-Path $lab 'server'
$map = Join-Path $server 'map-server.exe'
$listener = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 5121 -ErrorAction SilentlyContinue
if (-not $listener) { throw 'O servidor local de mapas não está rodando.' }
$old = Get-Process -Id $listener.OwningProcess
if ($old.Path -ne $map) { throw 'A porta de mapas pertence a outro processo.' }

foreach ($schema in 'poring.sql', 'profiles.sql') {
    Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot $schema) | & $client "--defaults-file=$options" ragnarok
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
$result = & $client "--defaults-file=$reader" --batch --skip-column-names ragnarok -e 'CALL crowerro_request_poring();'
if ($LASTEXITCODE -ne 0 -or $result -ne 'unavailable') {
    throw 'O comando deveria recusar o personagem offline.'
}
$npc = Join-Path $server 'npc/custom/crowerro_poring_lab.txt'
$config = Join-Path $server 'npc/scripts_custom.conf'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'poring.npc') -Destination $npc
$line = 'npc: npc/custom/crowerro_poring_lab.txt'
if (-not (Select-String -LiteralPath $config -SimpleMatch $line -Quiet)) {
    Add-Content -LiteralPath $config -Value $line
}

Stop-Process -Id $old.Id
Wait-Process -Id $old.Id -Timeout 5 -ErrorAction SilentlyContinue
$logs = Join-Path $lab 'logs'
$stdout = Join-Path $logs 'map-poring.out.log'
$stderr = Join-Path $logs 'map-poring.err.log'
$new = Start-Process -FilePath $map -WorkingDirectory $server -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
for ($i = 0; $i -lt 45; $i++) {
    if (Select-String -Path $stdout -SimpleMatch 'Map Server is now online' -Quiet) { break }
    $new.Refresh()
    if ($new.HasExited) { throw 'O servidor de mapas encerrou durante a inicialização.' }
    Start-Sleep -Seconds 1
}
if (-not (Select-String -Path $stdout -SimpleMatch 'Map Server is now online' -Quiet)) {
    throw 'O servidor de mapas não confirmou a inicialização.'
}
$errors = Select-String -Path $stdout,$stderr -Pattern 'script error|parse error|SQL Error'
if ($errors) { throw "O servidor registrou erros de script ou SQL: $stderr" }
Select-String -Path $stdout -Pattern 'crowerro_poring_lab|Map Server is now online' | ForEach-Object Line
