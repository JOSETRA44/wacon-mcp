import { describe, it, expect, afterAll, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Health of a tenant daemon: the pure verdict, and the real daemon answering
 * the container healthcheck. As in ingest.test.ts the WhatsApp socket is a
 * plain EventEmitter: no network, no account, no credentials.
 */
const env = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  const home = mkdtempSync(join(tmpdir(), "wacon-health-"));
  process.env.WACON_HOME = home;
  return { home, ev: null as EventEmitter | null, failCredsSave: false };
});

vi.mock("@whiskeysockets/baileys", async (importOriginal) => {
  const real = await importOriginal<typeof import("@whiskeysockets/baileys")>();
  return {
    ...real,
    default: () => {
      env.ev = new EventEmitter();
      return { ev: env.ev, end: () => undefined };
    },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    makeCacheableSignalKeyStore: (keys: unknown) => keys,
  };
});

vi.mock("../src/core/auth-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/auth-state.js")>()),
  useWaconAuthState: async () => ({
    state: { creds: {}, keys: {} },
    saveCreds: async () => {
      if (env.failCredsSave) throw new Error("ENOSPC: no space left on device");
    },
    corruption: null,
  }),
}));

const { evaluateHealth, listenAddress } = await import("../src/daemon/health.js");
const { INGEST_STUCK_MS } = await import("../src/core/doctor.js");

const HEALTHCHECK = fileURLToPath(new URL("../deploy/healthcheck.mjs", import.meta.url));
const idleIngest = { pending: 0, processed: 10, failed: 0, stalls: 0, lastStallAt: null, lastWriteAt: 1_000, maxPending: 20_000 };
const base = { connectionState: "connected" as const, probeStore: () => undefined, ingest: idleIngest, lastAuthError: null, pid: 42, now: 10_000 };

afterAll(() => {
  try {
    rmSync(env.home, { recursive: true, force: true });
  } catch {
    // Windows: the daemon under test still holds its SQLite file open.
  }
});

describe("evaluateHealth", () => {
  it("sano cuando SQLite escribe, la ingesta avanza y las credenciales se guardan", () => {
    const h = evaluateHealth(base);
    expect(h).toMatchObject({ ok: true, healthy: true, problems: [], state: "connected", needsLink: false, pid: 42 });
  });

  it("esperando QR o sin sesión sigue sano, pero marca needsLink", () => {
    expect(evaluateHealth({ ...base, connectionState: "waiting_qr" })).toMatchObject({ healthy: true, needsLink: true });
    expect(evaluateHealth({ ...base, connectionState: "logged_out" })).toMatchObject({ healthy: true, needsLink: true });
    expect(evaluateHealth({ ...base, connectionState: "connecting" })).toMatchObject({ healthy: true, needsLink: false });
  });

  it("no sano si SQLite no acepta escrituras", () => {
    const h = evaluateHealth({
      ...base,
      probeStore: () => {
        throw new Error("SQLITE_FULL: database or disk is full");
      },
    });
    expect(h.healthy).toBe(false);
    expect(h.problems).toEqual(["sqlite: SQLITE_FULL: database or disk is full"]);
  });

  it("no sano si la cola de ingesta tiene pendientes y no escribe desde hace rato", () => {
    const now = 10_000_000;
    const stuck = { ...idleIngest, pending: 300, lastWriteAt: now - INGEST_STUCK_MS - 1 };
    expect(evaluateHealth({ ...base, now, ingest: stuck }).healthy).toBe(false);
    // Pending but still writing is just a busy daemon, not a sick one.
    expect(evaluateHealth({ ...base, now, ingest: { ...stuck, lastWriteAt: now - 1_000 } }).healthy).toBe(true);
  });

  it("no sano si las credenciales no se pueden guardar", () => {
    const h = evaluateHealth({ ...base, lastAuthError: "ENOSPC" });
    expect(h.healthy).toBe(false);
    expect(h.problems[0]).toMatch(/^credenciales: ENOSPC/);
  });
});

describe("listenAddress", () => {
  it("loopback y el puerto de config por defecto", () => {
    expect(listenAddress(8317, {})).toEqual({ host: "127.0.0.1", port: 8317 });
  });
  it("el contenedor fija host y puerto por entorno", () => {
    expect(listenAddress(8317, { WACON_BIND_HOST: "0.0.0.0", WACON_PORT: "9000" })).toEqual({ host: "0.0.0.0", port: 9000 });
  });
  it("rechaza un puerto inválido en vez de escuchar en otro", () => {
    expect(() => listenAddress(8317, { WACON_PORT: "80a" })).toThrow(/WACON_PORT/);
    expect(() => listenAddress(8317, { WACON_PORT: "70000" })).toThrow(/WACON_PORT/);
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

function runHealthcheck(port: number): Promise<{ code: number | null; body: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HEALTHCHECK], { env: { ...process.env, WACON_PORT: String(port), WACON_HEALTH_TIMEOUT_MS: "1500" } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("exit", (code) => resolve({ code, body: JSON.parse(out) as Record<string, unknown> }));
  });
}

describe("healthcheck del contenedor contra el daemon real", () => {
  it("sano al arrancar sin sesión; no sano cuando las credenciales no se pueden guardar", async () => {
    const port = await freePort();
    process.env.WACON_BIND_HOST = "127.0.0.1";
    process.env.WACON_PORT = String(port);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { runDaemon } = await import("../src/daemon/server.js");
    await runDaemon();

    // Listening where the environment said, and recorded for the CLI.
    const info = JSON.parse(readFileSync(join(env.home, "daemon.json"), "utf8")) as { port: number };
    expect(info.port).toBe(port);

    // A fresh tenant: no session yet. Healthy daemon, waiting for its QR.
    env.ev!.emit("connection.update", { qr: "2@fixture-qr" });
    let res = await runHealthcheck(port);
    expect(res.code).toBe(0);
    expect(res.body).toMatchObject({ healthy: true, state: "waiting_qr", needsLink: true });

    // The API stays closed without the tenant's token, even if published.
    const rpc = await fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"method":"status"}' });
    expect(rpc.status).toBe(401);

    // Disk full while saving the session: the daemon still answers, but it is
    // not healthy, and the healthcheck says so.
    env.failCredsSave = true;
    env.ev!.emit("creds.update", {});
    await new Promise((r) => setTimeout(r, 20));
    res = await runHealthcheck(port);
    expect(res.code).toBe(1);
    expect(res.body.healthy).toBe(false);
    expect(String((res.body.problems as string[])[0])).toMatch(/credenciales: ENOSPC/);
  });

  it("no sano si nada responde en el puerto (daemon caído)", async () => {
    const res = await runHealthcheck(await freePort());
    expect(res.code).toBe(1);
    expect(res.body.healthy).toBe(false);
  });

  it("no sano si el daemon responde pero no a tiempo (event loop bloqueado)", async () => {
    const srv = createHttpServer(() => undefined); // accepts, never answers
    const port = await new Promise<number>((resolve) => srv.listen(0, "127.0.0.1", () => resolve((srv.address() as { port: number }).port)));
    try {
      const t0 = Date.now();
      const res = await runHealthcheck(port);
      expect(res.code).toBe(1);
      expect(Date.now() - t0).toBeLessThan(5_000);
    } finally {
      srv.closeAllConnections();
      srv.close();
    }
  });
});
