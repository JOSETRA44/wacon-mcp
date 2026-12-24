import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { buildBank, type Category } from "./fixtures/rag-bank.js";
import { aggregate, byCategory, BASELINE_2026_12_24, openBankStore, scoreQueries } from "./fixtures/rag-eval.js";

/**
 * Integridad del banco de recuperación (docs/EXPERIMENTO-RAG.md).
 * La huella fija garantiza que el banco medido es el mismo que el versionado:
 * si cambia, hay que volver a sellar la regla y re-medir, no ajustar el número.
 */
const BANK_SHA256 = "5ba1850d23c711d01374d43cbe4cdaa6f2e1cc7ca7ee4533830af415fc42a0be";

describe("banco RAG: integridad y reproducibilidad", () => {
  const bank = buildBank();

  it("es determinista y coincide con la huella sellada", () => {
    const again = buildBank();
    const hash = (b: typeof bank) => createHash("sha256").update(JSON.stringify(b)).digest("hex");
    expect(hash(again)).toBe(hash(bank));
    expect(hash(bank)).toBe(BANK_SHA256);
  });

  it("ids únicos y cada relevante existe en el corpus", () => {
    const ids = new Set(bank.messages.map((m) => m.id));
    expect(ids.size).toBe(bank.messages.length);
    for (const q of bank.queries) for (const r of q.relevant) expect(ids.has(r), `${q.id} → ${r}`).toBe(true);
  });

  it("20 consultas por categoría, mitad train y mitad test", () => {
    const cats: Category[] = ["exacta", "parafrasis", "sinonimo", "ruido", "temporal"];
    for (const c of cats) {
      const qs = bank.queries.filter((q) => q.category === c);
      expect(qs.length, c).toBe(20);
      expect(qs.filter((q) => q.split === "test").length, c).toBe(10);
    }
  });
});

/**
 * Guardia de regresión del RAG: la mezcla por defecto debe seguir dando, sobre
 * el banco completo, al menos lo medido al adoptarla (docs/EXPERIMENTO-RAG.md,
 * tabla de resultados), y la línea base histórica debe reproducir sus números
 * (si no, el banco o el motor cambiaron y la comparación ya no vale).
 */
describe("banco RAG: guardia de regresión", () => {
  it("valores por defecto ≥ lo medido al adoptarlos (C2) y la base histórica se reproduce", () => {
    const bank = buildBank();
    const store = openBankStore(bank);
    try {
      const now = scoreQueries(store, bank.queries);
      const all = aggregate(now);
      expect(all.r10).toBeGreaterThanOrEqual(0.8 - 1e-9);
      expect(all.r5).toBeGreaterThanOrEqual(0.74 - 1e-9);
      const cat = byCategory(now);
      expect(cat.exacta.r10).toBe(1);
      expect(cat.temporal.r10).toBeGreaterThanOrEqual(0.8 - 1e-9);

      const base = aggregate(scoreQueries(store, bank.queries, BASELINE_2026_12_24));
      expect(base.r10).toBeCloseTo(0.69, 9);
      expect(base.r5).toBeCloseTo(0.57, 9);
    } finally {
      store.close();
    }
  }, 120_000);
});
