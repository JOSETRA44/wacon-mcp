/**
 * In-memory vector index behind recall() (docs/INDICE-VECTORES.md).
 *
 * The reference everywhere is the pre-index semantic stage: scan
 * message_vectors from SQLite in rowid order, cosine, stable sort, first 150
 * (the store with the index switched off runs exactly that). The index must
 * give the same rowids in the same order with the same float64 similarities,
 * and never serve a stale or foreign vector after any kind of write.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Store, vectorIndexEnabledByEnv, type MessageRow } from "../src/core/store.js";
import { recall } from "../src/memory/recall.js";
import { VectorIndex, scanTopK, type SemanticHit } from "../src/memory/vector-index.js";
import { vectorize, toBlob } from "../src/memory/vectorizer.js";
import { buildBank } from "./fixtures/rag-bank.js";

const dir = mkdtempSync(join(tmpdir(), "wacon-vindex-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const K = 150;
const MIN = 0.08;
const A = "51900000001@s.whatsapp.net";
const B = "51900000002@s.whatsapp.net";
let seq = 0;
const msg = (chat: string, text: string | null, id = `m${++seq}`): MessageRow => ({
  id,
  chat_jid: chat,
  sender_jid: null,
  from_me: 0,
  timestamp: 1_780_000_000_000 + seq * 60_000,
  text,
  message_type: text === null ? "unknown" : "text",
  quoted_id: null,
});

/** The SQLite scan, straight from disk, as recall() did it before the index. */
const reference = (s: Store, q: string, chat?: string): SemanticHit[] => scanTopK(s.vectorCandidates(chat), vectorize(q), K, MIN);
const served = (s: Store, q: string, chat?: string): SemanticHit[] => s.semanticCandidates(vectorize(q), chat, K, MIN);
const rowidOf = (s: Store, chat: string, id: string) =>
  (s.db.prepare(`SELECT rowid FROM messages WHERE chat_jid = ? AND id = ?`).get(chat, id) as { rowid: number } | undefined)?.rowid;

const PROBES = ["la cena del sabado en casa de la abuela", "deposito de la renta", "nos vemos manana", "mariscos ceviche", "okey dale"];
/** Same hits, bit for bit, as the SQLite scan for every probe, globally and per chat. */
function expectInSync(s: Store, chats: (string | undefined)[] = [undefined, A, B]): void {
  for (const q of PROBES) for (const c of chats) expect(served(s, q, c)).toEqual(reference(s, q, c));
}

describe("VectorIndex", () => {
  it("orders by similarity, then rowid, whatever the slot order", () => {
    const ix = new VectorIndex();
    const v = vectorize("hola que tal");
    // identical vectors → identical similarities: only the rowid can order them
    for (const rowid of [30, 10, 20, 5]) ix.upsert(rowid, A, v);
    ix.upsert(7, B, vectorize("hola"));
    expect(ix.topK(v, undefined, 10, MIN).map((h) => h.rowid)).toEqual([5, 10, 20, 30, 7]);
    expect(ix.topK(v, undefined, 3, MIN).map((h) => h.rowid)).toEqual([5, 10, 20]);
    expect(ix.topK(v, B, 10, MIN).map((h) => h.rowid)).toEqual([7]);
    expect(ix.topK(v, "nadie@s.whatsapp.net", 10, MIN)).toEqual([]);
  });

  it("removes by moving the last row into the hole, and grows past its capacity", () => {
    const ix = new VectorIndex(1);
    const texts = Array.from({ length: 2000 }, (_, i) => `mensaje numero ${i} sobre ${i % 7 === 0 ? "la renta" : "otra cosa"}`);
    texts.forEach((t, i) => ix.upsert(i + 1, i % 2 ? A : B, vectorize(t)));
    for (let r = 1; r <= 2000; r += 3) ix.remove(r);
    ix.remove(99_999); // unknown rowid: no-op
    expect(ix.size).toBe(2000 - 667);
    const rows = texts.map((t, i) => ({ rowid: i + 1, vec: new Uint8Array(toBlob(vectorize(t))) })).filter((r) => (r.rowid - 1) % 3 !== 0);
    const q = vectorize("cuando pago la renta");
    expect(ix.topK(q, undefined, K, MIN)).toEqual(scanTopK(rows, q, K, MIN));
  });

  it("drops a blob too short to be a vector, as the scan never matched it", () => {
    const ix = new VectorIndex();
    ix.upsert(1, A, vectorize("hola"));
    ix.upsert(1, A, new Uint8Array(12));
    expect(ix.size).toBe(0);
  });
});

describe("recall() with the index = recall() without it, on the RAG bank", () => {
  let on: Store;
  let off: Store;
  const bank = buildBank({ fillerScale: 4 }); // ≈ 11.6k messages
  beforeAll(() => {
    on = new Store(join(dir, "bank.db"), { vectorIndex: true });
    on.insertMessages(bank.messages);
    off = new Store(join(dir, "bank.db"), { vectorIndex: false });
  }, 120_000);
  afterAll(() => {
    on.close();
    off.close();
  });

  it("has at least 10k vectors", () => {
    expect((on.db.prepare(`SELECT COUNT(*) n FROM message_vectors`).get() as { n: number }).n).toBeGreaterThanOrEqual(10_000);
  });

  it("same top-150 (rowids, order, similarities bit for bit) and same top-10 ids for every bank query", () => {
    for (const q of bank.queries) {
      const chat = q.scope === "chat" ? q.chatJid : undefined;
      const vec = vectorize(q.text);
      const want = off.semanticCandidates(vec, chat, K, MIN);
      const got = on.semanticCandidates(vec, chat, K, MIN);
      expect(got, q.id).toEqual(want);
      for (let i = 0; i < got.length; i++) expect(Object.is(got[i]!.sim, want[i]!.sim), q.id).toBe(true);
      const ids = (s: Store) => recall(s, q.text, { chatJid: chat, limit: 10 }).messages.map((h) => h.message.id);
      expect(ids(on), q.id).toEqual(ids(off));
    }
    // one load for the whole bank: the index is reused, not rebuilt per query
    expect(on.vectorIndexStats()).toMatchObject({ enabled: true, loaded: true, loads: 1 });
    expect(off.vectorIndexStats()).toMatchObject({ enabled: false, loaded: false, loads: 0 });
  }, 120_000);
});

describe("the index never goes stale", () => {
  function fresh(name: string): Store {
    const s = new Store(join(dir, `${name}.db`));
    s.insertMessages([
      msg(A, "la cena del sabado es en casa de la abuela"),
      msg(A, "okey dale"),
      msg(A, "ya hice el deposito de la renta"),
      msg(B, "nos vemos manana temprano"),
      msg(B, "okey dale"),
      msg(B, "traigo mariscos para el ceviche"),
    ]);
    expect(served(s, "okey dale")).toEqual(reference(s, "okey dale")); // loads the index
    expect(s.vectorIndexStats().loaded).toBe(true);
    return s;
  }

  it("insertMessage: a new message is served at once, without reloading", () => {
    const s = fresh("insert");
    const m = msg(A, "el deposito de la renta va el lunes");
    s.insertMessage(m);
    expect(served(s, "deposito de la renta", A).map((h) => h.rowid)).toContain(rowidOf(s, A, m.id));
    expect(recall(s, "deposito de la renta", { chatJid: A }).messages.map((h) => h.message.id)).toContain(m.id);
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(1);
    s.close();
  });

  it("insertMessages (one transaction): every row is served", () => {
    const s = fresh("insert-many");
    const batch = Array.from({ length: 50 }, (_, i) => msg(i % 2 ? A : B, `lote ${i}: mariscos y ceviche para la cena`));
    s.insertMessages(batch);
    const hits = new Set(served(s, "mariscos ceviche").map((h) => h.rowid));
    for (const m of batch) expect(hits.has(rowidOf(s, m.chat_jid, m.id)!)).toBe(true);
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(1);
    s.close();
  });

  it("repair: a stub that later gets its text is served with that text", () => {
    const s = fresh("repair");
    const stub = msg(A, null);
    expect(s.insertMessage(stub)).toBe("inserted");
    expectInSync(s);
    expect(s.insertMessage({ ...stub, text: "mariscos frescos para el ceviche del domingo", message_type: "text" })).toBe("repaired");
    expect(served(s, "mariscos ceviche", A).map((h) => h.rowid)).toContain(rowidOf(s, A, stub.id));
    expectInSync(s);
    s.close();
  });

  it("deleteMessages: deleted messages and cleared chats disappear", () => {
    const s = fresh("delete");
    const gone = msg(A, "la cena del sabado se cancela");
    s.insertMessage(gone);
    const rowid = rowidOf(s, A, gone.id)!;
    expect(served(s, "la cena del sabado").map((h) => h.rowid)).toContain(rowid);
    expect(s.deleteMessages(A, [gone.id])).toBe(1);
    expect(served(s, "la cena del sabado").map((h) => h.rowid)).not.toContain(rowid);
    expectInSync(s);
    s.deleteMessages(B, null); // whole chat cleared
    expect(served(s, "nos vemos manana", B)).toEqual([]);
    const bRows = new Set((s.db.prepare(`SELECT rowid FROM messages WHERE chat_jid = ?`).all(B) as { rowid: number }[]).map((r) => r.rowid));
    expect(bRows.size).toBe(0);
    expect(served(s, "la cena del sabado").length).toBeGreaterThan(0);
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(1);
    s.close();
  });

  it("backfillVectors: messages indexed at daemon start are served", () => {
    const s = fresh("backfill");
    s.db.prepare(`INSERT INTO messages (id, chat_jid, from_me, timestamp, text, message_type) VALUES ('raw1', ?, 0, 1, 'mensaje sin vector sobre mariscos', 'text')`).run(B);
    expectInSync(s); // no vector yet: not a candidate anywhere
    expect(s.backfillVectors()).toBe(1);
    expect(served(s, "mariscos", B).map((h) => h.rowid)).toContain(rowidOf(s, B, "raw1"));
    expectInSync(s);
    s.close();
  });

  it("raw SQL on store.db (UPDATE, DELETE, INSERT OR REPLACE) is mirrored too", () => {
    const s = fresh("raw-sql");
    const r = (s.db.prepare(`SELECT MIN(rowid) r FROM message_vectors WHERE chat_jid = ?`).get(A) as { r: number }).r;
    s.db.prepare(`UPDATE message_vectors SET vec = ? WHERE rowid = ?`).run(toBlob(vectorize("mariscos ceviche")), r);
    expect(served(s, "mariscos ceviche", A).map((h) => h.rowid)).toContain(r);
    expectInSync(s);
    s.db.prepare(`UPDATE message_vectors SET chat_jid = ? WHERE rowid = ?`).run(B, r);
    expectInSync(s);
    s.db.prepare(`DELETE FROM message_vectors WHERE chat_jid = ?`).run(A);
    expect(served(s, "okey dale", A)).toEqual([]);
    expectInSync(s);
    s.db.prepare(`INSERT OR REPLACE INTO message_vectors (rowid, chat_jid, timestamp, vec) VALUES (?, ?, 0, ?)`).run(r, A, toBlob(vectorize("okey dale")));
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(1);
    s.close();
  });

  it("a rolled-back transaction leaves nothing behind in the index", () => {
    const s = fresh("rollback");
    const ghost = msg(A, "mensaje fantasma sobre mariscos y ceviche");
    expect(() =>
      s.atomically(() => {
        s.insertMessage(ghost);
        throw new Error("boom");
      })
    ).toThrow("boom");
    expect(rowidOf(s, A, ghost.id)).toBeUndefined();
    expectInSync(s);
    // an inner savepoint that fails while the outer transaction commits
    const kept = msg(A, "este mensaje sobre mariscos si queda");
    const lost = msg(B, "este otro sobre mariscos se pierde");
    s.atomically(() => {
      s.insertMessage(kept);
      try {
        s.atomically(() => {
          s.insertMessage(lost);
          throw new Error("inner");
        });
      } catch {
        /* swallowed: the outer transaction goes on */
      }
    });
    expect(rowidOf(s, B, lost.id)).toBeUndefined();
    expect(served(s, "mariscos", A).map((h) => h.rowid)).toContain(rowidOf(s, A, kept.id));
    expectInSync(s);
    s.close();
  });

  it("a failed autocommit write is dropped too; a failure that touched nothing keeps the index", () => {
    const s = fresh("failures");
    // a read-only failure (bad FTS syntax, swallowed as resolveChat does) does not force a reload
    expect(() => s.db.prepare(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?`).all(`"abc`)).toThrow();
    served(s, "okey dale");
    expect(s.vectorIndexStats().loads).toBe(1);
    // a multi-row write that fails half-way: the first row reached the index, then the statement rolled back
    const r = (s.db.prepare(`SELECT MAX(rowid) r FROM message_vectors`).get() as { r: number }).r;
    const v = toBlob(vectorize("mariscos fantasma"));
    expect(() =>
      s.db.prepare(`INSERT INTO message_vectors (rowid, chat_jid, timestamp, vec) VALUES (?, ?, 0, ?), (?, ?, 0, ?)`).run(r + 1, A, v, r, A, v)
    ).toThrow();
    expect(s.db.prepare(`SELECT COUNT(*) n FROM message_vectors WHERE rowid = ?`).get(r + 1)).toEqual({ n: 0 });
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(2);
    s.close();
  });

  it("another connection on the same database: its writes are picked up (data_version)", () => {
    const s = fresh("two-conn");
    const other = new Store(join(dir, "two-conn.db"));
    const m = msg(B, "mariscos del otro proceso para el ceviche");
    other.insertMessage(m);
    expect(served(s, "mariscos ceviche").map((h) => h.rowid)).toContain(rowidOf(s, B, m.id));
    expectInSync(s);
    expect(s.vectorIndexStats().loads).toBe(2);
    other.deleteMessages(B, [m.id]);
    expect(served(s, "mariscos ceviche").map((h) => h.rowid)).not.toContain(rowidOf(other, B, m.id) ?? -1);
    expectInSync(s);
    // an unrelated read elsewhere does not force a reload
    other.stats();
    served(s, "okey dale");
    expect(s.vectorIndexStats().loads).toBe(3);
    other.close();
    s.close();
  });

  it("another OS process writing to the database: picked up on the next query", () => {
    const s = fresh("other-process");
    const path = join(dir, "other-process.db");
    const vecHex = toBlob(vectorize("mariscos de otro proceso para el ceviche")).toString("hex");
    const script = `
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      const [path, chat, hex] = process.argv.slice(1);
      const db = new DatabaseSync(path);
      db.exec("PRAGMA busy_timeout = 5000");
      const r = db.prepare("INSERT INTO messages (id, chat_jid, from_me, timestamp, text, message_type) VALUES ('proc1', ?, 0, 1, 'mariscos de otro proceso para el ceviche', 'text')").run(chat);
      db.prepare("INSERT INTO message_vectors (rowid, chat_jid, timestamp, vec) VALUES (?, ?, 1, ?)").run(r.lastInsertRowid, chat, Buffer.from(hex, "hex"));
      db.close();
    `;
    const res = spawnSync(process.execPath, ["--no-warnings", "-e", script, path, A, vecHex], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(recall(s, "mariscos ceviche", { chatJid: A }).messages.map((h) => h.message.id)).toContain("proc1");
    expectInSync(s);
    s.close();
  });
});

describe("one index per database", () => {
  it("never serves another database's vectors, even for the same chat", () => {
    const t1 = new Store(join(dir, "tenant-1.db"));
    const t2 = new Store(join(dir, "tenant-2.db"));
    t1.insertMessage(msg(A, "tenant uno: mariscos para el ceviche", "t1"));
    t2.insertMessage(msg(A, "tenant dos: mariscos para el ceviche", "t2"));
    const ids = (s: Store, chat?: string) => recall(s, "mariscos ceviche", { chatJid: chat }).messages.map((h) => h.message.id);
    expect(ids(t1)).toEqual(["t1"]);
    expect(ids(t2)).toEqual(["t2"]);
    expect(ids(t1, A)).toEqual(["t1"]);
    t2.insertMessage(msg(A, "tenant dos otra vez: mariscos", "t2b"));
    expect(ids(t1)).toEqual(["t1"]);
    expect(ids(t2).sort()).toEqual(["t2", "t2b"]);
    t1.close();
    t2.close();
  });
});

describe("lazy and switchable", () => {
  it("nothing is loaded or hooked until a semantic query", () => {
    const s = new Store(":memory:");
    s.insertMessages([msg(A, "hola como estas"), msg(A, "ya hice el deposito")]);
    s.searchMessages("deposito");
    s.readMessages(A);
    expect(s.vectorIndexStats()).toMatchObject({ enabled: true, loaded: false, rows: 0, loads: 0 });
    expect(s.db.prepare(`SELECT COUNT(*) n FROM sqlite_temp_master WHERE type = 'trigger'`).get()).toEqual({ n: 0 });
    recall(s, "deposito");
    expect(s.vectorIndexStats()).toMatchObject({ loaded: true, rows: 2, loads: 1 });
    expect(s.vectorIndexStats().bytes).toBeGreaterThanOrEqual(2 * 1024);
    s.close();
  });

  it("WACON_VECTOR_INDEX=0 (or off/false/no) turns it off; anything else leaves it on", () => {
    for (const v of ["0", "off", "OFF", "false", "no", " 0 "]) expect(vectorIndexEnabledByEnv({ WACON_VECTOR_INDEX: v })).toBe(false);
    for (const v of [undefined, "", "1", "on"]) expect(vectorIndexEnabledByEnv({ WACON_VECTOR_INDEX: v })).toBe(true);
    const prev = process.env.WACON_VECTOR_INDEX;
    process.env.WACON_VECTOR_INDEX = "0";
    try {
      const s = new Store(":memory:");
      s.insertMessage(msg(A, "ya hice el deposito de la renta"));
      expect(recall(s, "deposito renta").messages.map((h) => h.message.text)).toEqual(["ya hice el deposito de la renta"]);
      expect(s.vectorIndexStats()).toMatchObject({ enabled: false, loaded: false, loads: 0 });
      expect(s.db.prepare(`SELECT COUNT(*) n FROM sqlite_temp_master WHERE type = 'trigger'`).get()).toEqual({ n: 0 });
      s.close();
    } finally {
      if (prev === undefined) delete process.env.WACON_VECTOR_INDEX;
      else process.env.WACON_VECTOR_INDEX = prev;
    }
  });
});
