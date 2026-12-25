# Índice de vectores en memoria para `recall()` (2026-12-25)

Lleva a producción la variante **N1** de
[EXPERIMENTO-RUST.md](EXPERIMENTO-RUST.md). Allí quedó medido que la etapa
semántica de `recall()` releía de SQLite todos los vectores del alcance en
cada consulta (el 58,8 % del tiempo a 100k mensajes). Ahora el `Store` los
sirve desde un índice en memoria, uno por base de datos. Lo usan la tool
`recall` y `prepare_reply`. JS puro: sin dependencias, sin nativos y sin
cambiar el esquema de la base.

## Qué hace

- **`src/memory/vector-index.ts`**: una matriz `Float32Array` contigua
  (n × 256), con el rowid y un id de chat interno por fila. El top-k usa un
  montículo de 150. Aplica el mismo `cosine()` de producción sobre los mismos
  float32, así que las similitudes son idénticas bit a bit. El orden es
  (similitud desc, rowid asc), que es exactamente lo que daban el recorrido de
  SQLite en orden de rowid y el `sort` estable. Borrar mueve la última fila al
  hueco, por eso el desempate usa el rowid y no la posición.
- **`Store.semanticCandidates()`**: la etapa semántica que llama `recall()`.
  `scanTopK()` es la implementación anterior, sin cambios: es el respaldo con
  el índice apagado y la referencia contra la que se prueba el índice.

### Carga perezosa

El índice se construye en la **primera consulta semántica**. Hasta entonces
no hay índice, triggers ni memoria extra. Un proceso que nunca llama a
`recall()` no paga nada. En producción solo el daemon abre la base (la CLI y
el MCP le hablan por HTTP), así que se carga una vez por vida del daemon y por
tenant.

### Nunca obsoleto

| Vía de mutación | Cómo llega al índice | Prueba (`tests/vector-index.test.ts`) |
|---|---|---|
| `insertMessage` / `insertMessages` | triggers TEMP `AFTER INSERT/UPDATE/DELETE` sobre `message_vectors` que llaman a una función SQL registrada en esta conexión (`wacon_vec_put` / `wacon_vec_del`) | insert, lote en una transacción |
| reparación (un mensaje vacío que luego trae texto) | igual (`INSERT OR REPLACE`) | repair |
| `deleteMessages` (mensajes y chat vaciado) | igual | delete |
| `backfillVectors` al arrancar el daemon | igual | backfill |
| SQL crudo sobre `store.db` (`UPDATE`, `DELETE`, `INSERT OR REPLACE`) | igual: el trigger no distingue quién escribe | raw SQL |
| transacción revertida, savepoint interno revertido, sentencia de varias filas que falla a medias | `Database.onFailure`: si el índice recibió cambios aún no confirmados, se descarta y la siguiente consulta lo recarga | rollback, failed autocommit write |
| **otra conexión** sobre la misma base | `PRAGMA data_version` cambia cuando otra conexión confirma escrituras. Se lee en cada consulta y, si cambió, el índice se recarga entero | another connection |
| **otro proceso del sistema operativo** | igual (`data_version`) | another OS process (un `node` hijo escribe con `node:sqlite` a pelo) |

Los triggers son `TEMP`: viven solo en la conexión del daemon y no se escriben
en el archivo. Una base abierta por otra versión de Wacon no los ve.

**Aislamiento por tenant:** el índice es un campo de la instancia de `Store`,
no hay caché global por ruta. Cada `Store` solo carga su propia base
(prueba: dos bases con el mismo chat y contenido distinto nunca se mezclan).

Cada mecanismo tiene una prueba que lo rompe. Saboteé a propósito el código
(2026-12-25) y estos son los fallos que provocó:

| Sabotaje | Pruebas que fallan |
|---|---|
| triggers sin efecto | 6 |
| sin comprobar `data_version` | 2 (otra conexión, otro proceso) |
| sin descartar el índice tras un fallo | 1 (rollback) |
| desempate por posición en vez de rowid | 7 (incluida la equivalencia en el banco) |

En `main` el archivo de pruebas no pasa: `semanticCandidates` y
`vectorIndexStats` no existen.

### Interruptor

`WACON_VECTOR_INDEX=0` (o `off`, `false`, `no`) apaga el índice:
`recall()` vuelve a leer SQLite en cada consulta, con el código anterior.
Existe también `new Store(path, { vectorIndex: false })`. Ambas vías tienen
prueba. No hay límite de filas. A cualquier tamaño, el índice usa menos
memoria que el recorrido que sustituye (ver la tabla de memoria), así que un
tope solo empeoraría las cosas. Quien quiera la memoria a cero entre consultas
tiene el interruptor.

## Medido (2026-12-25, esta VM: 1,5 CPU, Node 24.22.1)

`experiments/vector-index/bench.test.ts` (fuera del paquete; se salta en
`npm test`). Misma metodología que EXPERIMENTO-RUST.md: banco
`tests/fixtures/rag-bank.ts` recortado a exactamente 10 000 y 100 000 mensajes
(9 692 y 97 127 vectores), en disco, y las 100 consultas del banco con su
alcance real. Se hace 1 pasada de calentamiento y 5 medidas (500 muestras por
variante) de **`recall()` completo de producción**. «Antes» es el mismo
proceso con `vectorIndex: false`, que ejecuta el código de `main`.

| | top-10 = antes | top-150 bit a bit | `recall()` p50 / p95 ms antes | después | razón p50 / p95 |
|---|---|---|---|---|---|
| 10 000 | 100/100 | 100/100 | 39,81 / 85,46 | **6,83 / 13,48** | 0,172 / 0,158 |
| · globales | | | 47,50 / 88,68 | 8,81 / 14,20 | |
| · de un chat | | | 14,03 / 18,65 | 5,66 / 8,59 | |
| 100 000 | 100/100 | 100/100 | 521,08 / 713,60 | **45,78 / 99,17** | 0,088 / 0,139 |
| · globales | | | 655,13 / 733,64 | 62,08 / 104,85 | |
| · de un chat | | | 135,29 / 252,27 | 32,15 / 53,17 | |

**Frente a N1:** el experimento midió un p95 de `recall()` a 100k de
733 → 101 ms con N1. En producción sale 714 → 99 ms. La ganancia es la de N1,
sin pérdida por la sincronización.

### Memoria y carga a 100k

Medido con `VINDEX_MEM=off|on`: un proceso nuevo por variante, RSS tras 3 GC
forzados, primero una consulta global y después 20 más.

| | primera consulta global (con carga) | RSS añadido tras la 1.ª | tras 21 consultas | de él, `ArrayBuffer` |
|---|---|---|---|---|
| sin índice | 1 667 ms | +232,0 MB | **+410,6 MB** | 0 |
| con índice | **916 ms** | +141,2 MB | **+142,5 MB** | 102 MB |

La huella del índice es de 1 036 B por vector (1 KiB de floats + rowid + chat)
más un 6 % de holgura de capacidad: 102 MB en arrays para 97 127 vectores (`Store.vectorIndexStats().bytes`). Usa
**menos** memoria que el recorrido anterior, que deja retenidos cientos de MB
tras releer los blobs. Aviso para el empaquetado multi-tenant: con el límite
por defecto de 512 MB por contenedor (`WACON_MEMORY`, docs/DEPLOYMENT.md), un
historial de 100k cabe con margen, y lo hace mejor que antes.

La carga en frío dentro del banco de latencia fue de 497 ms a 10k y 695 ms a
100k. En una primera ejecución, con dos `Store` y unos 450 MB libres en la VM,
llegó a 6,3 s a 100k por presión de memoria. Las cifras válidas son las del
proceso aislado.

### Coste en la ingesta

Con el índice cargado, cada vector insertado pasa también por el trigger y la
función JS:

- 10k en `:memory:`, 3 000 mensajes × 6 repeticiones: mediana de 265 ms sin
  índice cargado frente a 321 ms con índice (**+21 %**, unos 19 µs por
  mensaje).
- 100k en disco, 1 000 mensajes × 3 repeticiones en el mismo proceso:
  291–300 ms frente a 295–331 ms (**+5–10 %**). En el banco, una sola medida en
  frío sobre una base recién creada dio 226 frente a 550 ms.
- Con el índice sin cargar (el caso de un daemon que aún no ha recibido
  ningún `recall`) no hay coste: los triggers no existen.

La ingesta es trabajo en segundo plano. El coste se acepta a cambio de
`recall()`, que es interactivo.

## Límites (honestos)

- **Escrituras de otra conexión: recarga completa** (~0,7–0,9 s a 100k), no
  incremental. En el despliegue real no hay otro escritor: el daemon es el
  único proceso que abre la base, y `doctor --offline` la abre en solo lectura.
  Si apareciera uno, cada consulta tras una escritura suya pagaría esa recarga.
  El resultado sigue siendo correcto; solo es más lento.
- **Descartes de más:** si falla una sentencia después de una escritura propia
  en autocommit y antes de la siguiente consulta semántica, el índice se
  descarta aunque esa escritura ya estuviera en disco. Cuesta una recarga y
  nunca da resultados incorrectos.
- **Banco sintético y una sola máquina**, igual que en EXPERIMENTO-RUST.md §6.
  Las cifras absolutas no valen para otra máquina. Windows y macOS solo los
  cubre la suite en CI (la matriz `ubuntu`/`windows` × Node 22/24/26). El banco
  solo se midió aquí.
- **Episodios:** los resúmenes de episodios se siguen leyendo de SQLite en cada
  consulta. Son pocos y su coste fue del 0,0 % en el perfil.

## Reproducir

```bash
VINDEX_BENCH=1 npx vitest run experiments/vector-index/bench.test.ts       # ~8 min; crea bank-*.db
for v in off on; do VINDEX_BENCH=1 VINDEX_MEM=$v npx vitest run experiments/vector-index/bench.test.ts; done
npx vitest run tests/vector-index.test.ts                                  # equivalencia + invalidación
```

Los informes van a `~/workspace/vindex-bench/` (`latency.md`/`.json`,
`mem.jsonl`), o a otra carpeta con `VINDEX_DIR`. Las bases de 100k ocupan unos
150 MB y quedan fuera del repo.
