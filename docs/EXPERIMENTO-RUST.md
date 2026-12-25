# Experimento: ¿Rust en el camino caliente de Wacon? (2026-12-24)

Pregunta: ¿conviene escribir en Rust la parte de Wacon que más tiempo consume,
sin romper Windows ni la instalación sin nativos? Baileys y el protocolo de
WhatsApp quedan fuera: no se tocan. Se adopta Rust solo si gana con datos,
según una regla sellada antes de medir.

**Veredicto (§4): no se adopta Rust.** El camino caliente es la etapa
semántica de `recall()`. La mayor parte de su coste no es cálculo: es releer
los vectores de SQLite en cada consulta. Con esos vectores en memoria, Node
solo ya baja el p95 de `recall()` a 100k mensajes de 733 a 101 ms. Las
variantes Rust selladas no ganan lo suficiente con la misma salida, o cambian
el top-10. Una variante WASM añadida después de sellar pasa los criterios
1–5 (69 ms de p95) pero queda pendiente de CI en Windows: es la candidata para
un experimento futuro, y solo como `.wasm`.

> **Actualización 2026-12-25: N1 está en producción.** El índice en memoria
> (§5.1) se implementó en `src/` con salida idéntica (top-10 100/100 y top-150
> bit a bit a 10k y 100k). En el banco reproducible de producción, el p95 de
> `recall()` completo pasa de 85,5 a 13,5 ms a 10k y de 713,6 a **99,2 ms** a
> 100k, con +142,5 MB de RSS a 100k frente a +410,6 MB sin índice. Diseño,
> invalidación, cifras y límites: [INDICE-VECTORES.md](INDICE-VECTORES.md).

Todo el código del experimento vive en `experiments/rust-recall/`, fuera del
paquete publicado (`files` en `package.json` solo incluye `dist`, `assets`,
`skills`, `scripts/postinstall.mjs`, README y LICENSE). No se tocó código de
`src/`.

## 0. ¿Cuál es el camino caliente? (medido antes de sellar la regla)

Candidatos: `recall()` (lo usan la tool `recall` y `prepare_reply` en cada
respuesta asistida, es interactivo) y la ingesta (vectorizar + insertar cada
mensaje, en segundo plano durante la sincronización).

`experiments/rust-recall/bench/phases.test.ts` construye el banco de
`tests/fixtures/rag-bank.ts` recortado a exactamente 10 000 y 100 000 mensajes,
en una base SQLite en disco, y mide:

- `recall()` de producción, 100 consultas del banco × 3 pasadas (proceso
  caliente);
- cada fase por separado, con una copia instrumentada de `recall()` que la
  prueba exige **idéntica** a `recall()` (mismos 10 ids en el mismo orden en
  las 100 consultas) antes de dar por buenos sus tiempos;
- la ingesta completa (`insertMessages`) y, aparte, solo `vectorize()`.

Resultados (esta VM: 1,5 CPU, Node 24.22.1):

| | 10 000 mensajes | 100 000 mensajes |
|---|---|---|
| SQLite en disco | 15 836 KiB | 156 008 KiB |
| `recall()` p50 / p95 | 30,6 / 56,1 ms | **474,3 / 632,8 ms** |
| · consultas globales p50 / p95 | 37,8 / 72,6 ms | 556,7 / 647,7 ms |
| · consultas de un chat p50 / p95 | 12,4 / 28,0 ms | 121,2 / 225,7 ms |
| ingesta total | 1 020 ms | 21 725 ms |
| · de ella, solo `vectorize()` | 78 ms (7,6 %) | 632 ms (2,9 %) |

Reparto de `recall()` por fase (mediana; % sobre la suma de medianas):

| Fase | 10k p50 | 10k % | 100k p50 | 100k p95 | 100k % |
|---|---|---|---|---|---|
| vectorizar la consulta | 0,05 ms | 0,2 % | 0,08 ms | 0,15 ms | 0,0 % |
| FTS5 (`searchMessages`) | 3,93 ms | 11,8 % | 25,57 ms | 60,92 ms | 4,8 % |
| **leer vectores de SQLite** (`vectorCandidates`) | 19,91 ms | 59,8 % | **312,39 ms** | 452,82 ms | **58,8 %** |
| **coseno + top-150** | 8,10 ms | 24,3 % | **191,49 ms** | 236,59 ms | **36,0 %** |
| hidratar filas (`messagesByRowids`) | 0,75 ms | 2,3 % | 1,40 ms | 7,97 ms | 0,3 % |
| fusión RRF | 0,50 ms | 1,5 % | 0,59 ms | 0,99 ms | 0,1 % |
| episodios | 0,06 ms | 0,2 % | 0,09 ms | 0,22 ms | 0,0 % |

**Conclusión:** el camino caliente es la **etapa semántica de `recall()`**
(leer todos los vectores + coseno + top-k): el 84 % del tiempo a 10k y el
95 % a 100k, donde pasa de medio segundo por consulta. En cada consulta se
leen de SQLite y se recorren *todos* los vectores del alcance (100 000 × 1 KiB
= 100 MB a 100k). La ingesta **no** es candidata: `vectorize()` es el 3–8 %
de ella. El resto es SQLite insertando filas, FTS5 y triggers, que Rust no
acelera desde Node. Además es trabajo en segundo plano.

Observación que condiciona el diseño del experimento: más de la mitad del
tiempo **no es cálculo**. Es releer de SQLite, en cada consulta, unos vectores
que no han cambiado. Ningún lenguaje lo arregla manteniendo esa arquitectura.
La solución es tenerlos en memoria. Por eso la comparación justa no es «Rust
frente a lo de hoy», sino **Rust frente a Node con la misma arquitectura**
(índice en memoria y el mismo algoritmo de top-k). Si no, se le atribuiría a
Rust una ganancia que viene de la caché.

## 1. Regla sellada (escrita antes de medir ninguna variante)

### Variantes

Todas resuelven el mismo contrato: **entrada** = vector de consulta (lo
calcula `vectorize()` de JS en todas, 0,08 ms) + vectores del alcance (todo
el historial o un chat); **salida** = hasta 150 pares (rowid, similitud) con
similitud > 0,08, en orden (similitud desc, rowid asc). Es exactamente lo que
`recall()` produce hoy con `sort` estable sobre filas en orden de rowid más
`slice(0, 150)`. El resto de `recall()` (FTS, hidratar, fusión) no cambia.

- **N0, producción:** `vectorCandidates()` desde SQLite en cada consulta +
  `cosine()` en JS + `sort` completo. Es la línea base actual.
- **N1, Node con índice en memoria:** matriz `Float32Array` contigua
  (n × 256) + `Int32Array` de chat por fila, cargadas una vez desde SQLite;
  `cosine()` idéntico al de producción (suma secuencial en f64); top-k con un
  montículo de 150. Es JS puro.
- **RW, Rust → WASM:** el mismo índice dentro de la memoria lineal de un
  `.wasm` (`wasm32-unknown-unknown`, exports crudos, sin `wasm-bindgen`), con
  el mismo montículo. Dos núcleos: **RW-exact** (suma secuencial f64, bit a bit
  igual a JS) y **RW-lanes** (8 acumuladores f32, vectorizado con `simd128`).
- **RN, Rust nativo (addon N-API):** el mismo núcleo, que lee sin copiar la
  matriz `Float32Array` de JS. También **RN-exact** y **RN-lanes**
  (x86-64 base, SSE2; sin `target-cpu=native`, que no sería portable).

El crate no tiene dependencias (`experiments/rust-recall/crate/`).

### Medición

Banco de §0 a 10 000 y 100 000 mensajes, en disco. Las 100 consultas del
banco con su alcance real (global o de un chat), **5 pasadas** con el proceso
caliente tras una de calentamiento. Se reportan p50 y p95 de:

- la **etapa semántica** sola (de vector de consulta a top-150 de rowids);
- **`recall()` completo** con esa etapa sustituida (FTS, hidratación y fusión
  de producción sin cambios).

Memoria y carga del índice: en un **proceso nuevo por variante**, RSS antes y
después de cargar el índice de 100k (tras un GC forzado), y el tiempo de esa
carga en frío desde SQLite. Instalación: archivos que añadiría al paquete y
binarios nativos que traería.

### Criterios de adopción de Rust

Una variante Rust se adopta solo si cumple **todos**. Si falla uno, no se
adopta.

1. **Misma salida.**
   a) `recall()` completo con la variante devuelve **los mismos 10 ids en el
   mismo orden** que `recall()` de producción en las 100 consultas, a 10k y a
   100k.
   b) Etapa semántica: variantes *exact*, top-150 idéntico (rowids y orden) al
   de N0. Variantes *lanes*, mismo resultado salvo permutaciones o cambios en
   el corte entre entradas cuya similitud de referencia difiere en < 1e-6.
2. **Gana de verdad en el núcleo.** A 100k, p95 de la etapa semántica
   **≤ 0,5 × p95 de N1** (al menos el doble de rápida que Node con la misma
   arquitectura).
3. **Se nota de punta a punta.** A 100k, p95 de `recall()` completo con la
   variante **≤ 0,8 × p95 de `recall()` con N1**, y **al menos 10 ms menos**
   en valor absoluto.
4. **Memoria y carga.** Aumento de RSS al cargar el índice de 100k
   ≤ 1,25 × el de N1; tiempo de carga en frío ≤ 1,25 × el de N1 + 50 ms.
5. **Cero nativos para el usuario.** En la instalación por defecto: ningún
   `.node`/`.so`/`.dll`/`.dylib`/ejecutable y ningún paquete con `os`/`cpu`.
   Igual que en el experimento `sharp`, un `.wasm` dentro del paquete **no**
   cuenta como nativo (mismos bytes en todas las plataformas, lo ejecuta V8),
   pero se marca aparte. Lo añadido al tarball debe ser ≤ 512 KiB. Una
   variante nativa (RN) solo podría entrar como `optionalDependencies` con
   respaldo automático a JS. Como exige un binario por plataforma, además
   tendría que ser **≥ 2× más rápida que la mejor RW** en el criterio 2 para
   justificar ese coste.
6. **Windows y multiplataforma.** Coste de empaquetado declarado (número de
   artefactos y de jobs de CI). Si una variante pasara 1–5, su integración
   quedaría condicionada a un CI verde en `windows-latest` con las mismas
   pruebas. Si eso no se puede ejecutar dentro de este experimento (sin push),
   se declara como límite y no se da por cumplido.

Si ninguna variante Rust pasa, **no se adopta Rust** y se documenta la tabla
medida. La comparación N1 frente a N0 se reporta como dato informativo: decide
si la caché en memoria merece su propio experimento, pero **no** forma parte
de la decisión sobre Rust.

## 2. Prototipo y toolchain

- **Crate** `experiments/rust-recall/crate/`: 1 archivo (`src/lib.rs`) y
  cero dependencias. El mismo núcleo (producto escalar + montículo top-k con
  orden total (sim desc, índice asc)) se compila a dos destinos:
  `wasm32-unknown-unknown` con `+simd128` y exports crudos (`wk_alloc`,
  `wk_topk`), y un addon N-API que declara a mano los 7 símbolos de Node que
  usa. Tiene una prueba unitaria: el montículo da lo mismo que un `sort`
  estable, con duplicados exactos y filtro por chat.
- **Artefactos** (Linux x64, rustc 1.101.0): `.wasm` de **27 113 B**
  (11 092 B con gzip -9), el mismo para todas las plataformas; addon `.node`
  de **326 096 B** (161 135 B con gzip), solo para linux-x64-gnu.
- **Toolchain: límite declarado.** Rust no estaba instalado y la vía pedida
  (GitHub Actions) exige hacer push de un workflow, cosa que este encargo
  prohíbe. Instalé un toolchain mínimo en espacio de usuario (`rustup`
  `--profile minimal` + destino wasm32, 690 MB en `~/.rustup` y `~/.cargo`;
  se quita con `rm -rf ~/.rustup ~/.cargo`). No es una compilación pesada: el
  crate compila en 0,5–0,7 s por destino (11 s la primera vez, con las pruebas).
  El borrador de CI queda en `experiments/rust-recall/ci/rust-recall.yml`,
  fuera de `.github/workflows`, y **nunca se ejecutó**.
- **Tres núcleos.** `exact` (suma secuencial f64, bit a bit igual a
  `cosine()`), `lanes` (8 acumuladores f32) y, **añadido después de ver los
  resultados de las variantes selladas**, `lanes64` (4 acumuladores f64, que
  LLVM vectoriza a f64x2 sin reasociar). Igual que los casos añadidos en el
  experimento `sharp`, `lanes64` se evalúa con los mismos criterios pero se
  marca aparte. También añadí su **gemela JS** (`cosineLanes64`, mismas
  operaciones en el mismo orden) para separar «Rust» de «otro orden de suma».

## 3. Resultados (2026-12-24, esta VM: 1,5 CPU, Node 24.22.1)

`experiments/rust-recall/bench/compare.test.ts`: 100 consultas del banco con
su alcance real, 1 pasada de calentamiento + 5 medidas (500 muestras por
variante). El criterio 1 se comprueba en las 100 consultas antes de medir.
Cada criterio se calcula contra el N1 de **la misma sesión**.

### 10 000 mensajes (todas las variantes en una sesión)

| Variante | top-10 = producción | top-150 semántico | etapa p50 / p95 ms | `recall()` p50 / p95 ms |
|---|---|---|---|---|
| N0 producción | 100/100 | idéntico | 39,25 / 68,60 | 40,86 / 78,96 |
| N1 Node + índice | 100/100 | idéntico | 3,98 / 4,54 | 7,04 / 14,08 |
| RN-exact | 100/100 | idéntico | 2,88 / 3,39 | 6,02 / 12,31 |
| RW-exact | 100/100 | idéntico | 3,13 / 3,58 | 6,26 / 13,07 |
| RN-lanes | **99/100** | ok (Δ ≤ 6,2e-8) | 0,45 / 0,65 | 4,97 / 10,01 |
| RW-lanes | **99/100** | ok (Δ ≤ 6,2e-8) | 0,56 / 0,76 | 5,12 / 10,09 |
| *RN-lanes64* | 100/100 | ok (99 bit a bit, Δ ≤ 1,1e-16) | 1,10 / 1,31 | 5,43 / 10,97 |
| *RW-lanes64* | 100/100 | ok (99 bit a bit, Δ ≤ 1,1e-16) | 1,11 / 1,36 | 5,42 / 11,28 |
| *N1-lanes64 (gemela JS, proceso propio)* | 100/100 | ok (99 bit a bit, Δ ≤ 1,1e-16) | 12,43 / 13,54 | 14,13 / 22,94 |

### 100 000 mensajes

| Sesión | Variante | top-10 = producción | etapa p50 / p95 ms | `recall()` p50 / p95 ms |
|---|---|---|---|---|
| 1 | N0 producción | 100/100 | 522,69 / 692,30 | 575,69 / 733,31 |
| 1 | **N1 Node + índice** | 100/100 | 40,35 / **44,60** | 47,40 / **100,96** |
| 1 | RN-exact | 100/100 | 30,27 / 34,75 | 40,22 / 92,10 |
| 1 | RW-exact | 100/100 | 30,90 / 34,84 | 41,00 / 94,24 |
| 1 | RN-lanes | **97/100** | 4,32 / 5,98 | 28,09 / 63,83 |
| 1 | RW-lanes | **97/100** | 5,07 / 6,71 | 27,48 / 63,82 |
| 2 | **N1 Node + índice** | 100/100 | 38,62 / **43,32** | 46,93 / **99,54** |
| 2 | *RN-lanes64* | 100/100 | 10,56 / 13,11 | 29,00 / 69,23 |
| 2 | *RW-lanes64* | 100/100 | 10,70 / 12,73 | 29,70 / 69,37 |
| 3 | *N1-lanes64 (gemela JS)* | 100/100 | 119,26 / 126,39 | 121,63 / 179,62 |

En las variantes `exact` y en N1, el top-150 semántico es idéntico bit a bit
al de N0 en las 100 consultas. En `lanes` y `lanes64` cumple la tolerancia
del criterio 1b en las 100. Las consultas cuyo top-10 cambia con `lanes`
son `cena/temporal-1` (a 10k y a 100k), `deposito/sinonimo` y
`mariscos/sinonimo` (a 100k). Su top-150 solo se reordena entre similitudes a
menos de 1e-7, pero el nuevo rango entra en la fusión RRF y cambia el top-10.

Memoria y carga del índice de 100k (`mem.test.ts`, un proceso nuevo por
variante, RSS tras 3 GC forzados y una consulta global):

| | carga en frío desde SQLite | RSS añadido | de él, `ArrayBuffer` |
|---|---|---|---|
| N0 producción (sin índice) | 0 ms | **+234,6 MB** (retenido tras una consulta global) | 0 |
| N1 | 604 ms | +141,6 MB | 95,6 MB |
| RN | 641 ms | +140,9 MB | 95,6 MB |
| RW | 678 ms | +143,4 MB | 0,7 MB (el índice vive en la memoria del WASM) |

(Dentro de `compare.test.ts` las cargas de RN y RW llegaron a 3–5 s, porque
varias matrices de 100 MB convivían en un proceso con unos 500 MB libres.
Las cifras válidas de carga son las de esta tabla, medidas en procesos
separados.)

## 4. Veredicto según la regla

Criterios a 100k (umbral del 2 = 0,5 × N1; del 3 = 0,8 × N1 y ≥ 10 ms):

| Criterio | RN-exact | RW-exact | RN-lanes | RW-lanes | *RN-lanes64* | *RW-lanes64* |
|---|---|---|---|---|---|---|
| 1a. top-10 = producción (10k y 100k) | ✔ | ✔ | ✘ 99 y 97/100 | ✘ 99 y 97/100 | ✔ | ✔ |
| 1b. top-150 | ✔ idéntico | ✔ idéntico | ✔ | ✔ | ✔ | ✔ |
| 2. etapa p95 ≤ 0,5 × N1 | ✘ 0,78× | ✘ 0,78× | ✔ 0,13× | ✔ 0,15× | ✔ 0,30× | ✔ 0,29× |
| 3. `recall()` p95 ≤ 0,8 × N1 y ≥ 10 ms | ✘ 0,91×, −8,9 ms | ✘ 0,93×, −6,7 ms | ✔ 0,63×, −37 ms | ✔ 0,63×, −37 ms | ✔ 0,70×, −30 ms | ✔ 0,70×, −30 ms |
| 4. RSS ≤ 1,25 × N1 y carga ≤ 1,25 × N1 + 50 ms | ✔ | ✔ | ✔ | ✔ | ✔ 140,9 MB · 641 ms | ✔ 143,4 MB · 678 ms |
| 5. cero nativos, ≤ 512 KiB | ✘ `.node` por plataforma | ✔ (`.wasm` marcado) | ✘ | ✔ | ✘ y no es ≥ 2× más rápido que RW (0,97×) | ✔ 27 KB (`.wasm` marcado) |
| 6. Windows / CI verde | — | — | — | — | — | **no ejecutado** (sin push) |
| **Resultado** | **no** | **no** | **no** | **no** | **no** | **no (pendiente del 6, y añadido tras sellar)** |

**Veredicto: no se adopta Rust.** Ninguna de las cuatro variantes selladas
pasa. Las `exact`, las únicas con salida bit a bit idéntica, solo ganan un
22 % en el núcleo y un 7–9 % de punta a punta: V8 ya genera un bucle escalar
casi tan bueno como el de LLVM. Las `lanes` son rapidísimas, pero el redondeo
en f32 cambia el top-10 de 1 a 3 consultas de 100. La única que pasa los
criterios 1–5 es **RW-lanes64**, una variante añadida después de sellar y
cuyo criterio 6 (CI verde en Windows) no se pudo ejecutar sin hacer push. Por
la regla, no se da por cumplida. No se tocó código de `src/`.

Lo que el experimento sí establece:

- **El 95 % de la mejora medida no tiene nada que ver con Rust.** Tener los
  vectores en memoria (N1, JS puro) baja el p95 de `recall()` a 100k de
  **733 ms a 101 ms** (7,3×) y a 10k de 79 a 14 ms. Además usa **menos** RSS que
  producción (+142 MB frente a +235 MB que retiene N0 tras releer 100 MB de
  blobs en una consulta global). Después de eso, Rust aporta como mucho
  **30 ms** más a 100k (101 → 69 ms) y **~3 ms** a 10k (14,1 → 11,3 ms),
  imperceptibles en un historial normal.
- **La ganancia de `lanes64` es de Rust/SIMD, no del orden de suma.** La gemela
  JS con las mismas operaciones va 2,9× *más lenta* que el bucle actual
  (126 frente a 43 ms de p95 a 100k). V8 no vectoriza y ese bucle de cuatro
  acumuladores le sienta peor.
- **WASM empata con el nativo.** RW-lanes64 y RN-lanes64 quedan a menos de un
  3 % (12,7 frente a 13,1 ms de p95). El addon nativo cuesta un binario por
  plataforma y una biblioteca de importación de `node.exe` para enlazar en
  Windows, y no compra nada: si algún día entra Rust, será como `.wasm`.
- **El siguiente cuello de botella no es Rust-able.** Con el índice en memoria
  y RW-lanes64, de los 69 ms de p95 a 100k unos 57 son FTS5 (`OR` + BM25 en
  SQLite) e hidratación de filas: trabajo dentro de SQLite.

## 5. Recomendación y plan

1. **Hecho el 2026-12-25 ([INDICE-VECTORES.md](INDICE-VECTORES.md)).**
   **Primero, la caché en memoria en JS** (fuera de este experimento: necesita
   su propia regla sellada). Es el 95 % de la mejora medida, sin dependencias ni
   artefactos. Exige invalidar o actualizar el índice en
   `insertMessage`/borrados y vale para el daemon (proceso largo). Para
   procesos de un solo uso, la carga en frío (~0,6 s a 100k) se come la ganancia
   de una consulta suelta: allí conviene seguir con N0 o cargar bajo demanda.
   *Cómo quedó:* carga perezosa en la primera consulta semántica. Triggers
   TEMP con función JS para las escrituras propias, `PRAGMA data_version` para
   las de otras conexiones o procesos, y descarte del índice tras un rollback.
   En producción solo el daemon abre la base, así que los procesos de un solo
   uso no cargan nada. A 100k, p95 de 713,6 → 99,2 ms.
2. **Rust solo después, y solo como `.wasm`**, si con la caché ya puesta
   hiciera falta bajar de ~100 ms de p95 en historiales de ~100k. Plan que
   mantiene cero nativos para el usuario:
   - un job de CI (`cargo build --target wasm32-unknown-unknown`, `+simd128`)
     produce un único `.wasm` de ~27 KB que va dentro de `dist/`. Nada de
     `postinstall`, paquetes por plataforma ni campos `os`/`cpu`;
   - se carga con `WebAssembly.Module` al arrancar el daemon. Si la
     instanciación falla (Node sin SIMD de WASM, por ejemplo), se vuelve
     automáticamente al bucle JS de N1, que da el mismo top-10;
   - antes de integrarlo: nueva regla sellada que incluya `lanes64` desde el
     principio, CI verde en `ubuntu-latest` y `windows-latest` con
     `compare.test.ts` y prueba en Node 22, 24 y 26 (la matriz actual de CI);
   - coste que se acepta: Rust en la cadena de construcción de CI y un
     artefacto binario (aunque portable) dentro del paquete, que el humo de
     empaquetado (`smoke-package.mjs`) tendría que verificar.
3. **No** escribir el addon nativo (RN): empata con WASM y multiplica el
   empaquetado (el precedente de `sharp` publica 13 paquetes de plataforma
   solo para su addon).

## 6. Límites (honestos)

- **Banco sintético.** Mismo banco que `docs/EXPERIMENTO-RAG.md`, recortado a
  10k y 100k. El relleno repite frases («ok», «ya llegué»), lo que crea muchos
  empates exactos de similitud. Eso endurece el criterio 1 (los empates rotos
  de otra forma cambian el top-10), pero los mensajes reales tendrán otra
  distribución. Sin WhatsApp real, como se pidió.
- **Una sola máquina** (VM de 1,5 CPU, ~500 MB libres durante las medidas).
  Las cifras absolutas no valen para otra máquina; las razones entre variantes
  de la misma sesión son lo comparable. N1 se midió en dos sesiones a 100k
  (p95 de `recall()` 101,0 y 99,5 ms): la variación entre sesiones ronda el
  1,5 %.
- **Windows, macOS y ARM: sin medir.** Que el `.wasm` funcione igual en
  Windows es por construcción (mismos bytes, lo ejecuta V8), **no verificado**.
  El addon nativo solo se compiló para linux-x64-gnu.
- **`lanes64` se añadió tras ver los resultados.** Su paso por los criterios
  1–5 es un dato, no una adopción. Que dé el mismo top-10 en las 100 consultas
  no garantiza que lo dé siempre: con otra suma, dos similitudes a ~1e-16
  pueden cruzarse. Pasó en el banco, pero no es una propiedad demostrada.
- **La gemela JS de `lanes64`** se midió en su propio proceso para que no
  compartiera el sitio de llamada con N1 (a 10k, en la misma sesión, salió
  igual de lenta: 13,5 ms frente a 4,5 de p95). No probé otras formas de
  escribir ese bucle en JS.
- **Memoria de N0**: los +235 MB son RSS retenido tras una consulta global y 3
  GC. Lo más probable es que sea memoria del asignador y de la caché de
  páginas de SQLite que no se devuelve al sistema. No lo investigué más.

## 7. Reproducir

Ver `experiments/rust-recall/README.md` (toolchain, compilación de los dos
artefactos y los cuatro comandos del banco). Los informes de esta ejecución
quedaron en `~/workspace/rust-exp/` (fuera del repo): `phases.md`,
`compare-10k.md`, `compare-100k.md`, `final-10k.md`, `final-100k.md`,
`js64-*.md`, `mem.jsonl`.
