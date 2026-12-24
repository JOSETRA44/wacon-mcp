/**
 * Criterio 4 del experimento Rust (docs/EXPERIMENTO-RUST.md §1): RSS añadido y
 * tiempo de carga en frío del índice de 100k, UNA variante por proceso:
 *
 *   for v in n0 n1 rn rw; do
 *     RUST_BENCH=1 RUST_MEM_VARIANT=$v RUST_WASM=... RUST_NODE=... \
 *       npx vitest run experiments/rust-recall/bench/mem.test.ts
 *   done
 *
 * Añade una línea JSON por variante a <RUST_BENCH_DIR>/mem.jsonl.
 */
import { describe, it, expect } from "vitest";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Store } from "../../../src/core/store.js";
import { vectorize } from "../../../src/memory/vectorizer.js";
import { ARTIFACTS, haveArtifacts, n0, n1, rn, rw, type Semantic } from "./kernels.js";

const V = process.env.RUST_MEM_VARIANT ?? "";
const RUN = !!process.env.RUST_BENCH && !!V && haveArtifacts();
const DIR = (process.env.RUST_BENCH_DIR ?? join(homedir(), "workspace", "rust-exp")).replace(/^~/, homedir());
const N = Number(process.env.MEM_SIZE ?? 100_000);

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const settle = () => {
  for (let i = 0; i < 3; i++) gc();
  return process.memoryUsage();
};
const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;

describe.skipIf(!RUN)("experimento Rust: memoria y carga por variante", () => {
  it(`variante ${V}`, { timeout: 600_000 }, () => {
    const store = new Store(join(DIR, `phases-${N}.db`));
    const q = vectorize("cuándo era la cita con el dentista");
    const before = settle();
    const t0 = performance.now();
    const sem: Semantic =
      V === "n0" ? n0(store) : V === "n1" ? n1(store) : V === "rn" ? rn(store, ARTIFACTS.node, 2) : rw(store, ARTIFACTS.wasm, 2);
    const loadMs = performance.now() - t0;
    sem(q); // primera consulta (en N0 es la que lee de SQLite)
    // pico transitorio, antes del GC: en N0 una consulta global retiene ~n blobs a la vez
    const peak = process.memoryUsage();
    const after = settle();
    const row = {
      variant: V,
      messages: N,
      loadMs: Math.round(loadMs),
      rssBeforeMB: mb(before.rss),
      rssAfterMB: mb(after.rss),
      rssDeltaMB: mb(after.rss - before.rss),
      rssPeakDeltaMB: mb(peak.rss - before.rss),
      arrayBuffersDeltaMB: mb(after.arrayBuffers - before.arrayBuffers),
      heapUsedDeltaMB: mb(after.heapUsed - before.heapUsed),
    };
    appendFileSync(join(DIR, "mem.jsonl"), JSON.stringify(row) + "\n");
    process.stderr.write(JSON.stringify(row) + "\n");
    store.close();
    expect(row.variant).toBe(V);
  });
});
