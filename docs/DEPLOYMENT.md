# Desplegar Wacon para muchos usuarios (tenants)

Esta guía explica cómo dar servicio de Wacon a varias personas desde un mismo servidor, de 1 a cientos, sin tocar código. Si solo quieres Wacon en tu ordenador, no la necesitas: basta con `npm install -g @josetra/wacon` (ver el README).

## La idea en una frase

**Cada usuario es un tenant, y cada tenant es un contenedor aparte.** Tiene su propio daemon, su propia conexión de WhatsApp (un único socket de Baileys), sus propias credenciales, su propia carpeta de datos (`WACON_HOME`) con su propia base SQLite, y su propio puerto. No hay un daemon central con mil cuentas: si un tenant se cae, se llena o se corrompe, los demás ni se enteran.

Para crecer, se añaden contenedores. Cuando un servidor se llena, se usa otro servidor con su propio grupo de tenants.

## Qué hay en el repositorio

| Archivo | Para qué sirve |
| --- | --- |
| `Dockerfile` | La imagen oficial. Un contenedor = un tenant. |
| `deploy/tenant/compose.yaml` | La plantilla de un tenant. No se edita: cada tenant aporta sus variables. |
| `deploy/tenant/persona.example.md` | Plantilla de la persona de un tenant: tono, instrucciones y límites de envío. |
| `deploy/wacon-tenant` | El script de provisioning: crear, arrancar, ver estado, vincular, borrar. |
| `deploy/healthcheck.mjs` | La comprobación de salud que Docker ejecuta dentro del contenedor. |
| `deploy/e2e-tenants.sh` | La prueba de punta a punta con Docker real (la corre CI). |

## Requisitos

- Un servidor Linux con Docker Engine y el plugin Compose v2 (`docker compose version` debe responder).
- `bash` y una copia de este repositorio.
- Nada más: Node, SQLite y el resto vienen dentro de la imagen.

## 1. Construir la imagen

```bash
docker build -t wacon:local .
```

Si los usuarios van a enviar notas de voz, construye la imagen con ffmpeg (ocupa más):

```bash
docker build --build-arg INSTALL_FFMPEG=true -t wacon:local .
```

La imagen se construye en tu servidor. No se publica en ningún registro.

## 2. Crear el primer tenant

```bash
deploy/wacon-tenant create ana      # registra el tenant, le asigna puerto y lo arranca
deploy/wacon-tenant wait ana        # espera a que Docker lo marque como sano
deploy/wacon-tenant login ana       # muestra el QR; la persona dueña de la cuenta lo escanea
```

El QR lo escanea **la persona dueña de la cuenta**, desde su teléfono: WhatsApp > Ajustes > Dispositivos vinculados > Vincular un dispositivo. Desde ese momento la sesión queda guardada en el volumen del tenant y sobrevive a reinicios.

`create` hace todo esto:

1. Comprueba que el id es seguro (minúsculas, cifras y guiones, hasta 40 caracteres) y que no existe ya.
2. Le asigna el primer puerto libre a partir del 18000 (o el que pidas con `--port`).
3. Escribe `tenants/ana/tenant.env` con el puerto y los límites. Ese archivo es la única configuración del tenant.
4. Arranca el contenedor `wacon-ana` con su volumen `wacon-ana_data`.

Para registrar sin arrancar, usa `--no-start`. Para darle ya su persona, añade `--persona archivo.md` (ver la sección siguiente).

## 2b. Persona de cada tenant

Cada tenant tiene **su propia persona**: el archivo `persona.md` de su volumen, que los agentes reciben en `prepare_reply`, `get_persona` y `get_contact_profile` antes de escribir en nombre de esa cuenta. Además de la voz y las reglas, la persona puede llevar en su cabecera un perfil con nombre, tono, instrucciones y **límites de envío propios**. Parte de la plantilla [`deploy/tenant/persona.example.md`](../deploy/tenant/persona.example.md):

```bash
cp deploy/tenant/persona.example.md persona-ana.md   # edítalo
deploy/wacon-tenant persona ana persona-ana.md       # la instala en el tenant ana
deploy/wacon-tenant persona ana                      # muestra la que tiene ahora
```

| Clave | Qué hace |
| --- | --- |
| `name`, `tone`, `instructions` | Quién es, cómo suena y reglas fijas para el agente. Van tal cual a `prepare_reply`. |
| `limits.sendRateLimitPerMinute` | Ritmo máximo de envíos de este tenant. Solo puede **endurecer** el de `config.json`, nunca relajarlo. |
| `limits.maxMessageChars` | Longitud máxima de un mensaje, pie de foto o guion de nota de voz. |
| `limits.activeHours` | Ventana horaria de envío (`start`, `end`, `timezone` IANA). Fuera de ella se rechaza **todo** lo que sale: mensajes, reacciones, stickers, archivos y notas de voz. Puede cruzar la medianoche. |
| `tenant` | Vincula el archivo a un tenant. Si no lo pones, se vincula al tenant donde lo instalas. |

Cómo se garantiza que una persona no se filtre ni se aplique en otra cuenta:

- La persona vive en el volumen del tenant, como el resto de sus datos: un tenant no puede leer la de otro.
- `wacon-tenant persona <id>` solo envía el archivo al contenedor `wacon-<id>`. El `wacon` de dentro lo valida (claves, horas, zona horaria, límites) y lo vincula a su `WACON_TENANT`, que pone la plantilla Compose. Un archivo que declara otro tenant se rechaza en el host y, si alguien lo mete directamente en el contenedor, también dentro.
- Si una `persona.md` vinculada a otro tenant acaba en un volumen que no es el suyo (copia mal restaurada, volumen montado en otro contenedor), el daemon **no la aplica ni la muestra** y **bloquea los envíos** hasta que se instale la correcta. `wacon doctor` lo marca como fallo. Lo mismo ocurre si el perfil tiene un error, por ejemplo una hora mal escrita: un límite que no se entiende no deja enviar a cualquier hora.
- Los cambios se aplican en el siguiente `prepare_reply` o envío, sin reiniciar el daemon. `wacon init` actualiza las estadísticas de estilo pero conserva el perfil, los límites y la voz escrita a mano.

Qué se impone y qué no: los **límites** (horario, longitud, ritmo) y el bloqueo por persona ajena o inválida los aplica el daemon en cada envío, venga de MCP, de la CLI o de la API, y un agente no puede saltárselos. El **nombre, tono e instrucciones** son texto que el agente recibe y debe seguir; Wacon no comprueba que lo haga. Si `activeHours` no lleva `timezone`, se usa la zona del contenedor, que en la imagen oficial es UTC: pon siempre la zona.

Si el tenant está parado, `persona` guarda la copia en `tenants/<id>/persona.md` y la instala en el siguiente `start`. Si el contenedor la rechaza, el comando falla y no se guarda nada.

Una instalación personal (sin Docker) usa el mismo archivo: `~/.wacon/persona.md` sin `tenant:` sigue siendo la persona global de siempre, y `wacon persona --import archivo.md` instala una con perfil y límites.

## 3. Conectar un agente al tenant

Cada tenant publica su daemon en `127.0.0.1:<puerto>` del servidor. El agente necesita la URL y el token:

```bash
deploy/wacon-tenant status ana      # muestra el puerto
deploy/wacon-tenant token ana       # imprime el token de la API
```

- MCP por HTTP: `http://127.0.0.1:<puerto>/mcp`, con la cabecera `Authorization: Bearer <token>`.
- La CLI de Wacon funciona dentro del contenedor: `docker exec wacon-ana wacon status`.

**Ojo:** el token se genera de nuevo cada vez que el daemon arranca (reinicio, actualización o caída). Después de un reinicio, vuelve a leerlo con `token`.

## 4. Escalar de 1 a N

Repetir el paso 2 con otro id. No hay nada más que hacer:

```bash
for id in ana beto carla; do deploy/wacon-tenant create "$id"; done
deploy/wacon-tenant status
```

```
TENANT                   PUERTO ESTADO     SALUD
ana                      18000  running    healthy
beto                     18001  running    healthy
carla                    18002  running    healthy
```

Cosas a tener en cuenta al crecer:

- **Memoria.** Cada tenant tiene un tope de 512 MB por defecto. El tope no es lo que consume: mira el consumo real con `docker stats` y ajusta. Una cuenta con mucho historial consume más mientras se sincroniza. Como regla para planificar, suma los topes y deja margen para el sistema.
- **Puertos.** Mil tenants ocupan del 18000 al 18999. Cambia el punto de partida con `WACON_PORT_BASE`.
- **Varios servidores.** Cada servidor tiene su copia del repositorio y su propia carpeta `tenants/`. Un tenant vive en un solo servidor a la vez. Lleva fuera de Wacon el registro de qué tenant está en qué servidor (una hoja o tu panel de control bastan).
- **Mover un tenant de servidor**: pararlo, copiar su volumen (ver *Copias de seguridad*), crearlo en el otro servidor con el mismo id y `--no-start`, restaurar el volumen y arrancarlo. No lo arranques nunca en dos servidores a la vez con la misma sesión.

### Límites por tenant

`create` copia estos valores al `tenant.env`. Puedes fijarlos para un tenant concreto al crearlo (`WACON_MEMORY=1g deploy/wacon-tenant create ana`) o editarlos después en su `tenant.env` y aplicar con `deploy/wacon-tenant start ana`.

| Variable | Por defecto | Qué limita |
| --- | --- | --- |
| `WACON_CPUS` | `0.5` | Medio núcleo de CPU como máximo. |
| `WACON_MEMORY` | `512m` | Memoria (sin swap extra). Si se pasa, el kernel mata el proceso y Docker lo reinicia. El índice de vectores de `recall()` ocupa ~1 KiB por mensaje con texto (+142 MB de RSS con 100 000 mensajes, menos de lo que retenía la búsqueda sin índice; ver [INDICE-VECTORES.md](INDICE-VECTORES.md)). `WACON_VECTOR_INDEX=0` lo apaga. |
| `WACON_PIDS` | `256` | Procesos e hilos. |
| `WACON_TMP_SIZE` | `256m` | `/tmp` en memoria, donde se preparan los archivos multimedia. |
| `WACON_LOG_SIZE` | `10m` | Tamaño de cada archivo de log (se guardan 3). |
| `WACON_BIND_ADDR` | `127.0.0.1` | En qué interfaz del servidor se publica el puerto. |
| `WACON_IMAGE` | `wacon:local` | Qué imagen usa el tenant. |
| `WACON_HEALTH_INTERVAL` | `30s` | Cada cuánto se comprueba la salud. |

El sistema de archivos del contenedor es de solo lectura. Lo único escribible es el volumen `/data` y `/tmp`.

**El disco del volumen no tiene tope.** El driver de volúmenes por defecto de Docker no permite limitar su tamaño. `deploy/wacon-tenant status <id>` muestra cuánto ocupa cada tenant. Si necesitas un tope duro, pon los volúmenes en un sistema de archivos con cuotas (por ejemplo XFS con cuotas de proyecto) o en un disco aparte. Las bases SQLite crecen con el historial: vigílalas.

## Qué significa "sano"

Docker ejecuta `deploy/healthcheck.mjs` dentro del contenedor, que pregunta al daemon por `/health`. El tenant está **sano** cuando:

- el daemon responde en menos de 4 segundos (si está caído o bloqueado, no responde);
- SQLite acepta una escritura (detecta disco lleno, volumen de solo lectura o base dañada);
- la cola de ingesta no está atascada (hay mensajes pendientes y no se escribe nada desde hace más de 2 minutos);
- las credenciales de WhatsApp se pueden guardar (si no, la sesión se perdería en el próximo reinicio).

Un tenant que espera su QR, o cuya sesión se cerró desde el teléfono, **sigue sano**: el daemon funciona y reiniciarlo no arreglaría nada. En esos casos el informe marca `"needsLink": true`, y hace falta que la persona vuelva a escanear el QR con `login`. Ver el informe completo:

```bash
deploy/wacon-tenant status ana
# salud: {"ok":true,"healthy":true,"problems":[],"state":"connected","needsLink":false,...}
```

`/health` es público (no pide token) porque no muestra mensajes ni datos de la cuenta, solo si el daemon funciona.

### Reinicio automático

- Si el daemon **se cae** (error, falta de memoria, `kill`), Docker lo arranca de nuevo solo (`restart: unless-stopped`). También arranca los tenants cuando arranca el servidor.
- Si el daemon **sigue vivo pero no está sano**, Docker lo marca como `unhealthy` pero **no** lo reinicia: Docker Engine sin Swarm no reinicia por salud. Vigila la columna SALUD de `status` (o `docker ps --filter health=unhealthy`) y reinicia con `deploy/wacon-tenant restart <id>` cuando haga falta.

## Quién custodia qué

| Dato | Dónde está | Quién puede verlo |
| --- | --- | --- |
| Credenciales de WhatsApp (la sesión vinculada) | `/data/auth` en el volumen `wacon-<id>_data` | Ese tenant y quien tenga acceso root al servidor. |
| Mensajes, contactos, memoria (SQLite) | `/data/wacon.db` en el mismo volumen | Igual. |
| Token de la API | `/data/daemon.json` (cambia en cada arranque) | Igual; se lo das al agente del usuario. |
| Configuración del tenant | `tenants/<id>/tenant.env` en el servidor | Operador. No contiene secretos. |

**Las credenciales de un tenant equivalen a su cuenta de WhatsApp:** quien tenga una copia de `/data/auth` puede leer y enviar mensajes como esa persona. Trata los volúmenes y sus copias de seguridad como datos sensibles: cifra las copias y limita quién entra al servidor. Si un usuario se va, `delete` borra su sesión y sus datos de ese servidor; las copias de seguridad que hayas hecho hay que borrarlas aparte. La persona también puede cerrar la sesión desde su teléfono (Dispositivos vinculados) en cualquier momento.

## Aislamiento: qué protege y qué no

Entre tenants están separados:

- el proceso y la memoria (un contenedor cada uno, con sus límites);
- los datos (un volumen por tenant: uno no puede leer los archivos de otro);
- la red (cada tenant es un proyecto Compose con su propia red: un contenedor no alcanza a otro ni por nombre ni por IP);
- el acceso a la API (cada tenant tiene su token; el de uno no abre otro);
- la persona y sus límites (cada tenant aplica solo la suya; una persona vinculada a otro tenant se rechaza y bloquea los envíos, ver *Persona de cada tenant*);
- el ciclo de vida (parar, reiniciar o borrar uno no toca a los demás).

No protege:

- **frente al operador:** quien es root en el servidor puede leer todos los volúmenes;
- **frente a fallos del servidor:** todos los tenants de un servidor comparten kernel, disco y red. Si el servidor cae, caen todos los suyos;
- **frente a WhatsApp:** todos los tenants de un servidor salen a Internet con la misma IP. Wacon usa Baileys, un cliente no oficial; muchas cuentas desde la misma IP pueden llamar la atención de WhatsApp. Repartir tenants entre servidores reduce ese riesgo, pero no lo elimina.

## Exponer un tenant fuera del servidor

Por defecto el puerto solo escucha en `127.0.0.1`. El daemon exige token en `/rpc` y `/mcp`, pero no cifra el tráfico. Si un agente se conecta desde otra máquina, pon delante un proxy inverso con TLS (Caddy, nginx, Traefik) que apunte a `127.0.0.1:<puerto>`. Publicar el puerto directamente en una IP pública (`WACON_BIND_ADDR=0.0.0.0`) deja el token viajando en claro: no lo hagas.

## Operación básica

```bash
deploy/wacon-tenant list                 # ids registrados
deploy/wacon-tenant status               # estado y salud de todos
deploy/wacon-tenant status ana           # detalle: salud del daemon y disco usado
deploy/wacon-tenant logs ana             # log del daemon en vivo
deploy/wacon-tenant persona ana [f.md]   # ver la persona, o instalar otra
deploy/wacon-tenant stop ana             # parar (conserva sesión y datos)
deploy/wacon-tenant start ana            # arrancar, o aplicar cambios de tenant.env
deploy/wacon-tenant restart ana
deploy/wacon-tenant delete ana --yes     # borrar contenedor, volumen y registro
```

### Actualizar Wacon

```bash
git pull
docker build -t wacon:local .
deploy/wacon-tenant start ana            # recrea el contenedor con la imagen nueva
```

El volumen se conserva: la sesión y los datos siguen ahí. Para probar una versión con unos pocos tenants antes de pasarla a todos, construye otra etiqueta (`docker build -t wacon:0.5.0 .`), cambia `WACON_IMAGE` en el `tenant.env` de esos tenants y aplica con `start`.

### Copias de seguridad

Para tener una copia consistente de SQLite, para el tenant antes de copiar su volumen:

```bash
deploy/wacon-tenant stop ana
docker run --rm -u 0 --entrypoint tar -v wacon-ana_data:/data -v "$PWD":/backup wacon:local czf /backup/ana.tgz -C /data .
deploy/wacon-tenant start ana
```

Para restaurar (por ejemplo en otro servidor), crea el tenant, arráncalo y páralo una vez para que exista su volumen, vacíalo y descomprime la copia:

```bash
deploy/wacon-tenant create ana --no-start
deploy/wacon-tenant start ana && deploy/wacon-tenant stop ana
docker run --rm -u 0 --entrypoint sh -v wacon-ana_data:/data -v "$PWD":/backup wacon:local \
  -c 'find /data -mindepth 1 -delete && tar xzf /backup/ana.tgz -C /data && chown -R node:node /data'
deploy/wacon-tenant start ana
```

Vaciar antes es importante: restos de una base vacía mezclados con la copia pueden dañarla.

La copia contiene las credenciales de WhatsApp: guárdala cifrada.

## Comprobar que todo funciona

`deploy/e2e-tenants.sh` crea dos tenants de prueba sin sesión y comprueba, con Docker real: que arrancan sanos, que los límites se aplican, que volúmenes, datos, tokens y redes están separados, que cada tenant aplica su propia persona con sus límites (horario, longitud) y rechaza la del otro, que los datos sobreviven a destruir el contenedor, que Docker reinicia un daemon que muere, que un daemon congelado pasa a `unhealthy` y que borrar un tenant no afecta al otro. Lo ejecuta el workflow `Tenant packaging` en cada pull request. Para correrlo en tu servidor (necesita `jq`):

```bash
docker build -t wacon:e2e . && WACON_IMAGE=wacon:e2e deploy/e2e-tenants.sh
```
