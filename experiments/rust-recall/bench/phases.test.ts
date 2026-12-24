/**
 * Paso 1 del experimento Rust (docs/EXPERIMENTO-RUST.md): ¿dónde se va el
 * tiempo de verdad? Mide `recall()` de producción y, por separado, cada fase
 * de una copia instrumentada que se comprueba idéntica a `recall()` (mismos
 * ids en el mismo orden) antes de fiarse de sus tiempos. Mide también la
 * ingesta (vectorizar + insertar), el otro candidato a camino caliente.
 *
 * Solo corre a petición (crea bases de 10k y 100k mensajes en disco):
 *
 *   RUST_BENCH=1 RUST_BENCH_DIR=~/workspace/rust-exp npx vitest run experiments/rust-recall/bench/phases.test.ts
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Store } from "../../../src/core/store.js";
import { recall, DEFAULT_RECALL_TUNING } from "../../../src/memory/recall.js";
import { vectorize, cosine, fromBlob } from "../../../src/memory/vectorizer.js";
import { bankOfSize } from "./bank.js";

const RUN = !!process.env.RUST_BENCH;
const DIR = (process.env.RUST_BENCH_DIR ?? join(homedir(), "workspace", "rust-exp")).replace(/^~/, homedir());
const RUNS = Number(process.env.RUNS ?? 3);

const now = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (xs: number[], p: number) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

/** Copia de recall() con cronómetro por fase (mismos pasos y orden). */
function recallTimed(store: Store, query: string, chatJid: string | undefined) {
  const t = DEFAULT_RECALL_TUNING;
  const ph: Record<string, number> = {};
  let t0 = now();
  const queryVec = vectorize(query);
  ph.vectorizeQuery = now() - t0;

  t0 = now();
  const ftsRows = store.searchMessages(query, { chatJid, limit: 150, match: t.keywordMatch, order: t.keywordOrder });
  ph.fts = now() - t0;

  t0 = now();
  const vecRows = store.vectorCandidates(chatJid);
  ph.vecFetch = now() - t0;

  t0 = now();
  const scored: { rowid: number; sim: number }[] = [];
  for (const row of vecRows) {
    const sim = cosine(queryVec, fromBlob(row.vec));
    if (sim > t.semanticMinSim) scored.push({ rowid: row.rowid, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const top = scored.slice(0, 150);
  ph.cosineTopK = now() - t0;

  t0 = now();
  const semanticMsgs = store.messagesByRowids(top.map((s) => s.rowid));
  ph.hydrate = now() - t0;

  t0 = now();
  const kwRank = new Map<string, number>();
  ftsRows.forEach((m, i) => kwRank.set(`${m.chat_jid}|${m.id}`, i));
  const rowidToKey = new Map<number, string>();
  semanticMsgs.forEach((m) => rowidToKey.set(m.rowid, `${m.chat_jid}|${m.id}`));
  const semRank = new Map<string, number>();
  top.forEach((s, i) => {
    const k = rowidToKey.get(s.rowid);
    if (k) semRank.set(k, i);
  });
  const byKey = new Map<string, { id: string; timestamp: number }>();
  for (const m of ftsRows) byKey.set(`${m.chat_jid}|${m.id}`, m);
  for (const m of semanticMsgs) byKey.set(`${m.chat_jid}|${m.id}`, m);
  const hits = [...byKey.entries()].map(([k, m]) => {
    let score = 0;
    const kw = kwRank.get(k);
    if (kw !== undefined) score += t.keywordWeight / (t.rrfK + kw);
    const sem = semRank.get(k);
    if (sem !== undefined) score += t.semanticWeight / (t.rrfK + sem);
    return { id: m.id, score };
  });
  hits.sort((a, b) => b.score - a.score);
  ph.fuse = now() - t0;

  t0 = now();
  for (const ep of store.episodesWithSummaries(chatJid)) cosine(queryVec, fromBlob(ep.summary_vec));
  ph.episodes = now() - t0;

  return { ids: hits.slice(0, 10).map((h) => h.id), ph };
}

describe.skipIf(!RUN)("experimento Rust, paso 1: camino caliente (RUST_BENCH=1)", () => {
  it("perfila recall() e ingesta a 10k y 100k mensajes", { timeout: 3_600_000 }, () => {
    mkdirSync(DIR, { recursive: true });
    const report: Record<string, unknown> = {};
    const lines: string[] = [];
    for (const n of [10_000, 100_000]) {
      const bank = bankOfSize(n);
      const path = join(DIR, `phases-${n}.db`);
      rmSync(path, { force: true });
      rmSync(`${path}-wal`, { force: true });
      rmSync(`${path}-shm`, { force: true });
      const store = new Store(path);

      // Ingesta: vectorizar solo, y vectorizar + insertar (lo que hace insertMessages).
      let t0 = now();
      for (const m of bank.messages) vectorize(m.text ?? "");
      const vectorizeOnly = now() - t0;
      t0 = now();
      store.insertMessages(bank.messages);
      const ingest = now() - t0;
      store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const dbBytes = statSync(path).size;

      // Fidelidad: la copia instrumentada debe devolver lo mismo que recall().
      for (const q of bank.queries) {
        const chatJid = q.scope === "chat" ? q.chatJid : undefined;
        const ref = recall(store, q.text, { chatJid, limit: 10 }).messages.map((h) => h.message.id);
        expect(recallTimed(store, q.text, chatJid).ids).toEqual(ref);
      }

      const total: number[] = [];
      const phases: Record<string, number[]> = {};
      const scopeTotals: Record<string, number[]> = { global: [], chat: [] };
      for (let r = 0; r < RUNS; r++) {
        for (const q of bank.queries) {
          const chatJid = q.scope === "chat" ? q.chatJid : undefined;
          const a = now();
          recall(store, q.text, { chatJid, limit: 10 });
          const dt = now() - a;
          total.push(dt);
          scopeTotals[q.scope]!.push(dt);
          const { ph } = recallTimed(store, q.text, chatJid);
          for (const [k, v] of Object.entries(ph)) (phases[k] ??= []).push(v);
        }
      }
      const sumMed = Object.values(phases).reduce((a, xs) => a + pct(xs, 50), 0);
      const row = {
        messages: bank.messages.length,
        dbKiB: Math.round(dbBytes / 1024),
        ingestMs: Math.round(ingest),
        vectorizeOnlyMs: Math.round(vectorizeOnly),
        recall: { p50: pct(total, 50), p95: pct(total, 95), n: total.length },
        global: { p50: pct(scopeTotals.global!, 50), p95: pct(scopeTotals.global!, 95) },
        chat: { p50: pct(scopeTotals.chat!, 50), p95: pct(scopeTotals.chat!, 95) },
        phases: Object.fromEntries(
          Object.entries(phases).map(([k, xs]) => [k, { p50: pct(xs, 50), p95: pct(xs, 95), shareOfMedianSum: pct(xs, 50) / sumMed }])
        ),
      };
      report[n] = row;
      lines.push(`\n## ${n} mensajes (${row.dbKiB} KiB SQLite)`);
      lines.push(`ingesta (vectorizar+insertar): ${row.ingestMs} ms · solo vectorizar: ${row.vectorizeOnlyMs} ms`);
      lines.push(`recall() p50 ${row.recall.p50.toFixed(2)} ms · p95 ${row.recall.p95.toFixed(2)} ms (n=${row.recall.n})`);
      lines.push(`  global p50 ${row.global.p50.toFixed(2)} / p95 ${row.global.p95.toFixed(2)} · chat p50 ${row.chat.p50.toFixed(2)} / p95 ${row.chat.p95.toFixed(2)}`);
      lines.push(`| fase | p50 ms | p95 ms | % de la suma de medianas |`);
      lines.push(`|---|---|---|---|`);
      for (const [k, v] of Object.entries(row.phases))
        lines.push(`| ${k} | ${v.p50.toFixed(2)} | ${v.p95.toFixed(2)} | ${(v.shareOfMedianSum * 100).toFixed(1)} % |`);
      store.close();
    }
    const out = join(DIR, "phases.json");
    writeFileSync(out, JSON.stringify(report, null, 2));
    writeFileSync(out.replace(/\.json$/, ".md"), lines.join("\n") + "\n");
    process.stderr.write(lines.join("\n") + "\n");
  });
});
