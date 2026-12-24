/** Banco de tests/fixtures/rag-bank.ts recortado a un tamaño exacto (experimento Rust). */
import { buildBank, type Bank } from "../../../tests/fixtures/rag-bank.js";

/** Banco con exactamente `n` mensajes: todas las agujas + el relleno necesario. Determinista. */
export function bankOfSize(n: number): Bank {
  const perScale = 2890; // relleno por unidad de fillerScale (medido: ×8 → 23 118 en total)
  const bank = buildBank({ fillerScale: Math.ceil(n / perScale) + 1 });
  const needles = bank.messages.filter((m) => !m.id.startsWith("f-"));
  const filler = bank.messages.filter((m) => m.id.startsWith("f-")).slice(0, n - needles.length);
  return { messages: [...filler, ...needles], queries: bank.queries };
}
