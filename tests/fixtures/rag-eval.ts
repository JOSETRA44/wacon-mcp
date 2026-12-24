/**
 * Métricas para el banco de recuperación (tests/fixtures/rag-bank.ts).
 * recall@k = |relevantes ∩ top-k| / |relevantes|, promediado por consulta.
 * RR@10 = 1/rango del primer relevante dentro del top-10 (0 si no aparece).
 */
import { statSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/core/store.js";
import { recall, type RecallTuning } from "../../src/memory/recall.js";
import type { Bank, BankQuery, Category } from "./rag-bank.js";

/**
 * Línea base del experimento = la mezcla de producción ANTES del 2026-12-24.
 * Se fija aquí (no se lee de DEFAULT_RECALL_TUNING) para que el experimento se
 * pueda reproducir tal cual aunque los valores por defecto ya hayan cambiado.
 */
export const BASELINE_2026_12_24: Readonly<RecallTuning> = Object.freeze({
  keywordWeight: 1,
  semanticWeight: 1,
  recencyWeight: 0.5,
  rrfK: 60,
  semanticMinSim: 0.08,
  keywordMatch: "all",
  keywordOrder: "recent",
});

export interface QueryScore {
  id: string;
  category: Category;
  split: BankQuery["split"];
  r5: number;
  r10: number;
  rr10: number;
}

export interface Aggregate {
  n: number;
  r5: number;
  r10: number;
  mrr10: number;
}

export function openBankStore(bank: Bank, dbPath = ":memory:"): Store {
  const store = new Store(dbPath);
  store.insertMessages(bank.messages);
  return store;
}

export function scoreQueries(store: Store, queries: BankQuery[], tuning?: Partial<RecallTuning>): QueryScore[] {
  return queries.map((q) => {
    const res = recall(store, q.text, { chatJid: q.scope === "chat" ? q.chatJid : undefined, limit: 10, tuning });
    const ids = res.messages.map((h) => h.message.id);
    const rel = new Set(q.relevant);
    const hitsAt = (k: number) => ids.slice(0, k).filter((id) => rel.has(id)).length / rel.size;
    const first = ids.findIndex((id) => rel.has(id));
    return { id: q.id, category: q.category, split: q.split, r5: hitsAt(5), r10: hitsAt(10), rr10: first >= 0 ? 1 / (first + 1) : 0 };
  });
}

export function aggregate(scores: QueryScore[]): Aggregate {
  const n = scores.length;
  const mean = (f: (s: QueryScore) => number) => (n === 0 ? 0 : scores.reduce((a, s) => a + f(s), 0) / n);
  return { n, r5: mean((s) => s.r5), r10: mean((s) => s.r10), mrr10: mean((s) => s.rr10) };
}

export function byCategory(scores: QueryScore[]): Record<Category, Aggregate> {
  const cats: Category[] = ["exacta", "parafrasis", "sinonimo", "ruido", "temporal"];
  return Object.fromEntries(cats.map((c) => [c, aggregate(scores.filter((s) => s.category === c))])) as Record<Category, Aggregate>;
}

/** Latencia de recall() por consulta, en ms (proceso caliente). */
export function latency(store: Store, queries: BankQuery[], tuning: Partial<RecallTuning> | undefined, runs: number) {
  for (const q of queries) recall(store, q.text, { chatJid: q.scope === "chat" ? q.chatJid : undefined, limit: 10, tuning }); // calentar
  const samples: number[] = [];
  for (let r = 0; r < runs; r++) {
    for (const q of queries) {
      const t0 = process.hrtime.bigint();
      recall(store, q.text, { chatJid: q.scope === "chat" ? q.chatJid : undefined, limit: 10, tuning });
      samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  }
  samples.sort((a, b) => a - b);
  const pct = (p: number) => samples[Math.min(samples.length - 1, Math.floor((p / 100) * samples.length))]!;
  return { p50: pct(50), p95: pct(95), n: samples.length };
}

/** Huella en disco del índice: tamaño del archivo SQLite tras insertar el banco y hacer checkpoint. */
export function footprint(bank: Bank) {
  const dir = mkdtempSync(join(tmpdir(), "wacon-rag-"));
  try {
    const path = join(dir, "bank.db");
    const store = openBankStore(bank, path);
    store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const vec = store.db.prepare("SELECT COUNT(*) n, COALESCE(SUM(LENGTH(vec)),0) b FROM message_vectors").get() as { n: number; b: number };
    store.close();
    return { dbBytes: statSync(path).size, messages: bank.messages.length, vectors: vec.n, vectorBytes: vec.b };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
