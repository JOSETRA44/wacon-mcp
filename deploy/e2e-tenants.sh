#!/usr/bin/env bash
# Prueba de punta a punta del empaquetado multi-tenant con Docker real.
# La ejecuta el workflow tenant-packaging; también sirve en cualquier host con
# Docker y jq:  docker build -t wacon:e2e . && WACON_IMAGE=wacon:e2e deploy/e2e-tenants.sh
#
# Tenants de prueba sin sesión: nadie escanea el QR, no hay credenciales
# reales ni se envía nada.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
T=deploy/wacon-tenant
export WACON_IMAGE="${WACON_IMAGE:-wacon:e2e}"
export WACON_TENANTS_DIR="$(mktemp -d)"
export WACON_PORT_BASE=28000
export WACON_HEALTH_INTERVAL=3s
A=e2e-a
B=e2e-b

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FALLO: $*" >&2
  for t in "$A" "$B"; do
    echo "--- últimas líneas de wacon-$t" >&2
    docker logs --tail 60 "wacon-$t" >&2 2>&1 || true
  done
  exit 1
}
health_of() { docker inspect -f '{{.State.Health.Status}}' "wacon-$1"; }
wait_for_health() { # <tenant> <estado> <segundos>
  local waited=0
  until [[ "$(health_of "$1")" == "$2" ]]; do
    ((waited >= $3)) && fail "wacon-$1 no llegó a '$2' en $3 s (está '$(health_of "$1")')"
    sleep 2
    waited=$((waited + 2))
  done
  echo "wacon-$1: $2 tras ~${waited}s"
}
daemon_pid() { curl -fsS "http://127.0.0.1:$1/health" | jq -r .pid; }

cleanup() {
  $T delete "$A" --yes >/dev/null 2>&1 || true
  $T delete "$B" --yes >/dev/null 2>&1 || true
  rm -rf "$WACON_TENANTS_DIR"
}
trap cleanup EXIT

step "provisioning: dos tenants con un comando cada uno"
$T create "$A"
$T create "$B"
PA=$(sed -n 's/^WACON_TENANT_PORT=//p' "$WACON_TENANTS_DIR/$A/tenant.env")
PB=$(sed -n 's/^WACON_TENANT_PORT=//p' "$WACON_TENANTS_DIR/$B/tenant.env")
[[ "$PA" != "$PB" ]] || fail "los dos tenants tienen el mismo puerto"
echo "puertos: $A=$PA $B=$PB"

step "arrancan y el healthcheck los da por sanos"
$T wait "$A" 120
$T wait "$B" 120
for p in "$PA" "$PB"; do
  body=$(curl -fsS "http://127.0.0.1:$p/health")
  echo "127.0.0.1:$p/health -> $body"
  [[ "$(jq -r .healthy <<<"$body")" == "true" ]] || fail "el daemon en $p no está sano"
done
$T status

step "límites, reinicio y solo lectura aplicados"
limits=$(docker inspect -f 'mem={{.HostConfig.Memory}} cpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} ro={{.HostConfig.ReadonlyRootfs}} restart={{.HostConfig.RestartPolicy.Name}} user={{.Config.User}}' "wacon-$B")
echo "$limits"
[[ "$limits" == 'mem=536870912 cpus=500000000 pids=256 ro=true restart=unless-stopped user=node' ]] || fail "límites no aplicados"
docker exec "wacon-$A" sh -c 'touch /app/x' 2>/dev/null && fail "el código de la imagen es escribible"
echo "raíz de solo lectura: ok"

step "aislamiento: volúmenes, datos, tokens y redes separados"
VA=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "wacon-$A")
VB=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "wacon-$B")
echo "volúmenes: $VA $VB"
[[ -n "$VA" && "$VA" != "$VB" ]] || fail "los tenants comparten volumen"
docker exec "wacon-$A" sh -c 'echo dato-solo-de-a > /data/marca'
docker exec "wacon-$B" test ! -e /data/marca || fail "B ve un archivo escrito por A"
docker exec "wacon-$A" test -s /data/wacon.db || fail "A no tiene su SQLite en /data"
docker exec "wacon-$B" test -s /data/wacon.db || fail "B no tiene su SQLite en /data"
TA=$($T token "$A")
TB=$($T token "$B")
[[ -n "$TA" && "$TA" != "$TB" ]] || fail "los tokens no son distintos"
rpc() { curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -H "authorization: Bearer $2" -d '{"method":"status"}' "http://127.0.0.1:$1/rpc"; }
[[ "$(rpc "$PA" "$TA")" == 200 ]] || fail "A no acepta su propio token"
[[ "$(rpc "$PB" "$TA")" == 401 ]] || fail "B acepta el token de A"
[[ "$(rpc "$PB" "")" == 401 ]] || fail "B acepta peticiones sin token"
echo "tokens: cada tenant solo acepta el suyo"
IPB=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "wacon-$B")
for target in "wacon-$B" "$IPB"; do
  docker exec "wacon-$A" node -e "fetch('http://$target:8317/health',{signal:AbortSignal.timeout(3000)}).then(()=>process.exit(0),()=>process.exit(1))" \
    && fail "A alcanza a B por la red ($target)"
done
echo "redes: A no alcanza a B ni por nombre ni por IP ($IPB)"
docker exec "wacon-$A" wacon status >/dev/null || fail "la CLI dentro del contenedor no habla con su daemon"
echo "CLI dentro del contenedor: ok"

step "personas: cada tenant aplica la suya, con sus límites, y rechaza la del otro"
PD=$(mktemp -d)
# Ventana de envío de B que excluye la hora actual (empieza dentro de 2 h).
H=$(date -u +%H)
B_START=$(printf '%02d:00' $(((10#$H + 2) % 24)))
B_END=$(printf '%02d:00' $(((10#$H + 3) % 24)))
cat >"$PD/a.md" <<'EOF'
---
name: Persona E2E A
tone: cercano
instructions:
  - "MARCA-A"
limits:
  maxMessageChars: 50
---
VOZ-A
EOF
cat >"$PD/b.md" <<EOF
---
tenant: $B
name: Persona E2E B
tone: formal
instructions:
  - "MARCA-B"
limits:
  activeHours: { start: "$B_START", end: "$B_END", timezone: "UTC" }
---
VOZ-B
EOF
$T persona "$A" "$PD/a.md"
$T persona "$B" "$PD/b.md"
rpcj() { curl -fsS -X POST -H 'content-type: application/json' -H "authorization: Bearer $2" -d "$3" "http://127.0.0.1:$1/rpc"; }
JA=$(rpcj "$PA" "$TA" '{"method":"getPersona"}')
JB=$(rpcj "$PB" "$TB" '{"method":"getPersona"}')
echo "A: $(jq -c '.result | {tenant, status, name: .persona.name, bound: .persona.tenant, limits, canSendNow}' <<<"$JA")"
echo "B: $(jq -c '.result | {tenant, status, name: .persona.name, bound: .persona.tenant, limits, canSendNow}' <<<"$JB")"
[[ "$(jq -r '.result | "\(.tenant) \(.status) \(.persona.name) \(.persona.tenant)"' <<<"$JA")" == "$A ok Persona E2E A $A" ]] || fail "A no aplica su persona (o no quedó vinculada a A)"
[[ "$(jq -r '.result | "\(.tenant) \(.status) \(.persona.name) \(.persona.tenant)"' <<<"$JB")" == "$B ok Persona E2E B $B" ]] || fail "B no aplica su persona"
grep -q 'MARCA-B\|VOZ-B' <<<"$JA" && fail "A ve la persona de B"
grep -q 'MARCA-A\|VOZ-A' <<<"$JB" && fail "B ve la persona de A"
[[ "$(jq -r .result.canSendNow <<<"$JA")" == true ]] || fail "A debería poder enviar ahora"
[[ "$(jq -r .result.canSendNow <<<"$JB")" == false ]] || fail "B está fuera de su horario y dice que puede enviar"
# Los límites los aplica el daemon real antes de llegar a WhatsApp (que además
# no tiene sesión): no sale nada.
SB=$(rpcj "$PB" "$TB" '{"method":"send","args":["51900000000","hola","e2e"]}')
[[ "$(jq -r .result.sent <<<"$SB")" == false ]] && grep -q 'Fuera del horario' <<<"$SB" || fail "B no aplicó su horario: $SB"
SA=$(rpcj "$PA" "$TA" "{\"method\":\"send\",\"args\":[\"51900000000\",\"$(printf 'x%.0s' {1..60})\",\"e2e\"]}")
[[ "$(jq -r .result.sent <<<"$SA")" == false ]] && grep -q 'demasiado largo' <<<"$SA" || fail "A no aplicó su longitud máxima: $SA"
echo "límites: B rechaza fuera de su horario ($B_START–$B_END UTC), A rechaza más de 50 caracteres"
$T persona "$A" "$PD/b.md" 2>/dev/null && fail "wacon-tenant instaló en A la persona de B"
docker exec -i "wacon-$A" wacon persona --import - <"$PD/b.md" 2>/dev/null && fail "el contenedor de A aceptó la persona de B"
[[ "$(rpcj "$PA" "$TA" '{"method":"getPersona"}' | jq -r .result.persona.name)" == "Persona E2E A" ]] || fail "A perdió su persona"
echo "la persona de B no entra en A ni por wacon-tenant ni directamente en el contenedor"
rm -rf "$PD"

step "persistencia: el volumen sobrevive a destruir el contenedor"
docker rm -f "wacon-$A" >/dev/null
$T start "$A"
$T wait "$A" 120
[[ "$(docker exec "wacon-$A" cat /data/marca)" == dato-solo-de-a ]] || fail "se perdieron los datos de A"
docker exec "wacon-$A" grep -q 'Persona E2E A' /data/persona.md || fail "se perdió la persona de A"
echo "datos y persona de A intactos tras recrear el contenedor"

step "reinicio automático si el daemon muere"
PID=$(daemon_pid "$PA")
# Al matar el daemon el contenedor puede detenerse antes de que el exec
# retorne; entonces Docker mata también el exec y sale con 137. Es el
# resultado esperado de esta prueba, no un fallo: se tolera solo el 137 y
# cualquier otro código sigue tumbando el script. Que Docker reinicie de verdad
# lo exige el bucle de RestartCount de abajo.
rc=0
docker exec "wacon-$A" node -e "process.kill($PID, 'SIGKILL')" || rc=$?
[[ "$rc" == 0 || "$rc" == 137 ]] || fail "no se pudo matar al daemon (docker exec salió con $rc)"
waited=0
until [[ "$(docker inspect -f '{{.RestartCount}}' "wacon-$A")" -ge 1 ]]; do
  ((waited >= 60)) && fail "Docker no reinició el contenedor"
  sleep 1
  waited=$((waited + 1))
done
wait_for_health "$A" healthy 120

step "el healthcheck refleja la salud real: daemon congelado = unhealthy"
PID=$(daemon_pid "$PA")
docker exec "wacon-$A" node -e "process.kill($PID, 'SIGSTOP')"
wait_for_health "$A" unhealthy 150
[[ "$(docker inspect -f '{{.State.Status}}' "wacon-$A")" == running ]] || fail "se esperaba el proceso vivo pero sin responder"
echo "proceso vivo pero congelado -> unhealthy"
docker exec "wacon-$A" node -e "process.kill($PID, 'SIGCONT')"
wait_for_health "$A" healthy 60

step "borrar un tenant no afecta al otro"
$T delete "$A" --yes
docker inspect "wacon-$A" >/dev/null 2>&1 && fail "el contenedor de A sigue existiendo"
docker volume inspect "$VA" >/dev/null 2>&1 && fail "el volumen de A sigue existiendo"
docker volume inspect "$VB" >/dev/null || fail "se borró el volumen de B"
[[ "$(health_of "$B")" == healthy ]] || fail "B dejó de estar sano"
[[ "$(curl -fsS "http://127.0.0.1:$PB/health" | jq -r .healthy)" == true ]] || fail "B no responde"
[[ "$($T list)" == "$B" ]] || fail "el registro no quedó solo con B"
echo "A borrado (contenedor, volumen y registro); B sigue sano con sus datos"

printf '\nE2E OK\n'
