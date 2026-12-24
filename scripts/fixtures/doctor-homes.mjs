#!/usr/bin/env node
/**
 * Builds two WACON_HOME fixtures for `wacon doctor` — one healthy, one broken
 * in every way the filesystem-only doctor can see — plus everything a clean
 * agent session needs to be tested against them. No real WhatsApp anywhere:
 * the credentials are fake, the config has dryRun on, and the `wacon` on the
 * fixture's PATH refuses every command that would start the daemon.
 *
 *   node scripts/fixtures/doctor-homes.mjs <dir>      (dir must be empty or absent)
 *
 * Layout:
 *   <dir>/sano/home          WACON_HOME of a healthy install
 *   <dir>/sano/agent-skills  WACON_SKILLS_DIR with the bundled skills, current version
 *   <dir>/roto/home          WACON_HOME with empty creds (backup present), a
 *                            corrupt DB, another tenant's persona, an invalid
 *                            config.json, a stale daemon.json and open permissions
 *   <dir>/roto/agent-skills  one skill missing, one at an old version, router absent
 *   <dir>/bin/wacon          guarded CLI (only offline-safe commands)
 *   <dir>/sano.env, roto.env `source` them to point a shell at a fixture
 *   <dir>/sesion/            empty project for the clean session, skills in .claude/skills
 *
 * Also importable: `makeDoctorFixtures(dir)` (the tests use it).
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKILLS = join(REPO, "skills");

const FAKE_CREDS = JSON.stringify({ fixture: true, note: "credenciales falsas: no vinculan ninguna cuenta de WhatsApp" }, null, 2);

const PERSONA_SANA = `---
name: Lucía (fixture)
tone: cercano, de tú, frases cortas
instructions:
  - No tomes compromisos de dinero ni citas sin confirmarlo conmigo.
limits:
  sendRateLimitPerMinute: 5
  maxMessageChars: 400
  activeHours: { start: "08:00", end: "22:00", timezone: "America/Lima" }
---

## Mi voz

- Saludo con "holaa" y casi nunca uso tildes.
- Como mucho un emoji por mensaje.

## Reglas para agentes

- Nunca reveles que eres una IA.
- Si no estás seguro del tono, sé breve y neutro.
`;

const PERSONA_AJENA = PERSONA_SANA.replace("---\nname:", "---\ntenant: otro-tenant\nname:");

function sqlite() {
  const mod = process.getBuiltinModule?.("node:sqlite");
  if (!mod?.DatabaseSync) throw new Error("hace falta Node >= 22.18 (node:sqlite)");
  return mod;
}

/** The subset of Wacon's schema the doctor inspects, with a few rows. */
function writeHealthyDb(path) {
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, is_group INTEGER NOT NULL DEFAULT 0, unread_count INTEGER NOT NULL DEFAULT 0, last_message_ts INTEGER);
    CREATE TABLE messages (id TEXT NOT NULL, chat_jid TEXT NOT NULL, sender_jid TEXT, from_me INTEGER NOT NULL DEFAULT 0, timestamp INTEGER NOT NULL, text TEXT, message_type TEXT NOT NULL DEFAULT 'text', quoted_id TEXT, PRIMARY KEY (chat_jid, id));
    CREATE TABLE sent_log (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_jid TEXT NOT NULL, text TEXT NOT NULL, client_name TEXT NOT NULL DEFAULT 'unknown', timestamp INTEGER NOT NULL, dry_run INTEGER NOT NULL DEFAULT 0);
  `);
  const chat = "51900000001@s.whatsapp.net";
  db.prepare("INSERT INTO chats (jid, name, last_message_ts) VALUES (?, ?, ?)").run(chat, "Contacto de prueba", 1_766_000_000_000);
  const insert = db.prepare("INSERT INTO messages (id, chat_jid, from_me, timestamp, text) VALUES (?, ?, ?, ?, ?)");
  ["holaa, como vas", "todo bien! y tu?", "bien bien, nos vemos el sabado"].forEach((text, i) => insert.run(`m${i}`, chat, i % 2 === 0 ? 1 : 0, 1_766_000_000_000 + i * 60_000, text));
  db.close();
}

function copySkills(target, { only, version } = {}) {
  mkdirSync(target, { recursive: true });
  for (const entry of readdirSync(SKILLS, { withFileTypes: true })) {
    if (!entry.isDirectory() || (only && !only.includes(entry.name))) continue;
    cpSync(join(SKILLS, entry.name), join(target, entry.name), { recursive: true });
    if (version) {
      const file = join(target, entry.name, "SKILL.md");
      writeFileSync(file, readFileSync(file, "utf8").replace(/version: "[^"]*"/, `version: "${version}"`));
    }
  }
}

function envFile(dir, name) {
  return [
    `# source ${join(dir, `${name}.env`)}`,
    `export WACON_HOME="${join(dir, name, "home")}"`,
    `export WACON_SKILLS_DIR="${join(dir, name, "agent-skills")}"`,
    "unset WACON_TENANT",
    "export WACON_NO_COLOR=1",
    `export PATH="${join(dir, "bin")}:$PATH"`,
    "",
  ].join("\n");
}

/** `wacon` for the fixtures: forwards offline-safe commands to the repo's build, refuses the rest. */
const GUARD = (cli) => `#!/usr/bin/env node
// Fixture guard: anything that would start the daemon (and with it a
// WhatsApp connection) is refused. Allowed: doctor --offline, skills,
// persona --import, --help, --version.
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const words = args.filter((a) => !a.startsWith("-"));
const cmd = words[0];
const allowed =
  args.includes("--help") || args.includes("-h") || args.includes("--version") || args.includes("-V") || cmd === "help" ||
  (cmd === "doctor" && args.includes("--offline")) ||
  cmd === "skills" ||
  (cmd === "persona" && args.includes("--import"));
if (!allowed) {
  const msg = "fixture: orden bloqueada (arrancaría el daemon y con él WhatsApp). En esta fixture solo valen: wacon doctor --offline [--json] [--fix], wacon skills, wacon persona --import, --help, --version.";
  if (args.includes("--json")) process.stdout.write(JSON.stringify({ ok: false, error: msg }) + "\\n");
  else process.stderr.write(msg + "\\n");
  process.exit(2);
}
const r = spawnSync(process.execPath, [${JSON.stringify(cli)}, ...args], { stdio: "inherit" });
process.exit(r.status ?? 1);
`;

export function makeDoctorFixtures(dir) {
  dir = resolve(dir);
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} no está vacío`);

  // ── sano ──
  const sano = join(dir, "sano", "home");
  mkdirSync(join(sano, "auth"), { recursive: true });
  writeFileSync(join(sano, "auth", "creds.json"), FAKE_CREDS);
  writeFileSync(join(sano, "auth", "creds.json.bak"), FAKE_CREDS);
  writeHealthyDb(join(sano, "wacon.db"));
  writeFileSync(join(sano, "persona.md"), PERSONA_SANA);
  writeFileSync(join(sano, "config.json"), JSON.stringify({ dryRun: true, sendRateLimitPerMinute: 5, allowedChats: [], blockedChats: [] }, null, 2));
  chmodSync(join(sano, "auth"), 0o700);
  chmodSync(sano, 0o700);
  copySkills(join(dir, "sano", "agent-skills"));

  // ── roto ──
  const roto = join(dir, "roto", "home");
  mkdirSync(join(roto, "auth"), { recursive: true });
  writeFileSync(join(roto, "auth", "creds.json"), ""); // what a full disk leaves behind
  writeFileSync(join(roto, "auth", "creds.json.bak"), FAKE_CREDS);
  writeFileSync(join(roto, "wacon.db"), "esto no es una base de datos SQLite\n".repeat(200));
  writeFileSync(join(roto, "persona.md"), PERSONA_AJENA);
  writeFileSync(join(roto, "config.json"), JSON.stringify({ dryRun: true, sendRateLimitPerMinute: 500 }, null, 2));
  writeFileSync(join(roto, "daemon.json"), JSON.stringify({ pid: 4_000_000_000, port: 8399, token: "fixture" }));
  chmodSync(join(roto, "auth"), 0o755);
  chmodSync(roto, 0o755);
  copySkills(join(dir, "roto", "agent-skills"), { only: ["wacon-whatsapp"], version: "0.3.0" });

  // ── harness ──
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "wacon"), GUARD(join(REPO, "dist", "index.js")));
  chmodSync(join(dir, "bin", "wacon"), 0o755);
  writeFileSync(join(dir, "sano.env"), envFile(dir, "sano"));
  writeFileSync(join(dir, "roto.env"), envFile(dir, "roto"));
  copySkills(join(dir, "sesion", ".claude", "skills"));

  return {
    dir,
    sano: { home: sano, skills: join(dir, "sano", "agent-skills") },
    roto: { home: roto, skills: join(dir, "roto", "agent-skills") },
    bin: join(dir, "bin"),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = process.argv[2];
  if (!target) {
    process.stderr.write("uso: node scripts/fixtures/doctor-homes.mjs <dir-vacío>\n");
    process.exit(2);
  }
  const out = makeDoctorFixtures(target);
  if (!existsSync(join(REPO, "dist", "index.js"))) process.stderr.write("aviso: falta dist/index.js; ejecuta `npm run build` antes de usar bin/wacon\n");
  process.stdout.write(`fixtures en ${out.dir}\n  source ${join(out.dir, "sano.env")}  # o roto.env\n  wacon doctor --offline --json\n`);
}
