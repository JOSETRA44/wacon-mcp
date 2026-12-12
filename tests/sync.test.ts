import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import type { WAMessage } from "@whiskeysockets/baileys";

/**
 * Sync reproductions. Nothing here touches WhatsApp: makeWASocket is replaced
 * by a plain EventEmitter, and the real WhatsAppConnection.start() wires its
 * handlers onto it. Emitting a Baileys event is then exactly what the socket
 * does in production, so these tests exercise the real listeners.
 */
const env = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const home = mkdtempSync(join(tmpdir(), "wacon-sync-"));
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

const A = "51911111111@s.whatsapp.net";
const B = "51922222222@s.whatsapp.net";
const G = "120363000000000001@g.us";
const LID = "99887766554433@lid";
const PN = "51933333333@s.whatsapp.net";
const RECENT = 3;

let seq = 0;
const text = (id: string, body: string, over: Partial<WAMessage> = {}): WAMessage =>
  ({ key: { remoteJid: A, id, fromMe: false }, messageTimestamp: 1_700_000_000 + seq++, message: { conversation: body }, ...over }) as unknown as WAMessage;

/**
 * A photo whose fileLength is a protobuf Long that lost its prototype (a plain
 * {low, high} object, as happens when history is decoded/re-serialized). The
 * converter calls .toNumber() on it and throws.
 */
const rarePhoto = (id: string, caption?: string): WAMessage =>
  ({
    key: { remoteJid: A, id, fromMe: false },
    messageTimestamp: 1_700_000_500,
    message: { imageMessage: { mimetype: "image/jpeg", caption, fileLength: { low: 5, high: 0, unsigned: true } } },
  }) as unknown as WAMessage;

let store: InstanceType<typeof Store>;
let conn: InstanceType<typeof WhatsAppConnection>;
let ev: EventEmitter;

/**
 * Emit like the socket does; a throwing listener is recorded, not fatal to the
 * test. Writes now happen in the ingest queue, so wait for it to drain before
 * looking at the store.
 */
const emitted: unknown[] = [];
async function emit(event: string, payload: unknown): Promise<void> {
  try {
    ev.emit(event, payload);
  } catch (err) {
    emitted.push(err);
  }
  await conn.ingest.idle();
}

const history = (over: Record<string, unknown>) =>
  emit("messaging-history.set", { chats: [], contacts: [], messages: [], lidPnMappings: [], ...over });

const ids = (jid = A) => store.readMessages(jid, 100).map((m) => m.id).sort();
const syncState = () => JSON.parse(store.getMeta("history_sync") ?? "null") as Record<string, unknown> | null;
const chat = (jid: string) =>
  store.db.prepare(`SELECT name, unread_count, last_message_ts FROM chats WHERE jid = ?`).get(jid) as
    | { name: string | null; unread_count: number; last_message_ts: number | null }
    | undefined;

beforeEach(async () => {
  emitted.length = 0;
  ev = new EventEmitter();
  env.socket = { ev, end: () => undefined };
  store = new Store(":memory:");
  conn = new WhatsAppConnection(store);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await conn.start();
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
});

afterAll(() => rmSync(env.home, { recursive: true, force: true }));

describe("causa 1 — un mensaje raro no tumba el lote", () => {
  it("history: los mensajes buenos del lote se guardan aunque uno falle al convertirse", async () => {
    await history({
      chats: [{ id: A, name: "Ana", conversationTimestamp: 1_700_000_100 }],
      messages: [text("H1", "hola, ¿cómo vas?"), rarePhoto("RARE"), text("H2", "nos vemos mañana")],
      syncType: RECENT,
      progress: 10,
    });
    expect(ids()).toEqual(["H1", "H2"]);
    expect(emitted).toEqual([]);
    // The skipped message is not silent: it is counted and logged.
    expect(syncState()?.failed).toBe(1);
    expect(store.recentErrors(10).some((e) => e.operation === "sync.history" && e.error.length > 0)).toBe(true);
  });

  it("history: un fallo a mitad de un mensaje no deja ese mensaje a medias ni corta los siguientes", async () => {
    await history({
      messages: [rarePhoto("CAP", "foto con texto"), text("H3", "después del raro", { pushName: "Beto" } as Partial<WAMessage>)],
    });
    // The broken one is rolled back as a unit (no text row without its media stub)…
    expect(ids()).toEqual(["H3"]);
    // …and the per-message work for the ones after it still happens.
    expect(store.resolveDisplayName(A)).toBe("Beto");
  });

  it("history: el lote entero se escribe dentro de una transacción", async () => {
    const seen: boolean[] = [];
    const wrap = <K extends "upsertChat" | "insertMessage" | "upsertContact">(name: K) => {
      const orig = store[name].bind(store) as (...a: unknown[]) => unknown;
      vi.spyOn(store, name).mockImplementation(((...a: unknown[]) => {
        seen.push(store.db.inTransaction);
        return orig(...a);
      }) as never);
    };
    wrap("upsertChat");
    wrap("insertMessage");
    wrap("upsertContact");
    await history({
      chats: [{ id: A, name: "Ana" }],
      contacts: [{ id: B, name: "Beto" }],
      messages: [text("T1", "uno"), text("T2", "dos")],
    });
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every(Boolean)).toBe(true);
  });

  it("messages.upsert: un mensaje raro no impide guardar el siguiente del mismo evento", async () => {
    const delivered: string[] = [];
    conn.on("message", (m) => delivered.push(m.id));
    await emit("messages.upsert", { type: "notify", messages: [rarePhoto("RARE2"), text("L1", "llegó en vivo")] });
    expect(emitted).toEqual([]);
    expect(ids()).toEqual(["L1"]);
    expect(delivered).toEqual(["L1"]);
    expect(store.recentErrors(10).some((e) => e.operation === "sync.upsert")).toBe(true);
  });
});

describe("causa 2 — los cambios posteriores a la sync inicial entran", () => {
  it("contacts.update guarda el nombre nuevo y el par @lid/teléfono", async () => {
    await emit("contacts.update", [{ id: B, notify: "Beto" }]);
    await emit("contacts.update", [{ id: LID, phoneNumber: PN, name: "Carla" }]);
    expect(store.resolveDisplayName(B)).toBe("Beto");
    expect(store.pnForLid(LID)).toBe(PN);
    expect(store.resolveDisplayName(LID)).toBe("Carla");
  });

  it("chats.update aplica nombre, timestamp y leído/no leído, no solo el archivado", async () => {
    store.upsertChat({ jid: A, name: null, unreadCount: 3, lastMessageTs: 1_000 });
    await emit("chats.update", [{ id: A, name: "Ana López", unreadCount: 0, conversationTimestamp: 1_700_000_900 }]);
    expect(chat(A)).toEqual({ name: "Ana López", unread_count: 0, last_message_ts: 1_700_000_900_000 });
    // Marked unread on the phone: Baileys sends -1.
    await emit("chats.update", [{ id: A, unreadCount: -1 }]);
    expect(chat(A)?.unread_count).toBe(1);
  });

  it("el contador de no leídos acumula: cada mensaje entrante suma, no se reinicia a 0", async () => {
    store.upsertChat({ jid: A, unreadCount: 0 });
    await emit("messages.upsert", { type: "notify", messages: [text("N1", "uno"), text("N2", "dos"), text("N3", "tres")] });
    expect(chat(A)?.unread_count).toBe(3);
  });

  it("chats.update no cuenta dos veces un mensaje entrante (su +1 ya lo suma messages.upsert)", async () => {
    store.upsertChat({ jid: A, unreadCount: 0 });
    await emit("messages.upsert", { type: "notify", messages: [text("U1", "¿estás?")] });
    await emit("chats.update", [{ id: A, unreadCount: 1, conversationTimestamp: 1_700_001_000 }]);
    expect(chat(A)?.unread_count).toBe(1);
  });

  it("groups.update renombra el grupo", async () => {
    store.upsertChat({ jid: G, name: "Viejo nombre" });
    await emit("groups.update", [{ id: G, subject: "Viaje a Cusco" }]);
    expect(chat(G)?.name).toBe("Viaje a Cusco");
  });

  it("group-participants.update registra a los participantes y su par @lid/teléfono", async () => {
    await emit("group-participants.update", { id: G, author: B, participants: [{ id: LID, phoneNumber: PN }], action: "add" });
    expect(chat(G)).toBeDefined();
    expect(store.pnForLid(LID)).toBe(PN);
  });

  it("messages.delete borra los mensajes eliminados en el teléfono (por clave y el chat entero)", async () => {
    await emit("messages.upsert", { type: "append", messages: [text("D1", "borrame porfa"), text("D2", "este se queda"), text("D3", "y este también")] });
    await emit("messages.delete", { keys: [{ remoteJid: A, id: "D1", fromMe: false }] });
    expect(ids()).toEqual(["D2", "D3"]);
    expect(store.searchMessages("borrame")).toEqual([]);
    await emit("messages.delete", { jid: A, all: true });
    expect(ids()).toEqual([]);
  });
});

describe("causa 3 — se sabe si la sync terminó o quedó a medias", () => {
  it("cada lote deja su progreso en meta y el 100% la marca completa", async () => {
    await history({ messages: [text("S1", "uno")], syncType: RECENT, progress: 40, isLatest: true });
    expect(syncState()).toMatchObject({ status: "in_progress", syncType: "RECENT", progress: 40, isLatest: true, chunks: 1, messages: 1, failed: 0 });
    await history({ messages: [text("S2", "dos"), text("S3", "tres")], syncType: RECENT, progress: 100 });
    expect(syncState()).toMatchObject({ status: "complete", progress: 100, chunks: 2, messages: 3 });
    expect(typeof syncState()?.completedAt).toBe("number");
  });

  it("si WhatsApp deja de mandar lotes, queda marcada como pausada", async () => {
    await history({ messages: [text("P1", "uno")], syncType: RECENT, progress: 40, isLatest: true });
    await emit("messaging-history.status", { syncType: RECENT, status: "paused", explicit: false });
    expect(syncState()).toMatchObject({ status: "paused", progress: 40 });
  });
});

describe("causa 3 — status y doctor lo reportan", () => {
  const T0 = 1_800_000_000_000;
  const state = (over: Record<string, unknown>) =>
    ({ status: "in_progress", syncType: "RECENT", progress: 40, isLatest: true, chunks: 3, messages: 120, failed: 0, startedAt: T0, updatedAt: T0, completedAt: null, ...over }) as never;

  it("doctor distingue completa, en curso, a medias, pausada y sin registro", async () => {
    const { checkHistorySync } = await import("../src/core/doctor.js");
    expect(checkHistorySync(state({ status: "complete", progress: 100, completedAt: T0 }), T0 + 60_000)).toMatchObject({ status: "ok", detail: expect.stringMatching(/^completa/) });
    expect(checkHistorySync(state({}), T0 + 60_000)).toMatchObject({ status: "ok", detail: expect.stringMatching(/^en curso: RECENT 40%/) });
    expect(checkHistorySync(state({}), T0 + 30 * 60_000)).toMatchObject({ status: "warn", detail: expect.stringMatching(/^a medias: RECENT 40%, último lote hace 30 min/) });
    expect(checkHistorySync(state({ status: "paused" }), T0)).toMatchObject({ status: "warn", detail: expect.stringMatching(/^a medias: WhatsApp dejó de enviar/) });
    expect(checkHistorySync(state({ status: "complete", progress: 100, completedAt: T0, failed: 2 }), T0)).toMatchObject({ status: "warn", detail: expect.stringMatching(/2 mensajes no se pudieron guardar/) });
    expect(checkHistorySync(null)).toMatchObject({ status: "warn", detail: expect.stringMatching(/sin registro/) });
  });

  it("wacon status y doctor leen la marca que deja la sync", async () => {
    const { WaconService } = await import("../src/core/service.js");
    const service = new WaconService(store, conn);
    expect(service.status().sync).toBeNull();
    await history({ messages: [text("R1", "uno")], syncType: RECENT, progress: 100, isLatest: true });
    expect(service.status().sync).toMatchObject({ status: "complete", verdict: "complete", messages: 1, detail: expect.stringMatching(/^completa/) });
    const check = service.doctor(null).checks.find((c) => c.name === "Sincronización de historial");
    expect(check).toMatchObject({ status: "ok", detail: expect.stringMatching(/^completa \(RECENT 100%, 1 mensajes en 1 lotes/) });
  });
});

describe("causa 4 — un mensaje guardado incompleto se repara con la copia completa", () => {
  const stub = (id: string) =>
    ({ key: { remoteJid: A, id, fromMe: false }, messageTimestamp: 1_700_002_000, messageStubType: 2, message: undefined }) as unknown as WAMessage;

  it("la copia completa en vivo rellena el texto del stub indescifrable", async () => {
    await emit("messages.upsert", { type: "notify", messages: [stub("X1")] });
    expect(store.readMessages(A)[0]).toMatchObject({ id: "X1", text: null, message_type: "unknown" });
    await emit("messages.upsert", { type: "notify", messages: [text("X1", "ahora sí se lee", { messageTimestamp: 1_700_002_000 } as Partial<WAMessage>)] });
    expect(store.readMessages(A)[0]).toMatchObject({ id: "X1", text: "ahora sí se lee", message_type: "conversation" });
    // Repaired text is searchable too (FTS + vector follow the update).
    expect(store.searchMessages("ahora").map((m) => m.id)).toEqual(["X1"]);
    expect((store.db.prepare(`SELECT COUNT(*) n FROM message_vectors`).get() as { n: number }).n).toBe(1);
  });

  it("la copia del historial también repara, y una copia incompleta posterior no borra la buena", async () => {
    await emit("messages.upsert", { type: "notify", messages: [stub("X2")] });
    await history({ messages: [text("X2", "llegó por historial", { messageTimestamp: 1_700_002_000 } as Partial<WAMessage>)] });
    expect(store.readMessages(A)[0]).toMatchObject({ id: "X2", text: "llegó por historial" });
    await emit("messages.upsert", { type: "append", messages: [stub("X2")] });
    expect(store.readMessages(A)[0]).toMatchObject({ id: "X2", text: "llegó por historial", message_type: "conversation" });
  });
});
