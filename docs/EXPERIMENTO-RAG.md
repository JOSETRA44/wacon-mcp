# Experimento: ¿se puede mejorar la recuperación local de Wacon? (2026-12-24)

`recall()` (`src/memory/recall.ts`) es la recuperación que usan la tool
`recall` y `prepare_reply` (este último, acotado al chat y con la `situation`
del agente como consulta). **Antes de este experimento** mezclaba tres listas
con Reciprocal Rank Fusion (RRF, k = 60) (lo adoptado está en §3):

- **palabras clave:** FTS5 sobre `messages_fts` (todas las palabras deben
  aparecer; candidatos ordenados por fecha, del más nuevo al más viejo);
- **"semántica":** coseno sobre vectores *hashed* de 256 dimensiones (palabras
  + trigramas de caracteres, `src/memory/vectorizer.ts`), umbral 0,08;
- **recencia:** rango por fecha sobre la unión de candidatos, con peso 0,5.

Aquí "entrenar" significa ajustar los pesos de esa mezcla contra un banco con
verdad conocida, y cambiarlos solo si los datos lo justifican.

## 1. Regla sellada (escrita antes de medir nada)

Escrita después de congelar el banco (sha256 fijado en
`tests/rag-bank.test.ts`) y **antes** de ejecutar una sola recuperación sobre
él, ni siquiera la línea base.

### Variantes declaradas

Los parámetros son los de `RecallTuning`. Línea base = producción:
`keywordWeight 1, semanticWeight 1, recencyWeight 0,5, rrfK 60,
semanticMinSim 0,08, keywordMatch "all", keywordOrder "recent"`.

Rejilla de búsqueda ("entrenamiento"):

| Parámetro | Valores |
|---|---|
| `keywordWeight` | 0, 0,5, 1, 2 |
| `semanticWeight` | 0, 0,5, 1, 2 |
| `recencyWeight` | 0, 0,1, 0,25, 0,5, 1 |
| `rrfK` | 10, 30, 60 |
| `keywordMatch` | `all`, `any` (solo C2) |
| `keywordOrder` | `recent`, `bm25` (solo C2) |

Se excluyen las combinaciones con `keywordWeight = semanticWeight = 0`.
`semanticMinSim` queda en 0,08.

- **C1, solo pesos:** la mejor combinación de pesos y `rrfK`, con FTS como
  está (`all` + `recent`). Es lo que se pidió literalmente.
- **C2, pesos + forma de la consulta FTS:** la misma rejilla × `keywordMatch`
  × `keywordOrder`. Se incluye porque, al leer el código, el comentario decía
  "BM25 order" pero el SQL ordena por fecha, y el AND implícito de FTS5 deja
  sin candidatos de palabras clave a casi cualquier `situation` larga de
  `prepare_reply`. Las dos opciones ya existen en SQLite: no añaden
  dependencias ni índices.

**Selección (solo con el split `train`).** De cada familia gana la
combinación con mayor recall@10 medio en `train`. Desempates, en este orden:
recall@5 → MRR@10 → menor distancia a la línea base
(`|Δkw| + |Δsem| + |Δrec| + |ΔK|/60 + 1 por cada opción FTS cambiada`) →
primera en el orden de enumeración. El split `test` no se mira hasta tener
elegidos C1 y C2.

**Embeddings locales.** Quedan fuera **antes** de medir porque no cumplen la
condición previa ("local, sin dependencias pesadas ni red"). La opción en Node
es `@huggingface/transformers` 4.3.2, que depende de `onnxruntime-node`
(binario nativo de cientos de MB), `onnxruntime-web` y `sharp` (la dependencia
nativa que el experimento anterior intentó quitar), y además necesita
descargar el modelo del Hub de Hugging Face (red, terceros). En esta máquina no
hay ningún modelo de embeddings en caché.

### Criterios de adopción

Un candidato reemplaza los valores por defecto solo si cumple **todos** los
criterios. Si falla uno, no se adopta.

1. **Mejora en datos no vistos.** En `test` (50 consultas):
   recall@10(C) − recall@10(base) **≥ +0,05** absoluto.
2. **Sin empeorar el top-5.** En `test`: recall@5(C) ≥ recall@5(base).
3. **Mejora repartida, no por una sola consulta.** En `test`, el número de
   consultas cuyo recall@10 sube es **estrictamente mayor** que el número cuyo
   recall@10 baja.
4. **Ninguna categoría se hunde.** En el banco completo (100 consultas), en
   cada categoría (exacta, paráfrasis, sinónimo, ruido, temporal), recall@10
   no baja más de **0,05** frente a la base (como mucho una consulta perdida
   de 20).
5. **Latencia.** Con el relleno ×8 (unos 25 000 mensajes), todas las consultas
   del banco, 3 pasadas con el proceso caliente:
   p95(C) ≤ máx(1,25 × p95(base); p95(base) + 2 ms).
6. **Huella.** Ninguna dependencia nueva, y el tamaño en disco de la base
   SQLite del banco no sube más de un 5 % frente a la base.

Si C1 y C2 pasan los dos, se adopta el de mayor recall@10 en `test`; si
empatan, C1 (el cambio más pequeño). Si ninguno pasa, se dejan los valores por
defecto como están y se documenta la tabla medida.

## 2. Banco

`tests/fixtures/rag-bank.ts`, sintético y determinista (PRNG con semilla fija y
fechas fijas):

- 7 chats inventados (amiga, mamá, jefe, casero, amigo, clínica dental, grupo
  familiar) a lo largo de 180 días, ~3 000 mensajes de relleno en español
  informal peruano ("ok", "ya llegué", "tengo que pagar la luz el viernes"…);
- 20 **temas**: cada uno es una aguja con la respuesta más 2 o 3 negativos
  duros que comparten palabras con ella sin responder lo que se pregunta (p. ej.
  "soy alérgica a los mariscos, nada de ceviche" frente a "vamos por ceviche
  el domingo?"), y 4 consultas: exacta, paráfrasis, sinónimo y con ruido;
- 10 **escenarios temporales**: un dato que cambia (la hora de una reunión que
  se mueve dos veces, el alquiler que sube, una mudanza…), con 2 consultas cada
  uno; la relevante es la última versión en 8 escenarios y la **primera** en 2
  ("la primera vez que Ana propuso ir a Máncora"), para que la recencia también
  pueda perder;
- alcance: exacta y ruido buscan en todo el historial (como la tool `recall`);
  paráfrasis y sinónimo, en el chat (como `prepare_reply`); las temporales, una
  de cada.

Total: 100 consultas, 20 por categoría y una sola respuesta relevante por
consulta. El split train/test es **por tema**: las consultas de un mismo tema
o escenario caen todas del mismo lado (10 temas + 5 escenarios en cada uno).

Métricas (`tests/fixtures/rag-eval.ts`): recall@5 y recall@10 de
`recall(..., { limit: 10 })`, y MRR@10 como dato complementario.

## 3. Resultados (2026-12-24, esta VM: 1,5 CPU, Node 24.22.1)

La rejilla evaluó 900 combinaciones sobre `train` (401 s). Elegidos:

- **C1** = `kw 1 · sem 1 · rec 0 · K 60 · FTS all/recent` (56 combinaciones
  empataban en recall@10 de train; decidieron los desempates sellados).
- **C2** = `kw 1 · sem 1 · rec 0 · K 10 · FTS any/bm25` (3 empates).

Dos ejecuciones completas dieron métricas idénticas (el banco es
determinista); la latencia varió unos ms. Tablas de la segunda ejecución:

| Variante | Split | n | recall@5 | recall@10 | MRR@10 |
|---|---|---|---|---|---|
| base | train | 50 | 0,600 | 0,700 | 0,482 |
| base | **test** | 50 | **0,540** | **0,680** | 0,464 |
| base | todo | 100 | 0,570 | 0,690 | 0,473 |
| C1 | train | 50 | 0,660 | 0,720 | 0,587 |
| C1 | **test** | 50 | **0,640** | **0,700** | 0,573 |
| C1 | todo | 100 | 0,650 | 0,710 | 0,580 |
| C2 | train | 50 | 0,700 | 0,780 | 0,620 |
| C2 | **test** | 50 | **0,780** | **0,820** | 0,636 |
| C2 | todo | 100 | 0,740 | 0,800 | 0,628 |

Por categoría (banco completo, 20 consultas cada una), recall@5 / recall@10:

| Variante | exacta | paráfrasis | sinónimo | ruido | temporal |
|---|---|---|---|---|---|
| base | 1,00 / 1,00 | 0,55 / 0,75 | 0,20 / 0,35 | 0,45 / 0,65 | 0,65 / 0,70 |
| C1 | 1,00 / 1,00 | 0,70 / 0,80 | 0,25 / 0,35 | 0,65 / 0,70 | 0,65 / 0,70 |
| C2 | 1,00 / 1,00 | 0,85 / 0,90 | 0,30 / 0,50 | 0,80 / 0,80 | 0,75 / 0,80 |

Latencia de `recall()` con el relleno ×8 (23 118 mensajes, 100 consultas × 3
pasadas, proceso caliente):

| Variante | p50 | p95 |
|---|---|---|
| base | 72,97 ms | 155,43 ms |
| C1 | 73,51 ms | 160,43 ms |
| C2 | 73,19 ms | 167,06 ms |

Huella (la misma para todas las variantes: no cambian el esquema ni las
dependencias): banco de 3 067 mensajes → SQLite de 5 028 KiB, de los que
2 961 KiB son los vectores; con el relleno ×8 (23 118 mensajes) → 36 252 KiB.

### Veredicto según la regla

| Criterio | C1 | C2 |
|---|---|---|
| 1. Δrecall@10 test ≥ +0,05 | ✘ +0,020 | ✔ +0,140 |
| 2. recall@5 test ≥ base | ✔ 0,640 vs 0,540 | ✔ 0,780 vs 0,540 |
| 3. suben > bajan (test) | ✔ 2 / 1 | ✔ 8 / 1 |
| 4. ninguna categoría baja > 0,05 | ✔ (peor Δ 0) | ✔ (peor Δ 0) |
| 5. p95 ≤ máx(1,25×base; base+2 ms) | ✔ 160 vs 155 ms | ✔ 167 vs 155 ms (límite 194) |
| 6. huella | ✔ | ✔ |
| **Resultado** | **no pasa** | **pasa** |

**Se adopta C2** como `DEFAULT_RECALL_TUNING`: recencia de 0,5 a 0, RRF k de
60 a 10, y FTS dentro de `recall()` pasa a "cualquier término" con orden BM25.
Los pesos de palabras clave y semántica se quedan en 1.
`Store.searchMessages()` mantiene sus valores por defecto (AND + más nuevo
primero), así que las tools `search_messages` y `/buscar` no cambian. Solo
cambia lo que usan `recall` y `prepare_reply`.

Qué cambió en `test` con C2: ganan `presion/ruido`, `deposito/parafrasis`,
`deposito/ruido`, `aji/parafrasis`, `aji/sinonimo`, `terma/ruido`,
`fulbito/sinonimo` y `mancora/temporal-0`. Pierde una:
`chamba/sinonimo` ("nuevo empleo de mi amiga"). En `train`, la que quedaba en
el top-5 `alquiler-monto/temporal-1` baja al top-10.

Solo con pesos (C1) no alcanza. La mejora viene sobre todo de darle candidatos
de palabras clave a las consultas largas o con ruido: con AND, una sola palabra
que falte (o una falta de ortografía) deja la lista FTS vacía, y entonces
`recall()` depende solo de los vectores hashed.

## 4. Reproducir

```bash
# integridad del banco + guardia de regresión (forman parte de la suite normal)
npx vitest run tests/rag-bank.test.ts

# experimento completo (~8 min en esta VM); el informe sale por stderr y,
# con RAG_BENCH_OUT, se guarda también en <ruta>.md junto al JSON por consulta
RAG_BENCH=1 RAG_BENCH_OUT=~/workspace/rag-bench.json npx vitest run tests/rag-bench.test.ts
```

La línea base del experimento está fijada en `BASELINE_2026_12_24`
(`tests/fixtures/rag-eval.ts`), así que el script sigue comparando contra la
mezcla anterior aunque los valores por defecto ya hayan cambiado. La guardia de
la suite exige que los valores por defecto den al menos recall@10 0,80 y
recall@5 0,74 sobre el banco, y que la base histórica reproduzca sus 0,69 y
0,57 exactos.

## 5. Límites (honestos)

- **Banco sintético ≠ mensajes reales.** Lo escribió la misma persona que
  diseñó la prueba, con un solo mensaje relevante por consulta y un relleno
  más repetitivo que un historial de verdad. Mide si un cambio ayuda en casos
  controlados, no cuánto ayudará con los chats de Rosy. No se usó ningún
  mensaje real (la instrucción era no tocar WhatsApp real), así que el cambio
  está **sin validar sobre datos reales**.
- **Muestra pequeña.** `test` tiene 50 consultas, y +0,14 son 7 consultas
  netas (8 suben y 1 baja). La regla pedía repartir la mejora y no hundir
  ninguna categoría justo por esto, pero no hay intervalo de confianza.
- **El OR deja entrar palabras vacías.** Con "cualquier término", "de", "la" o
  "el" también generan candidatos. BM25 las pesa poco y la latencia medida no
  cambió, pero parte de las victorias en "sinónimo" (p. ej.
  `aji/sinonimo`) pueden venir de solapamiento léxico parcial, no de
  sinonimia. Los sinónimos de verdad siguen siendo la categoría más floja
  (0,50).
- **Recencia a 0.** En el banco no ayudaba, ni siquiera en las temporales
  (8 de 10 escenarios piden la última versión). En el uso real,
  `prepare_reply` ya entrega aparte los 20 mensajes más recientes del chat, lo
  que cubre buena parte de esa necesidad. Aun así, una consulta vaga sobre "lo
  último" en un historial muy largo podría perder algo; el peso sigue
  disponible en `RecallTuning`.
- **Siguen fallando** (las dos variantes): `cena/temporal-*` (no se distingue
  el plan final del primero), `mudanza/temporal-1`, `fulbito/parafrasis`,
  `chamba/parafrasis` y la mayoría de los sinónimos puros.
- **Embeddings locales: no medidos**, excluidos antes de medir por las
  condiciones (ver §1).
- **Latencia absoluta.** p95 ≈ 155–167 ms con ~23 000 mensajes en esta VM,
  igual en todas las variantes. La documentación anterior estimaba «pocos ms
  por 10k mensajes»; ya está corregida. Bajarla queda fuera de este
  experimento.
