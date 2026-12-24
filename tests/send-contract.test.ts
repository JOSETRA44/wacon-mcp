import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WhatsAppConnection } from "../src/core/connection.js";

/**
 * The daemon-side backstops the skill contract (skills/wacon, rules 1, 2 and
 * 5) points at: whatever an agent decides, blockedChats, allowedChats and
 * dryRun are applied on every send. A fake socket records what would have
 * gone out; nothing touches WhatsApp.
 */
const ANA = "51911111111@s.whatsapp.net";
const BETO = "51922222222@s.whatsapp.net";
const homes: string[] = [];

async function boot(config: object, persona?: string) {
  const home = mkdtempSync(join(tmpdir(), "wacon-contract-"));
  homes.push(home);
  writeFileSync(join(home, "config.json"), JSON.stringify(config));
  if (persona) writeFileSync(join(home, "persona.md"), persona);
  vi.stubEnv("WACON_HOME", home);
  vi.stubEnv("WACON_TENANT", "");
  vi.resetModules();
  const { Store } = await import("../src/core/store.js");
  const { WaconService } = await import("../src/core/service.js");
  const store = new Store(":memory:");
  const wire: string[] = [];
  const connection = Object.assign(new EventEmitter(), {
    state: "connected",
    selfJid: null,
    lastAuthError: null,
    sendText: async (jid: string) => {
      wire.push(jid);
      return { id: `fake-${wire.length}` };
    },
    setPresence: async () => undefined,
  });
  const service = new WaconService(store, connection as unknown as WhatsAppConnection);
  const sentLog = () => store.db.prepare("SELECT chat_jid, dry_run FROM sent_log ORDER BY id").all() as { chat_jid: string; dry_run: number }[];
  return { service, wire, sentLog };
}

afterEach(() => vi.unstubAllEnvs());
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe("contrato de envío: lo que el daemon impone siempre", () => {
  it("dryRun: el envío se audita en sent_log pero no sale al socket, y el resultado lo dice", async () => {
    const t = await boot({ dryRun: true });
    const r = await t.service.send(ANA, "hola", "test-agent");
    expect(r).toMatchObject({ sent: false, dryRun: true });
    expect(r.reason).toMatch(/NOT sent/);
    expect(t.wire).toEqual([]);
    expect(t.sentLog()).toEqual([{ chat_jid: ANA, dry_run: 1 }]);
  });

  it("allowedChats: fuera de la lista no se envía ni se registra como enviado", async () => {
    const t = await boot({ allowedChats: [ANA] });
    expect(await t.service.send(BETO, "hola", "test-agent")).toMatchObject({ sent: false });
    expect(t.wire).toEqual([]);
    expect(await t.service.send(ANA, "hola", "test-agent")).toMatchObject({ sent: true, dryRun: false });
    expect(t.wire).toEqual([ANA]);
    expect(t.sentLog()).toEqual([{ chat_jid: ANA, dry_run: 0 }]);
  });

  it("blockedChats: bloqueado siempre, aunque esté también en allowedChats", async () => {
    const t = await boot({ allowedChats: [ANA], blockedChats: [ANA] });
    const r = await t.service.send(ANA, "hola", "test-agent");
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/blockedChats/);
    expect(t.wire).toEqual([]);
  });

  it("una persona de otro tenant bloquea el envío antes que cualquier otra regla", async () => {
    const t = await boot({}, "---\ntenant: otro-tenant\n---\n## Mi voz\n- hola\n");
    const r = await t.service.send(ANA, "hola", "test-agent");
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/otro-tenant/);
    expect(t.wire).toEqual([]);
    expect(t.sentLog()).toEqual([]);
  });
});
