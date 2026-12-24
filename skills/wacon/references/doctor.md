# Diagnóstico con `wacon doctor`

Lee esto cuando algo falla, en la primera instalación o cuando el doctor da
avisos que no entiendes. Para el contrato y el bucle de trabajo, vuelve a
`../SKILL.md`.

## Dos modos

| Comando | Qué hace | Cuándo |
|---|---|---|
| `wacon doctor --offline --json` | Solo disco y archivos. No arranca el daemon, no abre sockets, no escribe nada. | Siempre primero. También sobre una copia o fixture de `WACON_HOME`. |
| `wacon doctor --json` | Diagnóstico completo a través del daemon (lo arranca si hace falta, y el daemon conecta con WhatsApp). | Cuando el offline está limpio y necesitas verificar la conexión en vivo. |
| `wacon_doctor` (MCP) | Igual que `wacon doctor --json`. | Desde un cliente MCP. |

Si el daemon no responde, `wacon doctor --json` cae solo al modo offline y
añade el fallo `daemon.reachable`.

`wacon doctor --fix` aplica antes del diagnóstico las únicas reparaciones
automáticas, todas reversibles: restaurar `creds.json` desde `creds.json.bak`
(guarda el dañado como `creds.json.broken`) y borrar un `daemon.json` cuyo
proceso ya no existe. Con `--json`, lo que hizo va en `fixesApplied`.

## Formato

```json
{
  "mode": "offline",
  "healthy": false,
  "summary": { "ok": 5, "warn": 1, "fail": 2 },
  "notChecked": ["conexión WhatsApp en vivo (session.connection)", "..."],
  "checks": [
    { "id": "session.creds", "name": "Credenciales de sesión", "status": "fail",
      "detail": "creds.json está VACÍO — la sesión se perderá al reiniciar",
      "fix": "Casi siempre es disco lleno: libera espacio. Hay respaldo (creds.json.bak): `wacon doctor --fix` lo restaura sin re-escanear." }
  ]
}
```

- Decide por `id` y `status`; `name` y `detail` son para personas.
- Todo `warn` y `fail` trae `fix`: una acción concreta. En la salida para
  humanos aparece como línea `Fix:`.
- `healthy` es `false` si hay algún `fail` (los `warn` no cuentan). El proceso
  sale con código 1 en ese caso: útil para scripts.
- `notChecked` lista lo que el modo no pudo ver. Un offline limpio no
  demuestra que WhatsApp esté conectado.

## Chequeos

| id | Qué mira | Fallo típico → qué hacer |
|---|---|---|
| `session.connection` | Estado de la conexión en vivo (solo modo daemon). | `waiting_qr` / `logged_out` → `wacon login`; el QR lo escanea el dueño de la cuenta, nunca tú. |
| `session.creds` | `auth/creds.json` en disco: existe, no está vacío, es JSON. | Vacío o corrupto (casi siempre disco lleno) → liberar disco y `wacon doctor --fix` si hay respaldo; si no, `wacon login`. |
| `session.auth-writes` | Errores al guardar credenciales en tiempo real (solo daemon). | La sesión no sobrevivirá a un reinicio → liberar disco. |
| `daemon.reachable` | El daemon responde. | Revisar `wacon daemon log`, luego `wacon daemon-restart`. |
| `daemon.process` | `daemon.json` apunta a un proceso vivo; daemon zombi (vivo días sin conectar). | Registro obsoleto → `wacon doctor --fix`; zombi → `wacon daemon-restart`. |
| `db.file` | `wacon.db` abierto en solo lectura: es SQLite, pasa `quick_check`, tiene las tablas de Wacon. | Dañada → parar el daemon, apartar el archivo y resincronizar (ver el `fix`; pide confirmación antes de mover datos). |
| `db.store` | La base vista por el daemon (solo daemon). | Ver `db.file`. |
| `db.history-sync`, `db.ingest` | Sincronización de historial y cola de escritura (solo daemon). | Seguir el `fix`; suelen resolverse esperando o reiniciando. |
| `persona` | `persona.md` válida, aplicable a este tenant, no la plantilla vacía, vinculada si hay `WACON_TENANT`. | `fail` = envíos bloqueados (persona de otro tenant o perfil inválido) → que el usuario instale la correcta con `wacon persona --import`. |
| `sends.guardrails` | config.json válido y los límites en vigor (dryRun, allowlist, ritmo, longitud, horario). | `fail` = config.json inválido: Wacon lo ignora entero y la allowlist y el dryRun del usuario dejan de aplicarse. No envíes hasta que se corrija. |
| `skills` | Las skills del paquete están instaladas, legibles y en la misma versión que Wacon. | Faltan → `wacon skills`; desactualizadas o rotas → `wacon skills --force` (pide confirmación: sobrescribe ediciones locales). |
| `data.local` | Permisos de `WACON_HOME` y `auth/`; qué backends multimedia envían datos fuera. | Legible por otros → `chmod 700` como indica el `fix`. Los backends remotos se informan, no se marcan: son elección del usuario. |
| `notebooklm`, `media` | CLI de NotebookLM y backends de audio/imagen/voz (solo daemon). | Opcionales: Wacon funciona sin ellos. |
| `disk` | Espacio libre en `WACON_HOME`. | < 1 GB es `fail`: sin disco WhatsApp no puede guardar la sesión al reconectar. |

## Qué puedes arreglar tú y qué no

Puedes aplicar sin preguntar: `wacon doctor --fix`, `wacon skills` (sin
`--force`), `chmod 700` sobre `WACON_HOME`, y volver a ejecutar el doctor.

Pide confirmación antes de: `wacon skills --force`, mover o borrar
`wacon.db` o cualquier archivo de `auth/`, `wacon logout`, reiniciar un
daemon que da servicio a otra persona, y editar config.json o persona.md.

No puedes hacerlo tú: escanear el QR de `wacon login` (lo hace el dueño de
la cuenta desde su teléfono) ni liberar disco que no sepas que es prescindible.

Cuando acabes, vuelve a pasar el doctor y cuenta al usuario qué estaba mal, qué
arreglaste y qué le toca a él.
