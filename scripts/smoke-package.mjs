// Run against an installed tarball, without linking or sending WhatsApp messages.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** Preloaded into the daemon: refuse any connection that is not to this machine, before DNS. */
const OFFLINE = `
import net from "node:net";
const connect = net.Socket.prototype.connect;
const local = new Set(["127.0.0.1", "localhost", "::1"]);
net.Socket.prototype.connect = function (...args) {
  let first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof first !== "object" || first === null) first = typeof first === "string" && isNaN(Number(first)) ? { path: first } : { port: first, host: args[1] };
  const host = first.path ? null : (first.host ?? "localhost");
  if (host !== null && !local.has(host)) {
    process.stderr.write("[smoke] refused outbound connection to " + host + "\\n");
    process.nextTick(() => this.destroy(new Error("smoke: network disabled (" + host + ")")));
    return this;
  }
  return connect.apply(this, args);
};
`;

if (!process.argv[2]) throw new Error("Usage: node scripts/smoke-package.mjs <installed-package-directory>");
const root = resolve(process.argv[2]);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const cli = join(root, pkg.bin.wacon);
const home = mkdtempSync(join(tmpdir(), "wacon-package-"));
const env = Object.fromEntries(Object.entries({ ...process.env, WACON_HOME: home, WACON_SKIP_POSTINSTALL: "1" }).filter(([, value]) => value !== undefined));
const client = new Client({ name: "package-smoke", version: "1.0.0" });
let transport;
try {
  assert.equal(execFileSync(process.execPath, [cli, "--version"], { env, encoding: "utf8", timeout: 15000 }).trim(), pkg.version);
  assert.match(execFileSync(process.execPath, [cli, "--help"], { env, encoding: "utf8", timeout: 15000 }), /mcp/);
  for (const file of ["dist/daemon.js", "assets/stickers/cats/manifest.json", "skills/wacon/SKILL.md", "skills/wacon/references/doctor.md", "skills/wacon/references/personas-y-tenants.md", "skills/wacon-whatsapp/SKILL.md", "skills/wacon-knowledge/SKILL.md", "scripts/postinstall.mjs"]) {
    assert.ok(existsSync(join(root, file)), `Missing package asset: ${file}`);
  }
  // No native SQLite any more: the store runs on Node's built-in node:sqlite.
  const require = createRequire(join(root, "package.json"));
  assert.throws(() => require.resolve("better-sqlite3"), "better-sqlite3 is installed again");
  await checkStore();

  transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, stderr: "inherit" });
  await client.connect(transport, { timeout: 15000 });
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const { tools } = await client.listTools({}, { timeout: 15000 });
  assert.ok(tools.some(tool => tool.name === "send_message"));
  assert.ok(tools.some(tool => tool.name === "read_messages"));
  assert.ok(tools.every(tool => tool.inputSchema.type === "object"));
  console.log(`${pkg.name}@${pkg.version}: CLI, SQLite store (node:sqlite), assets and MCP handshake passed (${tools.length} tools).`);
} finally {
  await client.close();
  if (transport) await transport.close();
  rmSync(home, { recursive: true, force: true });
}

/**
 * Run the installed daemon (the only process that opens the store) on a
 * database written by better-sqlite3 13.2.0, and read it back through the
 * RPC. Every outbound connection is refused before DNS or connect, so the
 * daemon's WhatsApp start goes nowhere: no network, no account.
 */
async function checkStore() {
  const storeHome = mkdtempSync(join(tmpdir(), "wacon-package-store-"));
  copyFileSync(fileURLToPath(new URL("../tests/fixtures/better-sqlite3-v13.db", import.meta.url)), join(storeHome, "wacon.db"));
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(OFFLINE)}`, join(root, "dist/daemon.js")], {
    env: { ...env, WACON_HOME: storeHome, WACON_PORT: String(port), WACON_BIND_HOST: "127.0.0.1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  try {
    let health;
    for (const deadline = Date.now() + 20000; !health && Date.now() < deadline; ) {
      if (child.exitCode !== null) throw new Error(`daemon exited (${child.exitCode}):\n${stderr}`);
      health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.json(), () => undefined);
      if (!health) await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(health, `daemon did not answer /health:\n${stderr}`);
    // /health writes to SQLite; only the WhatsApp side may be unhealthy here.
    assert.ok(!health.problems.some((p) => p.startsWith("sqlite")), `store problem: ${JSON.stringify(health.problems)}`);
    const { token } = JSON.parse(readFileSync(join(storeHome, "daemon.json"), "utf8"));
    const rpc = async (method, args = []) => {
      const res = await fetch(`http://127.0.0.1:${port}/rpc`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ method, args }) });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return body.result;
    };
    const chats = await rpc("listChats");
    assert.deepEqual(chats.map((c) => c.display_name), ["Ana"]);
    assert.ok(!/ExperimentalWarning/.test(stderr), `node:sqlite warning leaked to stderr:\n${stderr}`);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
    rmSync(storeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}
