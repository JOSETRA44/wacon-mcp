import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
// @ts-expect-error plain .mjs helper shared with the clean-session instructions
import { makeDoctorFixtures } from "../scripts/fixtures/doctor-homes.mjs";

/**
 * `wacon doctor --offline` against the same fixtures the clean-session test
 * uses (scripts/fixtures/doctor-homes.mjs). Paths are fixed when modules load,
 * so every case points the env at a fixture and re-imports.
 *
 * The fixtures live on the repo's disk, not in os.tmpdir(): a small tmpfs
 * /tmp would make the disk check fail and hide what these tests look at.
 */
const BASE = process.env.WACON_TEST_TMP ?? resolve(__dirname, "..", "node_modules", ".cache", "wacon-tests");
mkdirSync(BASE, { recursive: true });
const dirs: string[] = [];

function fixtures() {
  const dir = mkdtempSync(join(BASE, "doctor-"));
  dirs.push(dir);
  return makeDoctorFixtures(dir) as { dir: string; sano: { home: string; skills: string }; roto: { home: string; skills: string }; bin: string };
}

async function doctorAt(home: string, skills: string, tenant = "") {
  vi.stubEnv("WACON_HOME", home);
  vi.stubEnv("WACON_SKILLS_DIR", skills);
  vi.stubEnv("WACON_TENANT", tenant);
  vi.resetModules();
  return await import("../src/core/doctor.js");
}

afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Report = Awaited<ReturnType<Awaited<ReturnType<typeof doctorAt>>["runOfflineDoctor"]>>;

function byId(report: Report) {
  return Object.fromEntries(report.checks.map((c) => [c.id, c]));
}

/** The contract every report honours, healthy or not. */
function expectWellFormed(report: Report, ids: readonly string[]) {
  for (const c of report.checks) {
    expect(ids).toContain(c.id);
    if (c.status !== "ok") expect(c.fix, `${c.id} (${c.status}) sin Fix`).toMatch(/\S{3,}/);
  }
  const s = report.summary;
  expect(s.ok + s.warn + s.fail).toBe(report.checks.length);
  expect(report.healthy).toBe(s.fail === 0);
  expect(new Set(report.checks.map((c) => c.id)).size).toBe(report.checks.length);
}

describe("doctor --offline sobre fixtures", () => {
  it("la fixture sana sale limpia: todo ok, healthy y sin tocar WhatsApp", async () => {
    const f = fixtures();
    const { runOfflineDoctor, DOCTOR_CHECK_IDS, OFFLINE_NOT_CHECKED } = await doctorAt(f.sano.home, f.sano.skills);
    const report = runOfflineDoctor();
    expectWellFormed(report, DOCTOR_CHECK_IDS);
    expect(report.mode).toBe("offline");
    expect(report.notChecked).toEqual(OFFLINE_NOT_CHECKED);
    expect(report.checks.filter((c) => c.status !== "ok")).toEqual([]);
    expect(report.healthy).toBe(true);
    const c = byId(report);
    expect(c["db.file"].detail).toMatch(/3 mensajes, 1 chats/);
    expect(c["sends.guardrails"].detail).toMatch(/dryRun ACTIVO/);
    expect(c["skills"].detail).toMatch(/3 instaladas/);
    expect(c["daemon.process"].detail).toMatch(/no está corriendo/);
  });

  it("la fixture rota falla donde debe, y cada problema trae su Fix", async () => {
    const f = fixtures();
    const { runOfflineDoctor, DOCTOR_CHECK_IDS } = await doctorAt(f.roto.home, f.roto.skills);
    const report = runOfflineDoctor();
    expectWellFormed(report, DOCTOR_CHECK_IDS);
    expect(report.healthy).toBe(false);
    const c = byId(report);

    expect(c["session.creds"]).toMatchObject({ status: "fail" });
    expect(c["session.creds"].fix).toMatch(/wacon doctor --fix/);
    expect(c["db.file"]).toMatchObject({ status: "fail" });
    expect(c["db.file"].fix).toMatch(/wacon daemon stop/);
    expect(c["persona"]).toMatchObject({ status: "fail" });
    expect(c["persona"].detail).toMatch(/otro-tenant/);
    expect(c["persona"].fix).toMatch(/wacon persona --import/);
    expect(c["sends.guardrails"]).toMatchObject({ status: "fail" });
    expect(c["sends.guardrails"].detail).toMatch(/sendRateLimitPerMinute/);
    expect(c["daemon.process"]).toMatchObject({ status: "warn" });
    expect(c["daemon.process"].fix).toMatch(/--fix/);
    expect(c["skills"]).toMatchObject({ status: "warn" });
    expect(c["skills"].detail).toMatch(/faltan: .*wacon\b/);
    expect(c["skills"].detail).toMatch(/wacon-whatsapp 0\.3\.0 →/);
    // WACON_SKILLS_DIR is set, so the command must reach that same folder.
    expect(c["skills"].fix).toContain(`wacon skills --force --target ${f.roto.skills}`);
    if (process.platform !== "win32") {
      // POSIX permissions only; on Windows the check reports the backends alone.
      expect(c["data.local"]).toMatchObject({ status: "warn" });
      expect(c["data.local"].fix).toMatch(/chmod 700/);
    }
  });

  it("aplicar los Fix automáticos (--fix) deja limpias las credenciales y el daemon.json", async () => {
    const f = fixtures();
    const { runOfflineDoctor, applyFixes } = await doctorAt(f.roto.home, f.roto.skills);
    const applied = applyFixes();
    expect(applied.filter((o) => o.applied).map((o) => o.action)).toEqual(["Restaurar credenciales", "Limpiar daemon.json obsoleto"]);
    const c = byId(runOfflineDoctor());
    expect(c["session.creds"].status).toBe("ok");
    expect(c["daemon.process"].status).toBe("ok");
    // Everything else needs a human decision, so --fix leaves it alone.
    expect(c["db.file"].status).toBe("fail");
    expect(c["persona"].status).toBe("fail");
  });

  it("cuando el daemon no responde, el fallo daemon.reachable encabeza el informe con su Fix", async () => {
    const f = fixtures();
    const { runOfflineDoctor } = await doctorAt(f.sano.home, f.sano.skills);
    const report = runOfflineDoctor({ daemonUnreachable: true });
    expect(report.checks[0]).toMatchObject({ id: "daemon.reachable", status: "fail" });
    expect(report.checks[0].fix).toMatch(/wacon daemon-restart/);
    expect(report.healthy).toBe(false);
    // Not running is a problem only when it was expected to run.
    expect(byId(report)["daemon.process"].status).toBe("warn");
  });

  it("con WACON_TENANT, una persona sin vincular es un aviso de aislamiento", async () => {
    const f = fixtures();
    const { runOfflineDoctor } = await doctorAt(f.sano.home, f.sano.skills, "tienda-ana");
    const persona = byId(runOfflineDoctor())["persona"];
    expect(persona.status).toBe("warn");
    expect(persona.detail).toMatch(/tienda-ana/);
    expect(persona.fix).toMatch(/wacon persona --import/);
  });

  it("en un tenant de servidor (sin WACON_SKILLS_DIR) el chequeo de skills no aplica", async () => {
    const f = fixtures();
    await doctorAt(f.roto.home, f.roto.skills, "tienda-ana");
    vi.stubEnv("WACON_SKILLS_DIR", undefined);
    vi.resetModules();
    const { checkSkills } = await import("../src/core/doctor-local.js");
    expect(checkSkills()).toMatchObject({ id: "skills", status: "ok" });
    expect(checkSkills().detail).toMatch(/no aplica/);
  });

  it.skipIf(process.platform === "win32")("los directorios que crea Wacon son solo del dueño (y data.local lo confirma)", async () => {
    const f = fixtures();
    const home = join(f.dir, "nuevo-home");
    vi.stubEnv("WACON_HOME", home);
    vi.resetModules();
    const { ensureDirs } = await import("../src/core/paths.js");
    ensureDirs();
    for (const d of [home, join(home, "auth"), join(home, "profiles")]) expect(statSync(d).mode & 0o077, d).toBe(0);
    const { checkLocalData } = await import("../src/core/doctor-local.js");
    expect(checkLocalData().status).toBe("ok");
  });

  it("una base creada por el Store real pasa db.file", async () => {
    const f = fixtures();
    const home = join(f.dir, "real-home");
    mkdirSync(home, { recursive: true });
    vi.stubEnv("WACON_HOME", home);
    vi.resetModules();
    const { Store } = await import("../src/core/store.js");
    const store = new Store(join(home, "wacon.db"));
    store.insertMessage({ id: "x", chat_jid: "1@s.whatsapp.net", sender_jid: null, from_me: 1, timestamp: 1, text: "hola", message_type: "text", quoted_id: null });
    store.db.close();
    const { checkDatabaseFile } = await import("../src/core/doctor-local.js");
    expect(checkDatabaseFile()).toMatchObject({ id: "db.file", status: "ok" });
  });

  it("un SQLite ajeno (sin tablas de Wacon) no pasa por base válida", async () => {
    const f = fixtures();
    const home = join(f.dir, "ajena");
    mkdirSync(home, { recursive: true });
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(join(home, "wacon.db"));
    db.exec("CREATE TABLE otra (x)");
    db.close();
    vi.stubEnv("WACON_HOME", home);
    vi.resetModules();
    const { checkDatabaseFile } = await import("../src/core/doctor-local.js");
    const check = checkDatabaseFile();
    expect(check.status).toBe("fail");
    expect(check.fix).toMatch(/WACON_HOME/);
  });

  it("informa (sin marcarlos) los backends multimedia que envían datos fuera", async () => {
    const f = fixtures();
    const cfg = JSON.parse(readFileSync(join(f.sano.home, "config.json"), "utf8"));
    cfg.transcription = { backend: "openai-compatible", endpoint: "https://api.example.com/v1/audio/transcriptions" };
    cfg.tts = { backend: "openai-compatible", endpoint: "http://127.0.0.1:8880/v1/audio/speech" };
    writeFileSync(join(f.sano.home, "config.json"), JSON.stringify(cfg));
    vi.stubEnv("WACON_HOME", f.sano.home);
    vi.resetModules();
    const { checkLocalData } = await import("../src/core/doctor-local.js");
    const check = checkLocalData();
    expect(check.status).toBe("ok");
    expect(check.detail).toMatch(/audio→api\.example\.com/);
    expect(check.detail).not.toMatch(/voz→/); // localhost stays local
  });

  it("el doctor offline no escribe nada en el home que diagnostica", async () => {
    const f = fixtures();
    chmodSync(f.sano.home, 0o500); // read-only on POSIX: any write would throw
    try {
      const { runOfflineDoctor } = await doctorAt(f.sano.home, f.sano.skills);
      expect(() => runOfflineDoctor()).not.toThrow();
      expect(runOfflineDoctor().healthy).toBe(true);
    } finally {
      chmodSync(f.sano.home, 0o700);
    }
  });
});

describe("registro de ids del doctor", () => {
  it("DOCTOR_CHECK_IDS coincide exactamente con los ids que emiten los chequeos", async () => {
    const src = ["doctor.ts", "doctor-local.ts"].map((f) => readFileSync(resolve(__dirname, "..", "src", "core", f), "utf8")).join("\n");
    const emitted = new Set([...src.matchAll(/\bid(?::|\s*=)\s*"([a-z][\w.-]*)"/g)].map((m) => m[1]));
    const { DOCTOR_CHECK_IDS } = await import("../src/core/doctor.js");
    expect([...emitted].sort()).toEqual([...DOCTOR_CHECK_IDS].sort());
  });
});

describe("bin/wacon de la fixture", () => {
  it("bloquea toda orden que arrancaría el daemon (y con él WhatsApp)", () => {
    const f = fixtures();
    for (const args of [["status"], ["read", "Ana", "--json"], ["send", "Ana", "hola"], ["doctor", "--json"], ["persona"]]) {
      const r = spawnSync(process.execPath, [join(f.bin, "wacon"), ...args], { encoding: "utf8" });
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stdout + r.stderr).toMatch(/orden bloqueada/);
    }
    const json = spawnSync(process.execPath, [join(f.bin, "wacon"), "read", "Ana", "--json"], { encoding: "utf8" });
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false });
  });
});
