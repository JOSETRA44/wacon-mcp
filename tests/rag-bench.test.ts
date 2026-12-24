/**
 * Medición completa del experimento RAG (docs/EXPERIMENTO-RAG.md): línea base,
 * búsqueda en rejilla sobre `train`, evaluación de C1/C2 en `test`, latencia,
 * huella y veredicto según la regla sellada. Tarda minutos, así que solo corre
 * a petición:
 *
 *   RAG_BENCH=1 npx vitest run tests/rag-bench.test.ts
 *   RAG_BENCH=1 RAG_BENCH_OUT=~/workspace/rag-bench.json npx vitest run tests/rag-bench.test.ts
 */
import { describe, it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import type { RecallTuning } from "../src/memory/recall.js";
import { BASELINE_2026_12_24 } from "./fixtures/rag-eval.js";
import { buildBank, type Category } from "./fixtures/rag-bank.js";
import { aggregate, byCategory, footprint, latency, openBankStore, scoreQueries, type QueryScore } from "./fixtures/rag-eval.js";

const RUN = !!process.env.RAG_BENCH;

const CATS: Category[] = ["exacta", "parafrasis", "sinonimo", "ruido", "temporal"];

function grid(withFts: boolean): RecallTuning[] {
  const out: RecallTuning[] = [];
  const matches: RecallTuning["keywordMatch"][] = withFts ? ["all", "any"] : ["all"];
  const orders: RecallTuning["keywordOrder"][] = withFts ? ["recent", "bm25"] : ["recent"];
  for (const keywordMatch of matches)
    for (const keywordOrder of orders)
      for (const keywordWeight of [0, 0.5, 1, 2])
        for (const semanticWeight of [0, 0.5, 1, 2]) {
          if (keywordWeight === 0 && semanticWeight === 0) continue;
          for (const recencyWeight of [0, 0.1, 0.25, 0.5, 1])
            for (const rrfK of [10, 30, 60])
              out.push({ ...BASELINE_2026_12_24, keywordWeight, semanticWeight, recencyWeight, rrfK, keywordMatch, keywordOrder });
        }
  return out;
}

const B = BASELINE_2026_12_24;
const distance = (t: RecallTuning) =>
  Math.abs(t.keywordWeight - B.keywordWeight) +
  Math.abs(t.semanticWeight - B.semanticWeight) +
  Math.abs(t.recencyWeight - B.recencyWeight) +
  Math.abs(t.rrfK - B.rrfK) / 60 +
  (t.keywordMatch !== B.keywordMatch ? 1 : 0) +
  (t.keywordOrder !== B.keywordOrder ? 1 : 0);

const label = (t: RecallTuning) =>
  `kw ${t.keywordWeight} · sem ${t.semanticWeight} · rec ${t.recencyWeight} · K ${t.rrfK} · FTS ${t.keywordMatch}/${t.keywordOrder}`;
const f2 = (x: number) => x.toFixed(2);
const f3 = (x: number) => x.toFixed(3);

describe.skipIf(!RUN)("experimento RAG (RAG_BENCH=1)", () => {
  it("mide base y variantes y aplica la regla sellada", () => {
    const bank = buildBank();
    const store = openBankStore(bank);
    const train = bank.queries.filter((q) => q.split === "train");
    const test = bank.queries.filter((q) => q.split === "test");

    // ── línea base ──
    const baseAll = scoreQueries(store, bank.queries, BASELINE_2026_12_24);

    // ── rejilla solo sobre train ──
    const t0 = Date.now();
    const evals = grid(true).map((t) => ({ t, agg: aggregate(scoreQueries(store, train, t)) }));
    const gridMs = Date.now() - t0;
    const better = (a: (typeof evals)[number], b: (typeof evals)[number]) =>
      b.agg.r10 - a.agg.r10 || b.agg.r5 - a.agg.r5 || b.agg.mrr10 - a.agg.mrr10 || distance(a.t) - distance(b.t);
    const pickBest = (xs: typeof evals) => xs.reduce((best, x) => (better(best, x) > 0 ? x : best));
    const c1 = pickBest(evals.filter((e) => e.t.keywordMatch === "all" && e.t.keywordOrder === "recent"));
    const c2 = pickBest(evals);
    const tiesC1 = evals.filter((e) => e.t.keywordMatch === "all" && e.t.keywordOrder === "recent" && e.agg.r10 === c1.agg.r10).length;
    const tiesC2 = evals.filter((e) => e.agg.r10 === c2.agg.r10).length;

    // ── ahora sí, test y banco completo para los elegidos ──
    const candidates = [
      { name: "base", t: { ...BASELINE_2026_12_24 } as RecallTuning },
      { name: "C1", t: c1.t },
      { name: "C2", t: c2.t },
    ];
    const scored = candidates.map((c) => ({ ...c, all: c.name === "base" ? baseAll : scoreQueries(store, bank.queries, c.t) }));
    store.close();

    // ── latencia (relleno ×8) y huella ──
    const big = buildBank({ fillerScale: 8 });
    const bigStore = openBankStore(big);
    const lat = Object.fromEntries(candidates.map((c) => [c.name, latency(bigStore, big.queries, c.t, 3)]));
    bigStore.close();
    const fp = footprint(bank);
    const fpBig = footprint(big);

    // ── regla ──
    const pick = (s: QueryScore[], split?: "train" | "test") => (split ? s.filter((x) => x.split === split) : s);
    const base = scored[0]!;
    const verdicts = scored.slice(1).map((c) => {
      const bt = aggregate(pick(base.all, "test"));
      const ct = aggregate(pick(c.all, "test"));
      const bTest = pick(base.all, "test");
      const cTest = pick(c.all, "test");
      let up = 0;
      let down = 0;
      cTest.forEach((s, i) => {
        if (s.r10 > bTest[i]!.r10) up++;
        if (s.r10 < bTest[i]!.r10) down++;
      });
      const bc = byCategory(base.all);
      const cc = byCategory(c.all);
      const worstCat = Math.min(...CATS.map((k) => cc[k].r10 - bc[k].r10));
      const lb = lat.base!;
      const lc = lat[c.name]!;
      const checks = {
        "1 Δrecall@10 test ≥ +0,05": { ok: ct.r10 - bt.r10 >= 0.05 - 1e-9, v: `${f3(ct.r10 - bt.r10)}` },
        "2 recall@5 test ≥ base": { ok: ct.r5 >= bt.r5 - 1e-9, v: `${f3(ct.r5)} vs ${f3(bt.r5)}` },
        "3 suben > bajan (test)": { ok: up > down, v: `${up} suben / ${down} bajan` },
        "4 ninguna categoría baja > 0,05": { ok: worstCat >= -0.05 - 1e-9, v: `peor Δ ${f3(worstCat)}` },
        "5 p95 ≤ máx(1,25×base; base+2ms)": { ok: lc.p95 <= Math.max(1.25 * lb.p95, lb.p95 + 2), v: `${f2(lc.p95)} ms vs ${f2(lb.p95)} ms` },
        "6 huella sin cambios": { ok: true, v: "mismo esquema, sin dependencias nuevas" },
      };
      return { name: c.name, checks, pass: Object.values(checks).every((x) => x.ok), testR10: ct.r10 };
    });
    const passing = verdicts.filter((v) => v.pass).sort((a, b) => b.testR10 - a.testR10 || (a.name === "C1" ? -1 : 1));
    const adopted = passing[0]?.name ?? "ninguno (se mantienen los valores por defecto)";

    // ── informe ──
    const lines: string[] = [];
    lines.push(`Banco: ${bank.messages.length} mensajes, ${bank.queries.length} consultas (train ${train.length}, test ${test.length}).`);
    lines.push(`Rejilla: ${evals.length} combinaciones evaluadas sobre train en ${(gridMs / 1000).toFixed(1)} s.`);
    lines.push(`C1 = ${label(c1.t)}  (empatadas en recall@10 train: ${tiesC1})`);
    lines.push(`C2 = ${label(c2.t)}  (empatadas en recall@10 train: ${tiesC2})`);
    lines.push("");
    lines.push("| Variante | Split | n | recall@5 | recall@10 | MRR@10 |");
    lines.push("|---|---|---|---|---|---|");
    for (const s of scored)
      for (const split of ["train", "test", undefined] as const) {
        const a = aggregate(pick(s.all, split));
        lines.push(`| ${s.name} | ${split ?? "todo"} | ${a.n} | ${f3(a.r5)} | ${f3(a.r10)} | ${f3(a.mrr10)} |`);
      }
    lines.push("");
    lines.push(`| Variante | ${CATS.map((c) => `${c} r@5 / r@10`).join(" | ")} |`);
    lines.push(`|---|${CATS.map(() => "---").join("|")}|`);
    for (const s of scored) {
      const bc = byCategory(s.all);
      lines.push(`| ${s.name} | ${CATS.map((c) => `${f2(bc[c].r5)} / ${f2(bc[c].r10)}`).join(" | ")} |`);
    }
    lines.push("");
    lines.push("| Variante | p50 (ms) | p95 (ms) | muestras |");
    lines.push("|---|---|---|---|");
    for (const c of candidates) lines.push(`| ${c.name} | ${f2(lat[c.name]!.p50)} | ${f2(lat[c.name]!.p95)} | ${lat[c.name]!.n} |`);
    lines.push("");
    lines.push(
      `Huella (igual para todas las variantes): banco ${fp.messages} msgs → ${(fp.dbBytes / 1024).toFixed(0)} KiB SQLite ` +
        `(${fp.vectors} vectores, ${(fp.vectorBytes / 1024).toFixed(0)} KiB); relleno ×8 ${fpBig.messages} msgs → ${(fpBig.dbBytes / 1024).toFixed(0)} KiB.`
    );
    lines.push("");
    for (const v of verdicts) {
      lines.push(`${v.name}: ${v.pass ? "PASA" : "NO PASA"}`);
      for (const [k, x] of Object.entries(v.checks)) lines.push(`  ${x.ok ? "✔" : "✘"} ${k}: ${x.v}`);
    }
    lines.push(`Veredicto: se adopta → ${adopted}`);
    lines.push("");
    lines.push("Consultas de test donde la base falla (r@10 = 0) y qué hace cada candidato:");
    const baseTest = pick(base.all, "test");
    baseTest.forEach((s, i) => {
      if (s.r10 === 0) lines.push(`  ${s.id}: C1 r@10=${pick(scored[1]!.all, "test")[i]!.r10} · C2 r@10=${pick(scored[2]!.all, "test")[i]!.r10}`);
    });
    lines.push("");
    lines.push("Consultas que cambian frente a la base (r@5 / r@10):");
    for (const c of scored.slice(1))
      c.all.forEach((s, i) => {
        const o = base.all[i]!;
        if (s.r5 !== o.r5 || s.r10 !== o.r10) lines.push(`  ${c.name} ${s.split} ${s.id}: ${o.r5}/${o.r10} → ${s.r5}/${s.r10}`);
      });
    const report = lines.join("\n");
    // vitest no muestra console.log de pruebas que pasan en modo no interactivo:
    // el informe va a stderr directamente y, si se pide, a <RAG_BENCH_OUT>.md.
    process.stderr.write(`\n${report}\n`);

    if (process.env.RAG_BENCH_OUT) {
      writeFileSync(process.env.RAG_BENCH_OUT.replace(/\.json$/, "") + ".md", report + "\n");
      writeFileSync(
        process.env.RAG_BENCH_OUT,
        JSON.stringify({ c1: c1.t, c2: c2.t, lat, fp, fpBig, verdicts, perQuery: Object.fromEntries(scored.map((s) => [s.name, s.all])) }, null, 2)
      );
    }
    expect(scored.length).toBe(3);
  }, 1_800_000);
});
