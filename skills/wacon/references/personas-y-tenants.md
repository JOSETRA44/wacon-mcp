# Personas, tenants y límites de envío

Lee esto cuando la tarea toque la persona de una cuenta, sus límites o un
servidor con varias cuentas. Las reglas que rigen siempre están en el contrato
de `../SKILL.md` (sobre todo las reglas 3 y 5).

## Modelo

- **Un tenant = un proceso = un `WACON_HOME` = una cuenta de WhatsApp.** En una
  instalación personal no hay tenant (`WACON_TENANT` vacío) y todo vive en
  `~/.wacon`. En un servidor cada tenant corre en su contenedor con su volumen.
- **La persona** es `persona.md` en ese `WACON_HOME`: la voz (cuerpo) y, en la
  cabecera, un perfil opcional (`tenant`, `name`, `tone`, `instructions`,
  `limits`). La recibes en `prepare_reply`, `get_persona` y
  `get_contact_profile`.
- `tenant:` en la cabecera ata la persona a ese tenant. Si el proceso sirve a
  otro tenant (o a ninguno), la persona se **rechaza**: no se muestra, no se
  aplica y **bloquea todos los envíos** hasta instalar la correcta. Un perfil
  con un error (una hora mal escrita) también se rechaza: un límite que no se
  entiende no deja enviar.

## Qué impone el daemon y qué te toca a ti

| Lo impone el daemon en cada envío (no puedes saltártelo) | Lo cumples tú (Wacon no lo comprueba) |
|---|---|
| Persona ajena o inválida → todo envío bloqueado | Seguir `tone` e `instructions` |
| `limits.activeHours`: fuera de la ventana se rechaza (texto, archivos, notas de voz, stickers, reacciones) | Pedir confirmación antes de enviar (contrato, regla 1) |
| `limits.maxMessageChars` | Elegir el destinatario correcto (regla 2) |
| `limits.sendRateLimitPerMinute` (solo puede endurecer el de config.json) | No mezclar datos de otro `WACON_HOME` (regla 3) |
| `allowedChats`, `blockedChats`, `dryRun` de config.json | Contar con honestidad lo que pasó |

Antes de redactar, mira `personaStatus` en `prepare_reply`: si `canSendNow` es
`false`, `blockedReason` dice por qué (fuera de horario, ritmo, persona
rechazada). No redactes para enviar «en cuanto se pueda» sin decírselo al
usuario.

## Tareas habituales

- **Ver la persona en vigor:** `get_persona` o `wacon persona --json`.
- **Instalar o cambiar la persona** (la valida y la ata al tenant activo):
  `wacon persona --import archivo.md`. En un servidor:
  `deploy/wacon-tenant persona <id> archivo.md`. Plantilla comentada:
  `deploy/tenant/persona.example.md`. Cambiar la persona de alguien es
  cambiar cómo habla en su nombre: confírmalo con el usuario.
- **Comprobar el aislamiento:** `wacon doctor --offline --json` → chequeo
  `persona` (`fail` si es de otro tenant; `warn` si hay `WACON_TENANT` y la
  persona no está atada a él) y `data.local` (qué `WACON_HOME` y tenant sirve
  este proceso).
- **Varios tenants:** cada orden va al tenant correcto por su id
  (`deploy/wacon-tenant <orden> <id>`); nunca copies `persona.md`, `auth/` ni
  `wacon.db` de un volumen a otro. La guía completa de despliegue está en
  `docs/DEPLOYMENT.md` del repositorio.
