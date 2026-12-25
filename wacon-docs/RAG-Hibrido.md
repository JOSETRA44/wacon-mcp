---
tags: [wacon, memoria, rag]
---

# RAG Híbrido

`recall_context` combina señales sobre el historial completo, fusionadas con **Reciprocal Rank Fusion** (RRF, k=10). Los parámetros viven en `RecallTuning` (`memory/recall.ts`) y se eligieron midiendo contra un banco con verdad conocida: ver `docs/EXPERIMENTO-RAG.md` (2026-12-24).

1. **Keyword (BM25)** — FTS5 de SQLite con `unicode61 remove_diacritics 2`; basta con que aparezca un término (OR) y los candidatos se ordenan por BM25. Antes del 2026-12-24 se exigían todos los términos (AND) y se ordenaba por fecha, así que las `situation` largas de `prepare_reply` casi nunca tenían candidatos de palabras clave.
2. **Semántica** — vectores locales de 256 dims (ver abajo). Umbral coseno 0.08.
3. **Recencia** — ranking por timestamp sobre la unión. Hoy tiene peso 0: con 0.5 perdía más de lo que ganaba en el banco, también en las consultas temporales. Sigue disponible como parámetro.

Además, los resúmenes de [[Episodios]] se buscan semánticamente (umbral 0.12) y se devuelven aparte: memoria consolidada junto a mensajes crudos.

## El vectorizador (`memory/vectorizer.ts`)

> [!important] Cero dependencias, cero modelos
> Feature hashing (FNV-1a) sobre **unigramas de palabra (peso 2) + trigramas de carácter (peso 1)**, con signo por bit de hash, L2-normalizado. 256 floats = 1 KB/mensaje.

Por qué funciona para chat informal en español:

- Los trigramas de carácter absorben typos, jerga y tildes omitidas: "q onda cmo estas" ≈ "qué onda cómo estás" (test lo verifica).
- Normalización NFD + strip de acentos ⇒ "qué"="que" con coseno 1.0.
- Las palabras (peso doble) conservan la señal temática.

Los vectores se guardan en `message_vectors`: se indexan uno a uno en `insertMessage`, y `backfillVectors()` (idempotente) completa los que falten al arrancar el daemon. Desde el 2026-12-25, `recall()` no relee esos vectores de SQLite en cada consulta. Los sirve un **índice en memoria por base** (`memory/vector-index.ts`, `Store.semanticCandidates`), con carga perezosa y sincronizado por triggers TEMP y `PRAGMA data_version`. Da los mismos resultados bit a bit. Se apaga con `WACON_VECTOR_INDEX=0`. Ver `docs/INDICE-VECTORES.md`.

Costo medido (2026-12-25, VM de 1,5 CPU, `recall()` completo):

| Mensajes | p95 antes | p95 después |
|---|---|---|
| 10k | 85 ms | 13 ms |
| 100k | 714 ms | 99 ms |

El índice ocupa unos 1 036 B por vector (+142 MB de RSS a 100k, menos que los +410 MB que retenía el recorrido anterior).

## Límites conocidos y camino de evolución

- No captura sinonimia profunda ("coche"≠"auto" salvo contexto compartido). Si algún día duele: la interfaz `Store.vectorCandidates` permite enchufar sqlite-vec + un modelo de embeddings real sin tocar los tools.
- Escala: el top-k sigue siendo exacto (recorre todo el índice en memoria). A 100k da ~100 ms de p95; mucho más allá haría falta un índice ANN o el núcleo WASM de `docs/EXPERIMENTO-RUST.md`.

Relacionado: [[Sistema-de-Memoria]], [[Episodios]]
