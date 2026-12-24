/**
 * Paso 3 del experimento Rust (docs/EXPERIMENTO-RUST.md §1): N0 / N1 / RW / RN
 * con la misma entrada y salida, a 10k y 100k mensajes. Comprueba el criterio
 * 1 (misma salida) y mide p50/p95 de la etapa semántica y de recall() completo.
 *
 *   RUST_BENCH=1 RUST_BENCH_DIR=~/workspace/rust-exp \
 *   RUST_WASM=<ruta .wasm> [RUST_NODE=<ruta .node>] \
 *   npx vitest run experiments/rust-recall/bench/compare.test.ts
 *
 * Reutiliza las bases `phases-<n>.db` del paso 1 si existen con el tamaño justo.
 */
import { describe, it, expect } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Store } from "../../../src/core/store.js";
import { recall } from "../../../src/memory/recall.js";
import { vectorize } from "../../../src/memory/vectorizer.js";
import { bankOfSize } from "./bank.js";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { cosine } from "../../../src/memory/vectorizer.js";
import { ARTIFACTS, cosineLanes64, haveNode, haveWasm, n0, n1, rn, rw, recallWith, type Hit, type Mode, type Semantic } from "./kernels.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const RUN = !!process.env.RUST_BENCH && haveWasm(); // RN se mide solo si RUST_NODE existe
const DIR = (process.env.RUST_BENCH_DIR ?? join(homedir(), "workspace", "rust-exp")).replace(/^~/, homedir());
const RUNS = Number(process.env.RUNS ?? 5);
const SIZES = (process.env.SIZES ?? "10000,100000").split(",").map(Number);
/** VARIANTS=N1,RW-lanes64,… limita las variantes medidas (por defecto, todas). */
const VARIANTS = process.env.VARIANTS ? process.env.VARIANTS.split(",") : null;

const now = () => Number(process.hrtime.bigint()) / 1e6;
const pct = (xs: number[], p: number) => {
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

/** Criterio 1b: idéntico, o (lanes) diferencias solo entre similitudes de referencia a < 1e-6. */
function sameSemantic(ref: Hit[], got: Hit[], tol: number): { ok: boolean; exact: boolean; maxDelta: number } {
  const exact = ref.length === got.length && ref.every((h, i) => h.rowid === got[i]!.rowid && h.sim === got[i]!.sim);
  if (exact) return { ok: true, exact, maxDelta: 0 };
  const refSim = new Map(ref.map((h) => [h.rowid, h.sim]));
  let maxDelta = 0;
  for (const h of got) {
    const r = refSim.get(h.rowid);
    if (r !== undefined) maxDelta = Math.max(maxDelta, Math.abs(h.sim - r));
  }
  if (tol === 0) return { ok: false, exact, maxDelta };
  let ok = true;
  const m = Math.min(ref.length, got.length);
  // En cada posición, lo que ocupa la variante debe tener (en la referencia) la
  // misma similitud que lo que ocupa la referencia, salvo < tol. Si el rowid no
  // estaba en el top-150 de referencia (cambio en el corte), se usa su sim propia.
  for (let i = 0; i < m; i++) {
    const r = refSim.get(got[i]!.rowid) ?? got[i]!.sim;
    if (Math.abs(r - ref[i]!.sim) >= tol) ok = false;
  }
  // Distinta longitud solo si lo que sobra está pegado al umbral 0,08.
  for (const h of [...ref.slice(m), ...got.slice(m)]) if (Math.abs(h.sim - 0.08) >= tol) ok = false;
  return { ok, exact, maxDelta };
}

function openStore(n: number): Store {
  const path = join(DIR, `phases-${n}.db`);
  if (existsSync(path)) {
    const s = new Store(path);
    const c = (s.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n;
    if (c === n) return s;
    s.close();
  }
  const s = new Store(join(DIR, `compare-${n}.db`));
  if ((s.db.prepare("SELECT COUNT(*) n FROM message_vectors").get() as { n: number }).n !== n) s.insertMessages(bankOfSize(n).messages);
  return s;
}

describe.skipIf(!RUN)("experimento Rust, paso 3: N0 / N1 / RW / RN (RUST_BENCH=1)", () => {
  it("misma salida y latencias", { timeout: 7_200_000 }, () => {
    const report: Record<string, unknown> = { artifacts: ARTIFACTS, runs: RUNS };
    const lines: string[] = [];
    for (const n of SIZES) {
      const bank = bankOfSize(n);
      const store = openStore(n);
      const qs = bank.queries.map((q) => ({ id: q.id, text: q.text, chatJid: q.scope === "chat" ? q.chatJid : undefined, vec: vectorize(q.text) }));

      // Referencias: recall() de producción y etapa semántica N0.
      const refIds = qs.map((q) => recall(store, q.text, { chatJid: q.chatJid, limit: 10 }).messages.map((h) => h.message.id));
      const base = n0(store);
      const refSem = qs.map((q) => base(q.vec, q.chatJid));

      const results: Record<string, unknown> = {};
      const measure = (name: string, sem: Semantic, tol: number, extra: Record<string, unknown> = {}) => {
        // criterio 1
        let e2eSame = 0, semOk = 0, semExact = 0, maxDelta = 0;
        const failures: string[] = [];
        qs.forEach((q, i) => {
          const ids = recallWith(store, q.text, q.chatJid, sem).map((m) => m.id);
          if (JSON.stringify(ids) === JSON.stringify(refIds[i])) e2eSame++;
          else failures.push(`e2e:${q.id}`);
          const c = sameSemantic(refSem[i]!, sem(q.vec, q.chatJid), tol);
          if (c.ok) semOk++; else failures.push(`sem:${q.id}`);
          if (c.exact) semExact++;
          maxDelta = Math.max(maxDelta, c.maxDelta);
        });
        // latencias (una pasada de calentamiento + RUNS)
        for (const q of qs) recallWith(store, q.text, q.chatJid, sem);
        const st: number[] = [], e2e: number[] = [];
        for (let r = 0; r < RUNS; r++) {
          for (const q of qs) {
            let t0 = now();
            sem(q.vec, q.chatJid);
            st.push(now() - t0);
            t0 = now();
            recallWith(store, q.text, q.chatJid, sem);
            e2e.push(now() - t0);
          }
        }
        const row = {
          sameTop10: `${e2eSame}/${qs.length}`,
          semanticOk: `${semOk}/${qs.length}`,
          semanticBitExact: `${semExact}/${qs.length}`,
          maxSimDelta: maxDelta,
          failures: failures.slice(0, 10),
          stage: { p50: pct(st, 50), p95: pct(st, 95) },
          recall: { p50: pct(e2e, 50), p95: pct(e2e, 95) },
          samples: st.length,
          ...extra,
        };
        results[name] = row;
        lines.push(
          `| ${name} | ${row.sameTop10} | ${row.semanticOk} (${row.semanticBitExact} bit a bit, Δmáx ${maxDelta.toExponential(1)}) | ${row.stage.p50.toFixed(2)} / ${row.stage.p95.toFixed(2)} | ${row.recall.p50.toFixed(2)} / ${row.recall.p95.toFixed(2)} |`
        );
      };

      lines.push(`\n## ${n} mensajes (${RUNS} pasadas × ${qs.length} consultas)`);
      lines.push(`| Variante | top-10 = producción | top-150 semántico | etapa p50 / p95 ms | recall() p50 / p95 ms |`);
      lines.push(`|---|---|---|---|---|`);
      const want = (name: string) => VARIANTS === null || VARIANTS.includes(name);
      const settle = () => { for (let i = 0; i < 3; i++) gc(); };
      if (want("N0")) measure("N0 producción", base, 0);
      const jsVariants: [string, (a: Float32Array, b: Float32Array) => number, number][] = [
        ["N1", cosine, 0],
        ["N1-lanes64", cosineLanes64, 1e-6], // gemela JS de RN/RW-lanes64 (añadida tras sellar)
      ];
      for (const [name, dot, tol] of jsVariants) {
        if (!want(name)) continue;
        settle();
        const t0 = now();
        const v = n1(store, dot);
        measure(name === "N1" ? "N1 Node + índice" : "N1-lanes64 Node (tras sellar)", v, tol, { loadMs: now() - t0, indexBytes: v.bytes });
      }
      const modes: [string, Mode, number][] = [["exact", 0, 0], ["lanes", 1, 1e-6], ["lanes64", 2, 1e-6]];
      for (const [label, mode, tol] of haveNode() ? modes : []) {
        if (!want(`RN-${label}`)) continue;
        settle();
        const t0 = now();
        const v = rn(store, ARTIFACTS.node, mode);
        measure(`RN-${label} Rust nativo${mode === 2 ? " (tras sellar)" : ""}`, v, tol, { loadMs: now() - t0, indexBytes: v.bytes });
      }
      for (const [label, mode, tol] of modes) {
        if (!want(`RW-${label}`)) continue;
        settle();
        const t0 = now();
        const v = rw(store, ARTIFACTS.wasm, mode);
        measure(`RW-${label} Rust WASM${mode === 2 ? " (tras sellar)" : ""}`, v, tol, { loadMs: now() - t0, indexBytes: v.bytes });
      }
      report[n] = results;
      store.close();
      process.stderr.write(lines.join("\n") + "\n");
    }
    writeFileSync(join(DIR, "compare.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(DIR, "compare.md"), lines.join("\n") + "\n");
    expect(Object.keys(report).length).toBeGreaterThan(2);
  });
});
