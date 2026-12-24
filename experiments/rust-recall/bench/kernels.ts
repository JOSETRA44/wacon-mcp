/**
 * Variantes de la etapa semántica de recall() para el experimento Rust
 * (docs/EXPERIMENTO-RUST.md §1). Todas cumplen el mismo contrato:
 *   (vector de consulta, chat opcional) → hasta 150 {rowid, sim} con sim > 0,08,
 *   en orden (sim desc, rowid asc).
 */
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { Store, MessageRow } from "../../../src/core/store.js";
import { DEFAULT_RECALL_TUNING } from "../../../src/memory/recall.js";
import { VECTOR_DIM, cosine, fromBlob, vectorize } from "../../../src/memory/vectorizer.js";

export const K = 150;
export const MIN_SIM = DEFAULT_RECALL_TUNING.semanticMinSim;

export interface Hit {
  rowid: number;
  sim: number;
}
export type Semantic = (q: Float32Array, chatJid?: string) => Hit[];
/** Núcleo de producto escalar: 0 = exact, 1 = lanes (f32), 2 = lanes64 (f64, añadido tras sellar). */
export type Mode = 0 | 1 | 2;

/**
 * Gemela JS del núcleo Rust `lanes64` (añadida tras sellar la regla): mismas
 * operaciones en el mismo orden (4 acumuladores f64, (a0 + a1) + (a2 + a3)),
 * así que da los mismos bits que Rust. Sirve para separar «Rust» de «otro orden
 * de suma».
 */
export function cosineLanes64(a: Float32Array, b: Float32Array): number {
  let a0 = 0, a1 = 0, a2 = 0, a3 = 0;
  for (let i = 0; i < VECTOR_DIM; i += 4) {
    a0 += a[i]! * b[i]!;
    a1 += a[i + 1]! * b[i + 1]!;
    a2 += a[i + 2]! * b[i + 2]!;
    a3 += a[i + 3]! * b[i + 3]!;
  }
  return (a0 + a1) + (a2 + a3);
}

// ── N0: producción tal cual ──────────────────────────────────────────────
export function n0(store: Store): Semantic {
  return (q, chatJid) => {
    const scored: Hit[] = [];
    for (const row of store.vectorCandidates(chatJid)) {
      const sim = cosine(q, fromBlob(row.vec));
      if (sim > MIN_SIM) scored.push({ rowid: row.rowid, sim });
    }
    scored.sort((a, b) => b.sim - a.sim);
    return scored.slice(0, K);
  };
}

// ── índice en memoria compartido por N1/RW/RN ────────────────────────────
export interface Index {
  n: number;
  rowids: Int32Array;
  chats: Int32Array;
  chatIds: Map<string, number>;
}

/** Recorre message_vectors en orden de rowid y escribe cada vector con `put`. */
export function scanVectors(store: Store, put: (i: number, vec: Uint8Array) => void): Index {
  const n = (store.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n;
  const rowids = new Int32Array(n);
  const chats = new Int32Array(n);
  const chatIds = new Map<string, number>();
  let i = 0;
  for (const r of store.db.prepare("SELECT rowid, chat_jid, vec FROM message_vectors ORDER BY rowid").iterate() as Iterable<{
    rowid: number;
    chat_jid: string;
    vec: Uint8Array;
  }>) {
    rowids[i] = r.rowid;
    let c = chatIds.get(r.chat_jid);
    if (c === undefined) chatIds.set(r.chat_jid, (c = chatIds.size));
    chats[i] = c;
    put(i, r.vec);
    i++;
  }
  return { n, rowids, chats, chatIds };
}

const chatOf = (ix: Index, chatJid?: string) => (chatJid === undefined ? -1 : (ix.chatIds.get(chatJid) ?? -2));

// ── N1: Node, índice en memoria + montículo ──────────────────────────────
export function n1(store: Store, dot: (a: Float32Array, b: Float32Array) => number = cosine): Semantic & { bytes: number } {
  let matrix = new Float32Array(0);
  const n = (store.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n;
  matrix = new Float32Array(n * VECTOR_DIM);
  const u8 = new Uint8Array(matrix.buffer);
  const ix = scanVectors(store, (i, vec) => u8.set(vec, i * VECTOR_DIM * 4));
  const sims = new Float64Array(K);
  const idxs = new Int32Array(K);
  const fn = ((q: Float32Array, chatJid?: string) => {
    const chat = chatOf(ix, chatJid);
    if (chat === -2) return [];
    // montículo cuya raíz es el peor retenido; "peor" = menor sim, o igual sim y mayor índice
    let size = 0;
    const worse = (a: number, b: number) => sims[a]! < sims[b]! || (sims[a] === sims[b] && idxs[a]! > idxs[b]!);
    const swap = (a: number, b: number) => {
      const s = sims[a]!, x = idxs[a]!;
      sims[a] = sims[b]!; idxs[a] = idxs[b]!;
      sims[b] = s; idxs[b] = x;
    };
    for (let r = 0; r < ix.n; r++) {
      if (chat >= 0 && ix.chats[r] !== chat) continue;
      const row = matrix.subarray(r * VECTOR_DIM, (r + 1) * VECTOR_DIM);
      const s = dot(q, row);
      if (!(s > MIN_SIM)) continue;
      if (size < K) {
        sims[size] = s; idxs[size] = r;
        let c = size++;
        while (c > 0) {
          const p = (c - 1) >> 1;
          if (worse(c, p)) { swap(c, p); c = p; } else break;
        }
      } else if (s > sims[0]! || (s === sims[0] && r < idxs[0]!)) {
        sims[0] = s; idxs[0] = r;
        let p = 0;
        for (;;) {
          const l = 2 * p + 1, rr = l + 1;
          let w = p;
          if (l < size && worse(l, w)) w = l;
          if (rr < size && worse(rr, w)) w = rr;
          if (w === p) break;
          swap(p, w); p = w;
        }
      }
    }
    const out: { rowid: number; sim: number; i: number }[] = [];
    for (let j = 0; j < size; j++) out.push({ rowid: ix.rowids[idxs[j]!]!, sim: sims[j]!, i: idxs[j]! });
    out.sort((a, b) => b.sim - a.sim || a.i - b.i);
    return out.map(({ rowid, sim }) => ({ rowid, sim }));
  }) as Semantic & { bytes: number };
  fn.bytes = matrix.byteLength + ix.rowids.byteLength + ix.chats.byteLength;
  return fn;
}

// ── RW: Rust → WASM, índice en la memoria lineal ─────────────────────────
export function rw(store: Store, wasmPath: string, mode: Mode): Semantic & { bytes: number } {
  const mod = new WebAssembly.Module(readFileSync(wasmPath));
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports as unknown as {
    memory: WebAssembly.Memory;
    wk_alloc(bytes: number): number;
    wk_topk(m: number, c: number, n: number, q: number, chat: number, min: number, k: number, mode: number, oi: number, os: number): number;
  };
  const n = (store.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n;
  const mPtr = ex.wk_alloc(n * VECTOR_DIM * 4);
  const cPtr = ex.wk_alloc(n * 4);
  const qPtr = ex.wk_alloc(VECTOR_DIM * 4);
  const oiPtr = ex.wk_alloc(K * 4);
  const osPtr = ex.wk_alloc(K * 8);
  let mem = new Uint8Array(ex.memory.buffer); // vistas tras el último grow
  const ix = scanVectors(store, (i, vec) => mem.set(vec, mPtr + i * VECTOR_DIM * 4));
  new Int32Array(ex.memory.buffer, cPtr, n).set(ix.chats);
  const fn = ((q: Float32Array, chatJid?: string) => {
    const chat = chatOf(ix, chatJid);
    if (chat === -2) return [];
    const buf = ex.memory.buffer;
    new Float32Array(buf, qPtr, VECTOR_DIM).set(q);
    const cnt = ex.wk_topk(mPtr, cPtr, n, qPtr, chat, MIN_SIM, K, mode, oiPtr, osPtr);
    const oi = new Uint32Array(ex.memory.buffer, oiPtr, cnt);
    const os = new Float64Array(ex.memory.buffer, osPtr, cnt);
    const out: Hit[] = new Array(cnt);
    for (let j = 0; j < cnt; j++) out[j] = { rowid: ix.rowids[oi[j]!]!, sim: os[j]! };
    return out;
  }) as Semantic & { bytes: number };
  fn.bytes = ex.memory.buffer.byteLength + ix.rowids.byteLength + ix.chats.byteLength;
  mem = new Uint8Array(0);
  return fn;
}

// ── RN: Rust nativo (N-API), lee la Float32Array de JS sin copiar ────────
export function rn(store: Store, nodePath: string, mode: Mode): Semantic & { bytes: number } {
  const addon = createRequire(import.meta.url)(nodePath) as {
    topk(m: Float32Array, c: Int32Array, q: Float32Array, chat: number, min: number, k: number, mode: number, oi: Uint32Array, os: Float64Array): number;
  };
  const n = (store.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n;
  const matrix = new Float32Array(n * VECTOR_DIM);
  const u8 = new Uint8Array(matrix.buffer);
  const ix = scanVectors(store, (i, vec) => u8.set(vec, i * VECTOR_DIM * 4));
  const oi = new Uint32Array(K);
  const os = new Float64Array(K);
  const fn = ((q: Float32Array, chatJid?: string) => {
    const chat = chatOf(ix, chatJid);
    if (chat === -2) return [];
    const cnt = addon.topk(matrix, ix.chats, q, chat, MIN_SIM, K, mode, oi, os);
    const out: Hit[] = new Array(cnt);
    for (let j = 0; j < cnt; j++) out[j] = { rowid: ix.rowids[oi[j]!]!, sim: os[j]! };
    return out;
  }) as Semantic & { bytes: number };
  fn.bytes = matrix.byteLength + ix.rowids.byteLength + ix.chats.byteLength;
  return fn;
}

export const ARTIFACTS = {
  wasm: process.env.RUST_WASM ?? "",
  node: process.env.RUST_NODE ?? "",
};
export const haveWasm = () => !!ARTIFACTS.wasm && existsSync(ARTIFACTS.wasm);
export const haveNode = () => !!ARTIFACTS.node && existsSync(ARTIFACTS.node);
export const haveArtifacts = () => haveWasm() && haveNode();

/** recall() de producción con la etapa semántica sustituida (FTS, hidratación y fusión sin cambios). */
export function recallWith(store: Store, query: string, chatJid: string | undefined, semantic: Semantic, limit = 10): MessageRow[] {
  const t = DEFAULT_RECALL_TUNING;
  const queryVec = vectorize(query);
  const ftsRows = store.searchMessages(query, { chatJid, limit: 150, match: t.keywordMatch, order: t.keywordOrder });
  const keywordRank = new Map<string, number>();
  ftsRows.forEach((m, i) => keywordRank.set(`${m.chat_jid}|${m.id}`, i));
  const top = semantic(queryVec, chatJid);
  const semanticMsgs = store.messagesByRowids(top.map((s) => s.rowid));
  const rowidToKey = new Map<number, string>();
  semanticMsgs.forEach((m) => rowidToKey.set(m.rowid, `${m.chat_jid}|${m.id}`));
  const semanticRank = new Map<string, number>();
  top.forEach((s, i) => {
    const key = rowidToKey.get(s.rowid);
    if (key) semanticRank.set(key, i);
  });
  const byKey = new Map<string, MessageRow>();
  for (const m of ftsRows) byKey.set(`${m.chat_jid}|${m.id}`, m);
  for (const m of semanticMsgs) byKey.set(`${m.chat_jid}|${m.id}`, m);
  const union = [...byKey.entries()];
  // recencia: peso 0 por defecto, pero se conserva el mismo cálculo que producción
  const recencyRank = new Map<string, number>();
  union
    .slice()
    .sort((a, b) => b[1].timestamp - a[1].timestamp)
    .forEach(([key], i) => recencyRank.set(key, i));
  const hits = union.map(([key, message]) => {
    let score = 0;
    const kw = keywordRank.get(key);
    if (kw !== undefined && t.keywordWeight > 0) score += t.keywordWeight / (t.rrfK + kw);
    const sem = semanticRank.get(key);
    if (sem !== undefined && t.semanticWeight > 0) score += t.semanticWeight / (t.rrfK + sem);
    score += t.recencyWeight / (t.rrfK + recencyRank.get(key)!);
    return { message, score };
  });
  hits.sort((a, b) => b.score - a.score);
  // episodios: mismo trabajo que producción (no afecta a los mensajes)
  for (const ep of store.episodesWithSummaries(chatJid)) cosine(queryVec, fromBlob(ep.summary_vec));
  return hits.slice(0, limit).map((h) => h.message);
}
