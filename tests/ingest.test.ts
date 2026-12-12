import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import type { WAMessage } from "@whiskeysockets/baileys";

/**
 * Ingest queue reproductions. As in sync.test.ts, makeWASocket is a plain
 * EventEmitter and the real WhatsAppConnection.start() wires its handlers on
 * it, so emitting an event is exactly what the socket does in production.
 * Fixtures only: no network, no WhatsApp account.
 */
const env = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const home = mkdtempSync(join(tmpdir(), "wacon-ingest-"));
  process.env.WACON_HOME = home;
  return { home, socket: null as null | { ev: EventEmitter; user?: unknown; end: () => void } };
});

vi.mock("@whiskeysockets/baileys", async (importOriginal) => {
  const real = await importOriginal<typeof import("@whiskeysockets/baileys")>();
  return {
    ...real,
    default: () => env.socket,
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    makeCacheableSignalKeyStore: (keys: unknown) => keys,
  };
});

vi.mock("../src/core/auth-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/auth-state.js")>()),
  useWaconAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => undefined, corruption: null }),
}));

const { Store } = await import("../src/core/store.js");
const { WhatsAppConnection } = await import("../src/core/connection.js");
const { checkIngest } = await import("../src/core/doctor.js");

const A = "51911111111@s.whatsapp.net";
const B = "51922222222@s.whatsapp.net";
const RECENT = 3;

let seq = 0;
const text = (id: string, body: string, over: Partial<WAMessage> = {}): WAMessage =>
  ({ key: { remoteJid: A, id, fromMe: false }, messageTimestamp: 1_700_000_000 + seq++, message: { conversation: body }, ...over }) as unknown as WAMessage;
const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => text(`${prefix}${i}`, `mensaje número ${i} del lote ${prefix}`));

let store: InstanceType<typeof Store>;
let conn: InstanceType<typeof WhatsAppConnection>;
let ev: EventEmitter;

async function connect(limits: ConstructorParameters<typeof WhatsAppConnection>[1] = {}) {
  ev = new EventEmitter();
  env.socket = { ev, user: { id: "51900000000:1@s.whatsapp.net" }, end: () => undefined };
  store = new Store(":memory:");
  conn = new WhatsAppConnection(store, limits);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await conn.start();
}

const history = (over: Record<string, unknown>) =>
  ev.emit("messaging-history.set", { chats: [], contacts: [], messages: [], lidPnMappings: [], ...over });
const count = (jid = A) => (store.db.prepare(`SELECT COUNT(*) n FROM messages WHERE chat_jid = ?`).get(jid) as { n: number }).n;
const storedOrder = (jid = A) => (store.db.prepare(`SELECT id FROM messages WHERE chat_jid = ? ORDER BY rowid`).all(jid) as { id: string }[]).map((r) => r.id);
const syncState = () => JSON.parse(store.getMeta("history_sync") ?? "null") as Record<string, unknown> | null;

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

afterAll(() => rmSync(env.home, { recursive: true, force: true }));

describe("un lote grande no bloquea la recepción", () => {
  it("el handler de history retorna sin guardar, y la conexión se atiende mientras el lote se escribe", async () => {
    await connect();
    const N = 5_000;
    // The socket's next event (the connection opening) is already due when
    // the huge batch arrives. It must not wait for the batch to be stored.
    let storedWhenConnected = -1;
    conn.on("state", (s) => {
      if (s === "connected") storedWhenConnected = count();
    });
    setTimeout(() => ev.emit("connection.update", { connection: "open" }), 0);

    const t0 = performance.now();
    history({ messages: many("H", N), syncType: RECENT, progress: 100 });
    const handlerMs = performance.now() - t0;
    const storedOnReturn = count();

    // Event-loop turns while the batch is being written.
    let ticks = 0;
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks++;
    }, 1);
    await conn.ingest.idle();
    await new Promise((r) => setTimeout(r, 5)); // let a starved timer fire, so "when" is always measured
    clearInterval(timer);
    console.log(`[evidencia] handler ${handlerMs.toFixed(1)} ms, guardados al retornar ${storedOnReturn}/${N}, guardados al conectar ${storedWhenConnected}/${N}, ticks ${ticks}, pausa máx del event loop ${maxGap.toFixed(1)} ms`);

    expect(storedOnReturn).toBe(0);
    expect(storedWhenConnected).toBeGreaterThanOrEqual(0);
    expect(storedWhenConnected).toBeLessThan(N);
    expect(ticks).toBeGreaterThan(1);
    // Everything lands in the end, with its vectors, and the sync is marked.
    expect(count()).toBe(N);
    expect((store.db.prepare(`SELECT COUNT(*) n FROM message_vectors`).get() as { n: number }).n).toBe(N);
    expect(syncState()).toMatchObject({ status: "complete", messages: N, failed: 0 });
  });

  it("messages.upsert tampoco espera al guardado: el mensaje llega a los oyentes cuando su lote se confirma", async () => {
    await connect();
    const delivered: string[] = [];
    conn.on("message", (m) => delivered.push(m.id));
    ev.emit("messages.upsert", { type: "notify", messages: [text("L1", "hola")] });
    expect(count()).toBe(0);
    expect(delivered).toEqual([]);
    expect(conn.ingest.stats().pending).toBe(1);
    await conn.ingest.idle();
    expect(delivered).toEqual(["L1"]);
    expect(conn.ingest.stats()).toMatchObject({ pending: 0, processed: 1, failed: 0 });
  });
});

describe("orden e integridad", () => {
  it("lo que llega en orden se guarda y se entrega en orden, aunque se corte en varios lotes", async () => {
    await connect({ batchSize: 50 });
    const delivered: string[] = [];
    conn.on("message", (m) => delivered.push(m.id));
    const stubX = { key: { remoteJid: A, id: "X1", fromMe: false }, messageTimestamp: 1_699_999_999, messageStubType: 2, message: undefined } as unknown as WAMessage;

    ev.emit("chats.upsert", [{ id: A, name: "Ana", unreadCount: 0 }]);
    ev.emit("messages.upsert", { type: "notify", messages: [stubX] });
    history({ messages: [text("X1", "la copia completa", { messageTimestamp: 1_699_999_999 } as Partial<WAMessage>), ...many("H", 230)], syncType: RECENT, progress: 50 });
    const live = many("L", 120);
    ev.emit("messages.upsert", { type: "notify", messages: live });
    // Our own message, then its receipt; another one, then deleted on the phone.
    ev.emit("messages.upsert", { type: "append", messages: [text("ME1", "enviado por mí", { key: { remoteJid: A, id: "ME1", fromMe: true } } as Partial<WAMessage>)] });
    ev.emit("messages.update", [{ key: { remoteJid: A, id: "ME1", fromMe: true }, update: { status: 4 } }]);
    ev.emit("messages.upsert", { type: "notify", messages: [text("DEL", "bórralo")] });
    ev.emit("messages.delete", { keys: [{ remoteJid: A, id: "DEL", fromMe: false }] });
    ev.emit("chats.update", [{ id: A, name: "Ana López" }]);
    expect(conn.ingest.stats().pending).toBeGreaterThan(0);
    await conn.ingest.idle();

    const expected = ["X1", ...many("H", 230).map((m) => m.key.id!), ...live.map((m) => m.key.id!), "ME1"];
    // seq moved on while building `expected`; only ids matter here.
    expect(storedOrder()).toEqual(expected);
    expect(store.readMessages(A, 1000).find((m) => m.id === "X1")).toMatchObject({ text: "la copia completa" });
    expect((store.db.prepare(`SELECT status FROM messages WHERE id = 'ME1'`).get() as { status: number }).status).toBe(4);
    expect(store.db.prepare(`SELECT 1 FROM messages WHERE id = 'DEL'`).get()).toBeUndefined();
    expect((store.db.prepare(`SELECT name, unread_count FROM chats WHERE jid = ?`).get(A) as { name: string; unread_count: number })).toEqual({ name: "Ana López", unread_count: 122 });
    // Live listeners hear every live message once, in arrival order.
    expect(delivered).toEqual(["X1", ...live.map((m) => m.key.id!), "ME1", "DEL"]);
  });

  it("el estado de sync del historial se escribe después de sus mensajes, también el 'complete' de Baileys", async () => {
    await connect({ batchSize: 25 });
    let completeSeenWith = -1;
    const setMeta = store.setMeta.bind(store);
    vi.spyOn(store, "setMeta").mockImplementation((k: string, v: string) => {
      if (k === "history_sync" && JSON.parse(v).status === "complete" && completeSeenWith < 0) completeSeenWith = count();
      setMeta(k, v);
    });
    history({ messages: many("S", 100), syncType: RECENT, progress: 90 });
    ev.emit("messaging-history.status", { syncType: RECENT, status: "complete", explicit: true });
    await conn.ingest.idle();
    expect(completeSeenWith).toBe(100);
    expect(syncState()).toMatchObject({ status: "complete", messages: 100 });
  });
});

describe("backpressure", () => {
  it("cuando la cola se llena, el socket espera a que se guarde; no se pierde ni se reordena nada", async () => {
    await connect({ batchSize: 10, maxPending: 100, resumeAt: 50 });
    const delivered: string[] = [];
    conn.on("message", (m) => delivered.push(m.id));
    const sent: string[] = [];
    let peak = 0;
    // 40 events of 10 messages arriving back to back, faster than they are written.
    for (let e = 0; e < 40; e++) {
      const batch = many(`E${e}-`, 10);
      sent.push(...batch.map((m) => m.key.id!));
      ev.emit("messages.upsert", { type: "notify", messages: batch });
      peak = Math.max(peak, conn.ingest.stats().pending);
    }
    const stats = conn.ingest.stats();
    // Memory stays bounded: never more than the limit plus the one event being accepted.
    expect(peak).toBeLessThanOrEqual(100 + 10);
    expect(stats.stalls).toBeGreaterThan(0);
    expect(vi.mocked(console.error).mock.calls.some(([m]) => String(m).includes("cola llena"))).toBe(true);
    await conn.ingest.idle();
    expect(storedOrder()).toEqual(sent);
    expect(delivered).toEqual(sent);
    expect(conn.ingest.stats()).toMatchObject({ pending: 0, processed: 400, failed: 0 });
    // status/doctor say it happened, and that nothing was dropped.
    expect(checkIngest(conn.ingest.stats())).toMatchObject({ status: "ok", detail: expect.stringMatching(/al día, 400 guardados, se llenó \d+ ve(z|ces) .*nada se descartó/) });
  });
});

describe("un fallo en un lote no tumba la cola", () => {
  /**
   * Make the transaction that wrote message `id` fail as a whole — the shape
   * of a COMMIT refused by SQLite (disk full, database locked): all its
   * writes are rolled back.
   */
  function failTransactionHolding(id: string) {
    const insert = store.insertMessage.bind(store);
    let hit = false;
    vi.spyOn(store, "insertMessage").mockImplementation((row) => {
      if (row.id === id) hit = true;
      return insert(row);
    });
    const atomically = store.atomically.bind(store);
    vi.spyOn(store, "atomically").mockImplementation(<T>(fn: () => T): T => {
      if (store.db.inTransaction) return atomically(fn);
      return atomically(() => {
        const r = fn();
        if (hit) {
          hit = false;
          throw new Error("database or disk is full");
        }
        return r;
      });
    });
  }

  it("solo se pierde el lote que falló; los demás y lo que llega después se guardan, y el fallo se ve", async () => {
    await connect({ batchSize: 50 });
    const delivered: string[] = [];
    conn.on("message", (m) => delivered.push(m.id));
    failTransactionHolding("H75");
    history({ messages: many("H", 150), syncType: RECENT, progress: 100 });
    ev.emit("messages.upsert", { type: "notify", messages: [text("AFTER", "llegó después del fallo")] });
    await conn.ingest.idle();

    const stored = storedOrder();
    console.log(`[evidencia] tras el fallo: ${stored.filter((i) => i.startsWith("H")).length}/150 del historial guardados`);
    expect(stored).toEqual([...many("H", 50), ...many("H", 150).slice(100)].map((m) => m.key.id!).concat("AFTER"));
    expect(delivered).toEqual(["AFTER"]);
    expect(conn.ingest.stats()).toMatchObject({ pending: 0, failed: 50 });
    expect(syncState()).toMatchObject({ status: "complete", messages: 100, failed: 50 });
    expect(store.recentErrors(10).some((e) => e.operation === "sync.history" && /disk is full/.test(e.error))).toBe(true);
    expect(checkIngest(conn.ingest.stats())).toMatchObject({ status: "warn", detail: expect.stringMatching(/50 elementos no se pudieron guardar/) });
  });

  it("si falla guardar el progreso de la sync, los mensajes del lote no se pierden", async () => {
    await connect();
    const setMeta = store.setMeta.bind(store);
    let failOnce = true;
    vi.spyOn(store, "setMeta").mockImplementation((k: string, v: string) => {
      if (k === "history_sync" && failOnce) {
        failOnce = false;
        throw new Error("database is locked");
      }
      setMeta(k, v);
    });
    history({ chats: [{ id: B, name: "Beto" }], messages: many("P", 30), syncType: RECENT, progress: 40 });
    await conn.ingest.idle();
    expect(count()).toBe(30);
    expect(store.db.prepare(`SELECT name FROM chats WHERE jid = ?`).get(B)).toEqual({ name: "Beto" });
    expect(store.recentErrors(10).some((e) => e.operation === "sync.status" && /locked/.test(e.error))).toBe(true);
  });

  it("al parar el daemon, lo recibido y aún no guardado se escribe antes de cerrar", async () => {
    await connect();
    history({ messages: many("Z", 1_000), syncType: RECENT, progress: 100 });
    expect(count()).toBe(0);
    await conn.stop();
    expect(count()).toBe(1_000);
    expect(conn.ingest.stats().pending).toBe(0);
  });
});

describe("status y doctor ven la cola, coherentes con la marca de sync", () => {
  it("mientras quedan mensajes por guardar, la sync se reporta en curso con sus pendientes, no a medias", async () => {
    await connect({ batchSize: 50 });
    const { WaconService } = await import("../src/core/service.js");
    const { checkHistorySync } = await import("../src/core/doctor.js");
    const service = new WaconService(store, conn);
    history({ messages: many("Q", 40), syncType: RECENT, progress: 40, isLatest: true });
    await conn.ingest.idle();
    history({ messages: many("R", 300), syncType: RECENT, progress: 100 });

    const s = service.status();
    expect(s.ingest).toMatchObject({ pending: 301, failed: 0 });
    expect(s.sync).toMatchObject({ verdict: "in_progress", detail: expect.stringMatching(/; 301 pendientes de guardar\)$/) });
    expect(service.doctor(null).checks.find((c) => c.name === "Cola de ingesta")).toMatchObject({ status: "ok", detail: expect.stringMatching(/^301 pendientes de guardar/) });
    // An old last batch with work still queued is catching up, not stalled.
    const later = Date.now() + 30 * 60_000;
    expect(checkHistorySync(JSON.parse(store.getMeta("history_sync")!), later, 301)).toMatchObject({ status: "ok", detail: expect.stringMatching(/^en curso/) });
    expect(checkHistorySync(JSON.parse(store.getMeta("history_sync")!), later, 0)).toMatchObject({ status: "warn", detail: expect.stringMatching(/^a medias/) });

    await conn.ingest.idle();
    expect(service.status().sync).toMatchObject({ verdict: "complete", messages: 340 });
    expect(service.status().ingest).toMatchObject({ pending: 0, processed: 342 });
  });
});
