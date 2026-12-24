import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WhatsAppConnection } from "../src/core/connection.js";

/**
 * Personas per tenant. A tenant is one process with its own WACON_HOME and
 * WACON_TENANT; here each tenant is a fresh module graph loaded under its own
 * env (paths are fixed at import time, as in the real daemon), with its own
 * store and a fake WhatsApp connection that only records what would be sent.
 * Nothing touches WhatsApp.
 */

const CHAT = "51911111111@s.whatsapp.net";
const homes: string[] = [];

const PERSONA_A = `---
tenant: tienda-ana
name: Ana de la tienda
tone: cercano, de tú, frases cortas
instructions:
  - "MARCA-A: firma siempre como Ana"
  - "No ofrezcas descuentos"
limits:
  sendRateLimitPerMinute: 2
  maxMessageChars: 120
  activeHours: { start: "09:00", end: "18:00", timezone: "America/Lima" }
---
## Mi voz
- VOZ-A: escribo "holi" y cierro con 🌸
`;

const PERSONA_B = `---
tenant: estudio-beto
name: Beto del estudio
tone: formal, de usted
instructions:
  - "MARCA-B: trata siempre de usted"
limits:
  activeHours: { start: "20:00", end: "02:00", timezone: "UTC" }
---
## Mi voz
- VOZ-B: "Estimado cliente, reciba un cordial saludo"
`;

/** What `wacon init` wrote before personas had a profile: stats + body, nothing else. */
const LEGACY = `---
styleSummary: informal, tuteo
stats:
  messageCount: 42
  formality: informal
---

## Mi voz
- VOZ-GLOBAL: escribo sin tildes
`;

interface Tenant {
  home: string;
  service: InstanceType<typeof import("../src/core/service.js").WaconService>;
  store: InstanceType<typeof import("../src/core/store.js").Store>;
  persona: typeof import("../src/memory/persona.js");
  sent: { jid: string; text: string }[];
}

/** Boot one tenant: its own home, env, module graph, store and fake socket. */
async function bootTenant(tenant: string | null, opts: { persona?: string; messages?: string[] } = {}): Promise<Tenant> {
  const home = mkdtempSync(join(tmpdir(), `wacon-persona-${tenant ?? "global"}-`));
  homes.push(home);
  if (opts.persona) writeFileSync(join(home, "persona.md"), opts.persona);
  vi.stubEnv("WACON_HOME", home);
  vi.stubEnv("WACON_TENANT", tenant ?? "");
  vi.resetModules();
  const { Store } = await import("../src/core/store.js");
  const { WaconService } = await import("../src/core/service.js");
  const persona = await import("../src/memory/persona.js");

  const store = new Store(":memory:");
  (opts.messages ?? []).forEach((text, i) =>
    store.insertMessage({ id: `m${i}`, chat_jid: CHAT, sender_jid: null, from_me: i % 4 === 3 ? 0 : 1, timestamp: 1_700_000_000_000 + i * 60_000, text, message_type: "text", quoted_id: null })
  );
  const sent: Tenant["sent"] = [];
  const connection = Object.assign(new EventEmitter(), {
    state: "disconnected",
    selfJid: null,
    lastAuthError: null,
    sendText: async (jid: string, text: string) => {
      sent.push({ jid, text });
      return { id: `fake-${sent.length}` };
    },
    setPresence: async () => undefined,
  });
  const service = new WaconService(store, connection as unknown as WhatsAppConnection);
  return { home, service, store, persona, sent };
}

const messagesA = ["holi, ya llegó tu pedido", "MSG-A pásate por la tienda", "te lo guardo hasta el sábado", "gracias!", "holi de nuevo", "listo, separado", "MSG-A otra vez", "ok"];
const messagesB = ["Estimado cliente, su cita está confirmada", "MSG-B el expediente está listo", "Quedo atento a sus comentarios", "Gracias", "Reciba un cordial saludo", "MSG-B adjunto el presupuesto", "Le confirmo la reunión", "De acuerdo"];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe("personas por tenant: aislamiento", () => {
  it("prepare_reply, get_persona y get_contact_profile usan solo la persona del tenant activo", async () => {
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A, messages: messagesA });
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });

    const ra = await a.service.prepareReply(CHAT);
    const rb = await b.service.prepareReply(CHAT);

    expect(ra.persona).toMatchObject({ tenant: "tienda-ana", name: "Ana de la tienda", tone: "cercano, de tú, frases cortas" });
    expect(ra.persona?.instructions).toEqual(["MARCA-A: firma siempre como Ana", "No ofrezcas descuentos"]);
    expect(ra.persona?.body).toContain("VOZ-A");
    expect(ra.personaStatus).toMatchObject({ tenant: "tienda-ana", status: "ok", warning: null });
    // config.json allows 10/min; the persona tightens it to 2.
    expect(ra.personaStatus.limits).toEqual({
      sendRateLimitPerMinute: 2,
      maxMessageChars: 120,
      activeHours: { start: "09:00", end: "18:00", timezone: "America/Lima" },
    });

    expect(rb.persona).toMatchObject({ tenant: "estudio-beto", name: "Beto del estudio", tone: "formal, de usted" });
    expect(rb.persona?.body).toContain("VOZ-B");
    expect(rb.personaStatus.limits).toEqual({
      sendRateLimitPerMinute: 10,
      maxMessageChars: null,
      activeHours: { start: "20:00", end: "02:00", timezone: "UTC" },
    });

    // Not a field-by-field check: nothing of the other tenant anywhere in the
    // bundle an agent receives (persona, profile, recent messages, limits).
    const everythingA = JSON.stringify([ra, a.service.getPersona(), a.service.getProfile(CHAT)]);
    const everythingB = JSON.stringify([rb, b.service.getPersona(), b.service.getProfile(CHAT)]);
    // (No clock strings as markers: `now` carries the machine's time and zone.)
    for (const leak of ["MARCA-B", "VOZ-B", "Beto", "estudio-beto", "MSG-B", "de usted"]) expect(everythingA, leak).not.toContain(leak);
    for (const leak of ["MARCA-A", "VOZ-A", "Ana de la tienda", "tienda-ana", "MSG-A", "descuentos"]) expect(everythingB, leak).not.toContain(leak);
    expect(everythingA).toContain("MSG-A");
    expect(everythingB).toContain("MSG-B");
  });

  it("el recurso wacon://persona y el prompt reply_in_style muestran la persona del tenant, con límites o bloqueo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T15:00:00Z"));
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A, messages: messagesA });
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });
    const md = (t: Tenant) => t.persona.renderPersonaMarkdown(t.service.getPersona());

    const mdA = md(a);
    expect(mdA).toContain("Nombre: Ana de la tienda");
    expect(mdA).toContain("- MARCA-A: firma siempre como Ana");
    expect(mdA).toContain("VOZ-A");
    expect(mdA).toContain("Límites: 2 envíos/min, máx. 120 caracteres por mensaje, horario 09:00–18:00 America/Lima.");
    expect(mdA).not.toMatch(/MARCA-B|VOZ-B|Beto|NO se puede enviar/);

    // B is outside its window at 15:00 UTC: the agent is told before drafting.
    expect(md(b)).toMatch(/Ahora NO se puede enviar:\*\* Fuera del horario/);

    // Same renderer from the contact bundle (what reply_in_style uses).
    const { persona, personaStatus } = a.service.getProfile(CHAT);
    expect(a.persona.renderPersonaMarkdown({ ...personaStatus, persona })).toBe(mdA);

    const wrong = await bootTenant("tienda-ana", { persona: PERSONA_B });
    const mdWrong = md(wrong);
    expect(mdWrong).toMatch(/Persona NO aplicable.*'estudio-beto'/);
    expect(mdWrong).not.toMatch(/MARCA-B|VOZ-B|Beto del estudio/);
  });

  it("los perfiles de contacto que se generan quedan en el home de su tenant", async () => {
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A, messages: messagesA });
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });
    a.service.getProfile(CHAT);
    b.service.getProfile(CHAT);
    const profileA = readdirSync(join(a.home, "profiles")).map((f) => readFileSync(join(a.home, "profiles", f), "utf8")).join("\n");
    const profileB = readdirSync(join(b.home, "profiles")).map((f) => readFileSync(join(b.home, "profiles", f), "utf8")).join("\n");
    expect(profileA.length).toBeGreaterThan(0);
    expect(profileB.length).toBeGreaterThan(0);
    expect(profileA).not.toMatch(/MSG-B|Estimado/);
    expect(profileB).not.toMatch(/MSG-A|holi/);
  });

  it("una persona de otro tenant se rechaza: ni se muestra ni se aplica, y bloquea los envíos", async () => {
    // B's persona.md ends up in A's volume (a bad copy, a wrong mount...).
    const a = await bootTenant("tienda-ana", { persona: PERSONA_B, messages: messagesA });
    const ra = await a.service.prepareReply(CHAT);
    expect(ra.persona).toBeNull();
    expect(ra.personaStatus.status).toBe("refused");
    expect(ra.personaStatus.warning).toMatch(/pertenece al tenant 'estudio-beto'.*'tienda-ana'/);
    expect(ra.personaStatus.canSendNow).toBe(false);
    const leaked = JSON.stringify([ra, a.service.getPersona()]);
    for (const leak of ["MARCA-B", "VOZ-B", "Beto del estudio", "formal, de usted"]) expect(leaked, leak).not.toContain(leak);

    const r = await a.service.send(CHAT, "holi", "test");
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/Envíos bloqueados/);
    expect(a.sent).toEqual([]);
  });

  it("una persona vinculada a un tenant no se aplica en un proceso sin WACON_TENANT", async () => {
    const g = await bootTenant(null, { persona: PERSONA_A });
    const view = g.service.getPersona();
    expect(view).toMatchObject({ tenant: null, status: "refused", persona: null });
    expect(view.warning).toMatch(/no tiene WACON_TENANT/);
    expect((await g.service.send(CHAT, "holi", "test")).sent).toBe(false);
    expect(g.sent).toEqual([]);
  });

  it("un perfil inválido falla cerrado: un horario mal escrito no deja enviar a cualquier hora", async () => {
    const broken = PERSONA_A.replace('start: "09:00"', 'start: "25:00"');
    const a = await bootTenant("tienda-ana", { persona: broken });
    const view = a.service.getPersona();
    expect(view.status).toBe("refused");
    expect(view.warning).toMatch(/limits\.activeHours\.start/);
    const r = await a.service.send(CHAT, "holi", "test");
    expect(r.sent).toBe(false);
    expect(a.sent).toEqual([]);
  });
});

describe("personas por tenant: límites", () => {
  it("cada tenant aplica su propio horario en el mismo instante", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A, messages: messagesA });
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });

    // 15:00 UTC = 10:00 in Lima: A (09–18 Lima) open, B (20–02 UTC) closed.
    vi.setSystemTime(new Date("2026-12-24T15:00:00Z"));
    expect(a.service.getPersona().canSendNow).toBe(true);
    expect(b.service.getPersona()).toMatchObject({ canSendNow: false });
    expect(b.service.getPersona().blockedReason).toMatch(/Fuera del horario.*20:00–02:00 UTC.*15:00/);
    expect((await a.service.send(CHAT, "holi", "test")).sent).toBe(true);
    const rb = await b.service.send(CHAT, "Buenas tardes", "test");
    expect(rb).toMatchObject({ sent: false });
    expect(rb.reason).toMatch(/Fuera del horario/);

    // 23:30 UTC = 18:30 in Lima: now it is the other way round.
    vi.setSystemTime(new Date("2026-12-24T23:30:00Z"));
    expect((await a.service.send(CHAT, "holi", "test")).reason).toMatch(/Fuera del horario.*18:30/);
    expect((await b.service.send(CHAT, "Buenas noches", "test")).sent).toBe(true);

    expect(a.sent.map((s) => s.text)).toEqual(["holi"]);
    expect(b.sent.map((s) => s.text)).toEqual(["Buenas noches"]);
  });

  it("el horario se aplica a todo lo que sale: reacciones, stickers, archivos y notas de voz", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T15:00:00Z"));
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });
    const results = [
      await b.service.react(CHAT, "m0", "👍", "test"),
      await b.service.sendSticker(CHAT, "cualquiera", "test"),
      await b.service.sendFile(CHAT, join(b.home, "no-existe.pdf"), { caption: "adjunto" }),
      await b.service.sendVoice(CHAT, "Estimado cliente"),
    ];
    for (const r of results) {
      expect(r).toMatchObject({ sent: false });
      expect((r as { reason?: string }).reason).toMatch(/Fuera del horario/);
    }
    expect(b.sent).toEqual([]);
  });

  it("longitud máxima y ritmo de envío propios del tenant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T15:00:00Z"));
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A, messages: messagesA });
    const b = await bootTenant("estudio-beto", { persona: PERSONA_B, messages: messagesB });

    const long = "x".repeat(121);
    const tooLong = await a.service.send(CHAT, long, "test");
    expect(tooLong.sent).toBe(false);
    expect(tooLong.reason).toMatch(/demasiado largo.*121.*120/);

    expect((await a.service.send(CHAT, "uno", "test")).sent).toBe(true);
    expect((await a.service.send(CHAT, "dos", "test")).sent).toBe(true);
    const third = await a.service.send(CHAT, "tres", "test");
    expect(third.sent).toBe(false);
    expect(third.reason).toMatch(/Rate limit reached \(2\/min\)/);
    expect(a.sent.map((s) => s.text)).toEqual(["uno", "dos"]);

    // B has no length limit and keeps config.json's 10/min (at 21:00 UTC, its window).
    vi.setSystemTime(new Date("2026-12-24T21:00:00Z"));
    expect((await b.service.send(CHAT, long, "test")).sent).toBe(true);
    for (let i = 0; i < 4; i++) expect((await b.service.send(CHAT, `m${i}`, "test")).sent).toBe(true);
    expect(b.sent).toHaveLength(5);
  });
});

describe("compatibilidad con la persona global", () => {
  it("un persona.md de antes (sin perfil) sigue aplicándose igual, con o sin tenant", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T03:00:00Z"));
    for (const tenant of [null, "tienda-ana"]) {
      const t = await bootTenant(tenant, { persona: LEGACY, messages: messagesA });
      const r = await t.service.prepareReply(CHAT);
      expect(r.persona).toEqual({
        stats: { messageCount: 42, formality: "informal" },
        body: "## Mi voz\n- VOZ-GLOBAL: escribo sin tildes",
        tenant: null,
        name: null,
        tone: null,
        instructions: [],
        limits: {},
      });
      expect(r.personaStatus).toMatchObject({ tenant, status: "ok", canSendNow: true });
      expect(r.personaStatus.limits).toEqual({ sendRateLimitPerMinute: 10, maxMessageChars: null, activeHours: null });
      expect((await t.service.send(CHAT, "x".repeat(500), "test")).sent).toBe(true);
    }
  });

  it("sin persona.md todo funciona como antes: solo manda config.json", async () => {
    const t = await bootTenant("tienda-ana", { messages: messagesA });
    expect(t.service.getPersona()).toMatchObject({ status: "missing", persona: null, canSendNow: true });
    expect((await t.service.send(CHAT, "hola", "test")).sent).toBe(true);
  });

  it("wacon init (writePersonaStats) conserva el perfil, los límites y la voz escrita a mano", async () => {
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A });
    const { analyzeStyle } = await import("../src/memory/analyzer.js");
    const rows = messagesA.map((text, i) => ({ id: `s${i}`, chat_jid: CHAT, sender_jid: null, from_me: 1, timestamp: i, text, message_type: "text", quoted_id: null }));
    const stats = analyzeStyle(rows);
    a.persona.writePersonaStats(stats, ["holi"]);
    const view = a.service.getPersona();
    expect(view.status).toBe("ok");
    expect(view.persona).toMatchObject({ tenant: "tienda-ana", name: "Ana de la tienda" });
    expect(view.persona?.body).toContain("VOZ-A");
    expect(view.persona?.stats).toMatchObject({ messageCount: stats.messageCount, formality: stats.formality });
    expect(view.limits.activeHours).toEqual({ start: "09:00", end: "18:00", timezone: "America/Lima" });
  });
});

describe("wacon persona --import", () => {
  const unbound = PERSONA_A.replace("tenant: tienda-ana\n", "");

  it("instala la persona y la vincula al tenant del proceso", async () => {
    const a = await bootTenant("tienda-ana");
    const res = a.persona.importPersona(unbound);
    expect(res).toMatchObject({ status: "ok", activeTenant: "tienda-ana" });
    expect(res.persona).toMatchObject({ tenant: "tienda-ana", name: "Ana de la tienda" });
    expect(readFileSync(join(a.home, "persona.md"), "utf8")).toMatch(/^tenant: tienda-ana$/m);
    expect(a.service.getPersona().persona?.instructions[0]).toBe("MARCA-A: firma siempre como Ana");
  });

  it("rechaza la persona de otro tenant sin tocar la actual", async () => {
    const a = await bootTenant("tienda-ana", { persona: PERSONA_A });
    const before = readFileSync(join(a.home, "persona.md"), "utf8");
    expect(() => a.persona.importPersona(PERSONA_B)).toThrow(/pertenece al tenant 'estudio-beto'.*no se importa/);
    expect(readFileSync(join(a.home, "persona.md"), "utf8")).toBe(before);
  });

  it("rechaza claves mal escritas y horas inválidas antes de escribir nada", async () => {
    const a = await bootTenant("tienda-ana");
    expect(() => a.persona.importPersona(unbound.replace("limits:", "limites:"))).toThrow(/claves desconocidas.*limites/);
    expect(() => a.persona.importPersona(unbound.replace('end: "18:00"', 'end: "6pm"'))).toThrow(/HH:MM/);
    expect(() => a.persona.importPersona(unbound.replace('timezone: "America/Lima"', 'timezone: "Marte/Olympus"'))).toThrow(/zona horaria/);
    expect(() => a.persona.importPersona(unbound.replace("maxMessageChars: 120", "maxMessageChars: 0"))).toThrow(/maxMessageChars/);
    expect(existsSync(join(a.home, "persona.md"))).toBe(false);
  });

  it("el ejemplo que documentamos (deploy/tenant/persona.example.md) es válido", async () => {
    const a = await bootTenant("ana");
    const res = a.persona.importPersona(readFileSync(new URL("../deploy/tenant/persona.example.md", import.meta.url), "utf8"));
    expect(res.persona).toMatchObject({ tenant: "ana", name: "Ana (tienda de ropa)" });
    expect(res.persona?.instructions).toHaveLength(3);
    expect(res.persona?.limits).toEqual({
      sendRateLimitPerMinute: 5,
      maxMessageChars: 600,
      activeHours: { start: "09:00", end: "20:00", timezone: "America/Lima" },
    });
  });

  it("acepta horas sin comillas (YAML las lee como números en base 60)", async () => {
    const a = await bootTenant("tienda-ana");
    const res = a.persona.importPersona(unbound.replace('{ start: "09:00", end: "18:00", timezone: "America/Lima" }', "{ start: 9:30, end: 18:00 }"));
    expect(res.persona?.limits.activeHours).toEqual({ start: "09:30", end: "18:00" });
  });

  it("conserva las estadísticas aprendidas de este tenant, nunca las de otro", async () => {
    const own = LEGACY.replace("styleSummary: informal, tuteo", "tenant: tienda-ana\nstyleSummary: informal, tuteo");
    const a = await bootTenant("tienda-ana", { persona: own });
    expect(a.persona.importPersona(unbound).persona?.stats).toEqual({ messageCount: 42, formality: "informal" });

    const foreign = LEGACY.replace("styleSummary: informal, tuteo", "tenant: estudio-beto\nstyleSummary: informal, tuteo");
    const b = await bootTenant("tienda-ana", { persona: foreign });
    const res = b.persona.importPersona(unbound);
    expect(res.persona?.stats).toBeNull();
    expect(readFileSync(join(b.home, "persona.md"), "utf8")).not.toContain("estudio-beto");
  });
});

describe("guardrails: ventana horaria y límites efectivos", () => {
  it("la ventana incluye el inicio, excluye el fin y puede cruzar la medianoche", async () => {
    const { sendWindow } = await import("../src/core/guardrails.js");
    const day = { start: "09:00", end: "18:00", timezone: "UTC" };
    const night = { start: "22:00", end: "06:00", timezone: "UTC" };
    const at = (hhmm: string) => new Date(`2026-12-24T${hhmm}:00Z`);
    expect(sendWindow(day, at("09:00")).open).toBe(true);
    expect(sendWindow(day, at("17:59")).open).toBe(true);
    expect(sendWindow(day, at("18:00")).open).toBe(false);
    expect(sendWindow(day, at("08:59")).open).toBe(false);
    expect(sendWindow(night, at("23:00")).open).toBe(true);
    expect(sendWindow(night, at("05:59")).open).toBe(true);
    expect(sendWindow(night, at("06:00")).open).toBe(false);
    expect(sendWindow(night, at("12:00"))).toEqual({ open: false, localTime: "12:00" });
    expect(sendWindow({ start: "09:00", end: "18:00", timezone: "America/Lima" }, at("13:00")).localTime).toBe("08:00");
  });

  it("una persona puede endurecer el ritmo de config.json pero nunca relajarlo", async () => {
    const home = mkdtempSync(join(tmpdir(), "wacon-limits-"));
    homes.push(home);
    vi.stubEnv("WACON_HOME", home);
    vi.resetModules();
    const { effectiveLimits } = await import("../src/core/guardrails.js");
    const { loadConfig } = await import("../src/core/config.js");
    const config = loadConfig();
    const doc = (limits: object) => ({ stats: null, body: "", tenant: null, name: null, tone: null, instructions: [], limits });
    expect(effectiveLimits(config, doc({ sendRateLimitPerMinute: 30 })).sendRateLimitPerMinute).toBe(10);
    expect(effectiveLimits(config, doc({ sendRateLimitPerMinute: 3 })).sendRateLimitPerMinute).toBe(3);
    expect(effectiveLimits(config, null)).toEqual({ sendRateLimitPerMinute: 10, maxMessageChars: null, activeHours: null });
  });
});
