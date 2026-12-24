import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The driver layer over node:sqlite. It has to behave like better-sqlite3 did
 * (the store and its callers were written against it), and it has to open the
 * databases better-sqlite3 left on users' disks.
 */
const home = mkdtempSync(join(tmpdir(), "wacon-sqlite-"));
process.env.WACON_HOME = home;
const { Database, SqliteError } = await import("../src/core/sqlite.js");
const { Store } = await import("../src/core/store.js");

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("binding, as better-sqlite3 did it", () => {
  const db = new Database(":memory:");
  beforeAll(() => db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b BLOB)"));

  it("ignores extra keys in a named-parameter object", () => {
    expect(db.prepare("SELECT @a AS a").get({ a: 1, unused: 2 })).toEqual({ a: 1 });
  });

  it("binds undefined as NULL, named and positional", () => {
    expect(db.prepare("SELECT @a AS a").get({ a: undefined })).toEqual({ a: null });
    expect(db.prepare("SELECT ? AS a").get(undefined)).toEqual({ a: null });
  });

  it("throws on a missing named parameter instead of binding NULL", () => {
    expect(() => db.prepare("SELECT @a AS a, @b AS b").get({ a: 1 })).toThrow(/Missing named parameter "b"/);
  });

  it("throws on the wrong number of positional parameters", () => {
    expect(() => db.prepare("SELECT ?, ?").get(1)).toThrow(RangeError);
    expect(() => db.prepare("SELECT ?").get(1, 2)).toThrow(RangeError);
  });

  it("does not count markers inside strings, identifiers or comments", () => {
    const row = db.prepare(`SELECT '?' AS "q?", 'it''s @x' AS s, ? AS v -- trailing ? and @y\n /* ?, :z */`).get(7);
    expect(row).toEqual({ "q?": "?", s: "it's @x", v: 7 });
  });

  it("rejects booleans on every Node version", () => {
    expect(() => db.prepare("SELECT ? AS a").get(true)).toThrow(TypeError);
  });

  it("returns BLOBs as Buffers and numbers for changes/rowid", () => {
    const r = db.prepare("INSERT INTO t (a, b) VALUES (?, ?)").run("x", Buffer.from([1, 2, 3]));
    expect(r.changes).toBe(1);
    expect(Number(r.lastInsertRowid)).toBe(1);
    const row = db.prepare("SELECT b FROM t WHERE id = ?").get(1) as { b: Buffer };
    expect(Buffer.isBuffer(row.b)).toBe(true);
    expect([...row.b]).toEqual([1, 2, 3]);
    expect([...db.prepare("SELECT b FROM t").iterate()].every((x) => Buffer.isBuffer((x as { b: unknown }).b))).toBe(true);
  });

  it("throws a SqliteError with the SQLite code name", () => {
    let err: unknown;
    try {
      db.prepare("INSERT INTO t (id) VALUES (1)").run();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SqliteError);
    expect((err as InstanceType<typeof SqliteError>).code).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
    expect((err as Error).message).toBe("UNIQUE constraint failed: t.id");
  });

  it("keeps better-sqlite3's busy timeout and cache size", () => {
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(db.pragma("cache_size", { simple: true })).toBe(-16000);
  });
});

describe("transactions", () => {
  const db = new Database(":memory:");
  beforeAll(() => db.exec("CREATE TABLE k (v TEXT)"));
  const values = () => (db.prepare("SELECT v FROM k ORDER BY rowid").all() as { v: string }[]).map((r) => r.v);

  it("commits, rolls back on throw, and nests as savepoints", () => {
    const add = (v: string) => db.prepare("INSERT INTO k VALUES (?)").run(v);
    db.transaction(() => add("a"))();
    expect(() => db.transaction(() => { add("lost"); throw new Error("boom"); })()).toThrow("boom");
    db.transaction(() => {
      add("outer");
      expect(db.inTransaction).toBe(true);
      expect(() => db.transaction(() => { add("inner"); throw new Error("inner"); })()).toThrow("inner");
      db.transaction(() => add("inner-ok"))();
    })();
    expect(values()).toEqual(["a", "outer", "inner-ok"]);
    expect(db.inTransaction).toBe(false);
  });

  it("passes arguments through and refuses async functions", () => {
    expect(db.transaction((x: number, y: number) => x + y)(2, 3)).toBe(5);
    expect(() => db.transaction(async () => undefined)()).toThrow(/promise/);
    expect(db.inTransaction).toBe(false);
  });
});

describe("a database written by better-sqlite3 13.2.0", () => {
  it("opens as is, reads the same rows and takes new writes", () => {
    const path = join(home, "legacy.db");
    copyFileSync(join(import.meta.dirname, "fixtures", "better-sqlite3-v13.db"), path);
    const A = "51911111111@s.whatsapp.net";
    const s = new Store(path);
    try {
      expect(s.getMeta("fixture")).toBe("better-sqlite3 13.2.0");
      expect(s.db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(s.db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(s.stats()).toEqual({ chats: 1, contacts: 1, messages: 3, outgoing: 1 });
      expect(s.readMessages(A).map((m) => m.id)).toEqual(["F3", "F2", "F1"]);
      expect(s.messageStatuses(["F2"])).toEqual([{ id: "F2", status: 4 }]);
      expect(s.searchMessages("examen").map((m) => m.id)).toEqual(["F1"]);
      expect(s.resolveChat("222222222222@lid")[0]?.jid).toBe(A);
      const vecs = s.vectorCandidates(A);
      expect(vecs).toHaveLength(2);
      expect(vecs.every((v) => Buffer.isBuffer(v.vec) && v.vec.length > 0)).toBe(true);
      expect(s.episodesWithSummaries(A)[0]?.summary).toBe("Quedamos para el examen");
      expect(s.listFacts(A).map((f) => f.fact)).toEqual(["Examen el viernes"]);

      s.insertMessages([{ id: "N1", chat_jid: A, sender_jid: null, from_me: 1, timestamp: 1_800_000_000_000, text: "nuevo examen escrito con node:sqlite", message_type: "text", quoted_id: null }]);
      expect(s.searchMessages("examen").map((m) => m.id)).toEqual(["N1", "F1"]);
      s.db.prepare(`INSERT INTO messages_fts(messages_fts) VALUES ('integrity-check')`).run();
    } finally {
      s.close();
    }
  });
});
