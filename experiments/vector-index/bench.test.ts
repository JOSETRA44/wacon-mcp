/**
 * Banco del índice de vectores en memoria (docs/INDICE-VECTORES.md), con la
 * metodología de docs/EXPERIMENTO-RUST.md: banco RAG recortado a 10k y 100k
 * mensajes exactos, en disco; las 100 consultas con su alcance real; una
 * pasada de calentamiento + RUNS pasadas; p50/p95 de recall() COMPLETO de
 * producción, con el índice apagado (`vectorIndex: false`, el mismo código que
 * main antes del cambio) y encendido.
 *
 *   VINDEX_BENCH=1 [VINDEX_DIR=~/workspace/vindex-bench] [SIZES=10000,100000] [RUNS=5] \
 *     npx vitest run experiments/vector-index/bench.test.ts
 *
 * Memoria y carga, una variante por proceso (como mem.test.ts del experimento Rust):
 *
 *   for v in off on; do VINDEX_BENCH=1 VINDEX_MEM=$v npx vitest run experiments/vector-index/bench.test.ts; done
 *
 * Informes por stderr y en <VINDEX_DIR>/latency.md|json y mem.jsonl. Las
 * bases (≈150 MB la de 100k) van fuera del repo.
 */
import { describe, it, expect } from "vitest";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Store } from "../../src/core/store.js";
import { recall } from "../../src/memory/recall.js";
import { vectorize } from "../../src/memory/vectorizer.js";
import { bankOfSize } from "../rust-recall/bench/bank.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const settle = () => {
  for (let i = 0; i < 3; i++) gc();
  return process.memoryUsage();
};

const RUN = !!process.env.VINDEX_BENCH;
const MEM = process.env.VINDEX_MEM ?? "";
const DIR = (process.env.VINDEX_DIR ?? join(homedir(), "workspace", "vindex-bench")).replace(/^~/, homedir());
const RUNS = Number(process.env.RUNS ?? 5);
const SIZES = (process.env.SIZES ?? "10000,100000").split(",").map(Number);

const now = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (xs: number[], p: number) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;
const f = (x: number) => x.toFixed(2);

/** Base en disco con exactamente `n` mensajes del banco (se crea una vez). */
function bankDb(n: number): string {
  mkdirSync(DIR, { recursive: true });
  const path = join(DIR, `bank-${n}.db`);
  const count = (p: string) => {
    const s = new Store(p, { vectorIndex: false });
    try {
      return (s.db.prepare("SELECT COUNT(*) n FROM messages").get() as { n: number }).n;
    } finally {
      s.close();
    }
  };
  if (existsSync(path) && count(path) === n) return path;
  for (const ext of ["", "-wal", "-shm"]) rmSync(path + ext, { force: true });
  const s = new Store(path, { vectorIndex: false });
  s.insertMessages(bankOfSize(n).messages);
  s.close();
  return path;
}

describe.skipIf(!RUN || !!MEM)("índice de vectores: latencia de recall() antes / después (VINDEX_BENCH=1)", () => {
  it("misma salida y p50/p95", { timeout: 7_200_000 }, () => {
    const lines: string[] = [];
    const report: Record<string, unknown> = { runs: RUNS, node: process.version };
    for (const n of SIZES) {
      const path = bankDb(n);
      const bank = bankOfSize(n);
      const qs = bank.queries.map((q) => ({ id: q.id, text: q.text, chatJid: q.scope === "chat" ? q.chatJid : undefined, vec: vectorize(q.text) }));
      const off = new Store(path, { vectorIndex: false });
      const on = new Store(path, { vectorIndex: true });

      // misma salida: top-10 de recall() y top-150 semántico bit a bit
      let sameTop10 = 0, sameTop150 = 0;
      const t0 = now();
      on.semanticCandidates(qs[0]!.vec, undefined, 150, 0.08);
      const coldLoadMs = now() - t0;
      for (const q of qs) {
        const ids = (s: Store) => recall(s, q.text, { chatJid: q.chatJid, limit: 10 }).messages.map((h) => h.message.id);
        if (JSON.stringify(ids(on)) === JSON.stringify(ids(off))) sameTop10++;
        const a = off.semanticCandidates(q.vec, q.chatJid, 150, 0.08);
        const b = on.semanticCandidates(q.vec, q.chatJid, 150, 0.08);
        if (a.length === b.length && a.every((h, i) => h.rowid === b[i]!.rowid && Object.is(h.sim, b[i]!.sim))) sameTop150++;
      }

      const measure = (s: Store) => {
        for (const q of qs) recall(s, q.text, { chatJid: q.chatJid, limit: 10 }); // calentamiento
        const all: number[] = [], global: number[] = [], chat: number[] = [];
        for (let r = 0; r < RUNS; r++)
          for (const q of qs) {
            const t = now();
            recall(s, q.text, { chatJid: q.chatJid, limit: 10 });
            const ms = now() - t;
            all.push(ms);
            (q.chatJid ? chat : global).push(ms);
          }
        const st = (xs: number[]) => ({ p50: pct(xs, 50), p95: pct(xs, 95) });
        return { all: st(all), global: st(global), chat: st(chat), samples: all.length };
      };
      settle();
      const before = measure(off);
      settle();
      const after = measure(on);
      const stats = on.vectorIndexStats();
      off.close();
      on.close();

      // coste de ingesta: 1000 mensajes nuevos con el índice cargado (triggers activos) frente a sin cargar
      const ingest = (indexLoaded: boolean) => {
        const p = join(DIR, `ingest-${n}-${indexLoaded ? "on" : "off"}.db`);
        for (const ext of ["", "-wal", "-shm"]) rmSync(p + ext, { force: true });
        const s = new Store(p, { vectorIndex: true });
        s.insertMessages(bank.messages.slice(0, n - 1000));
        if (indexLoaded) s.semanticCandidates(qs[0]!.vec, undefined, 150, 0.08);
        const t = now();
        s.insertMessages(bank.messages.slice(n - 1000));
        const ms = now() - t;
        s.close();
        for (const ext of ["", "-wal", "-shm"]) rmSync(p + ext, { force: true });
        return ms;
      };
      const ingestOff = ingest(false), ingestOn = ingest(true);

      report[n] = { sameTop10, sameTop150, queries: qs.length, coldLoadMs, before, after, index: stats, ingest1000: { indexNotLoadedMs: ingestOff, indexLoadedMs: ingestOn } };
      lines.push(`\n## ${n} mensajes (${RUNS} pasadas × ${qs.length} consultas, ${before.samples} muestras por variante)`);
      lines.push(`- top-10 de recall() igual: ${sameTop10}/${qs.length}; top-150 semántico bit a bit: ${sameTop150}/${qs.length}`);
      lines.push(`- carga en frío del índice (primera consulta): ${f(coldLoadMs)} ms; ${stats.rows} filas, ${mb(stats.bytes)} MB en arrays`);
      lines.push(`- ingesta de 1000 mensajes: ${f(ingestOff)} ms sin índice cargado, ${f(ingestOn)} ms con índice cargado`);
      lines.push(`| recall() completo | p50 / p95 ms (todas) | globales p50 / p95 | de un chat p50 / p95 |`);
      lines.push(`|---|---|---|---|`);
      for (const [name, m] of [["antes (índice apagado)", before], ["después (índice)", after]] as const)
        lines.push(`| ${name} | ${f(m.all.p50)} / ${f(m.all.p95)} | ${f(m.global.p50)} / ${f(m.global.p95)} | ${f(m.chat.p50)} / ${f(m.chat.p95)} |`);
      lines.push(`| razón después/antes | ${(after.all.p50 / before.all.p50).toFixed(3)} / ${(after.all.p95 / before.all.p95).toFixed(3)} | | |`);
      expect(sameTop10).toBe(qs.length);
      expect(sameTop150).toBe(qs.length);
    }
    const md = lines.join("\n");
    writeFileSync(join(DIR, "latency.md"), md + "\n");
    writeFileSync(join(DIR, "latency.json"), JSON.stringify(report, null, 2));
    process.stderr.write(md + "\n");
  });
});

describe.skipIf(!RUN || !MEM)(`índice de vectores: memoria (VINDEX_MEM=${MEM})`, () => {
  it(`variante ${MEM}`, { timeout: 1_200_000 }, () => {
    const n = Number(process.env.MEM_SIZE ?? 100_000);
    const path = bankDb(n);
    const store = new Store(path, { vectorIndex: MEM === "on" });
    const q = vectorize("cuándo era la cita con el dentista");
    const base = settle();
    const t0 = now();
    store.semanticCandidates(q, undefined, 150, 0.08); // primera consulta global: carga el índice (on) o lee los blobs (off)
    const firstMs = now() - t0;
    const peak = process.memoryUsage();
    const afterFirst = settle();
    for (let i = 0; i < 20; i++) store.semanticCandidates(q, undefined, 150, 0.08);
    const after = settle();
    const row = {
      variant: MEM,
      messages: n,
      firstQueryMs: Math.round(firstMs),
      rssBeforeMB: mb(base.rss),
      rssPeakDeltaMB: mb(peak.rss - base.rss),
      rssDeltaAfterFirstMB: mb(afterFirst.rss - base.rss),
      rssDeltaAfter21MB: mb(after.rss - base.rss),
      arrayBuffersDeltaMB: mb(after.arrayBuffers - base.arrayBuffers),
      heapUsedDeltaMB: mb(after.heapUsed - base.heapUsed),
      index: store.vectorIndexStats(),
    };
    mkdirSync(DIR, { recursive: true });
    appendFileSync(join(DIR, "mem.jsonl"), JSON.stringify(row) + "\n");
    process.stderr.write(JSON.stringify(row) + "\n");
    store.close();
    expect(row.variant).toBe(MEM);
  });
});
