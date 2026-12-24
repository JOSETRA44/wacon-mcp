import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { DB_PATH, WACON_HOME, WACON_TENANT, CONFIG_PATH } from "./paths.js";
import { inspectConfig } from "./config.js";
import { loadSqlite } from "./sqlite.js";
import { inspectInstalledSkills, defaultSkillsTarget } from "./skills-install.js";
import { resolvePersona } from "../memory/persona.js";
import { effectiveLimits } from "./guardrails.js";
import type { CheckResult } from "./doctor.js";

/**
 * Doctor checks that read only the filesystem and never write to it, so they
 * run the same with or without a daemon — and against a fixture home without
 * touching WhatsApp. Every non-ok result carries a `fix` an agent can act on.
 */

/** `wacon skills` with the --target that reaches the same folder, when it is not the default. */
function skillsCommand(force: boolean): string {
  const target = defaultSkillsTarget();
  const flags = [force ? "--force" : null, process.env.WACON_SKILLS_DIR ? `--target ${target}` : null].filter(Boolean);
  return `wacon skills${flags.length ? ` ${flags.join(" ")}` : ""}`;
}

/** Are the bundled agent skills installed, current and readable? */
export function checkSkills(): CheckResult {
  const id = "skills";
  const name = "Skills del agente";
  if (WACON_TENANT && !process.env.WACON_SKILLS_DIR) {
    // A tenant daemon runs on a server; the agent and its skills live on the
    // agent's machine, which this process cannot see.
    return { id, name, status: "ok", detail: "no aplica en un tenant de servidor: las skills se instalan en la máquina del agente (allí, `wacon skills`)" };
  }
  const { target, bundled, skills } = inspectInstalledSkills();
  if (bundled === 0) {
    return {
      id,
      name,
      status: "fail",
      detail: "el paquete no trae skills (instalación incompleta)",
      fix: "Reinstala Wacon: `npm install -g @josetra/wacon`.",
    };
  }
  const by = (state: string) => skills.filter((s) => s.state === state);
  const invalid = by("invalid");
  const missing = by("missing");
  const outdated = by("outdated");
  const problems: string[] = [];
  if (invalid.length > 0) problems.push(`SKILL.md ilegible o sin name/description: ${invalid.map((s) => s.name).join(", ")}`);
  if (missing.length > 0) problems.push(`faltan: ${missing.map((s) => s.name).join(", ")}`);
  if (outdated.length > 0) {
    problems.push(`desactualizadas: ${outdated.map((s) => `${s.name} ${s.installedVersion ?? "sin versión"} → ${s.bundledVersion}`).join(", ")}`);
  }
  if (problems.length > 0) {
    // --force also installs the missing ones, so one command covers every case.
    const overwrite = invalid.length + outdated.length > 0;
    return {
      id,
      name,
      status: invalid.length > 0 ? "fail" : "warn",
      detail: `${problems.join("; ")} (en ${target})`,
      fix: overwrite
        ? `Ejecuta \`${skillsCommand(true)}\` (sobrescribe tus ediciones locales de las skills de Wacon).`
        : `Ejecuta \`${skillsCommand(false)}\` (no toca las que ya existen).`,
    };
  }
  const version = skills[0]?.bundledVersion;
  return { id, name, status: "ok", detail: `${skills.length} instaladas en ${target}${version ? ` (v${version})` : ""}` };
}

/**
 * The SQLite file itself, opened read-only: is it there, is it a database,
 * does it pass SQLite's own integrity check? Needs no daemon, so it also
 * catches the corrupt DB that keeps the daemon from booting.
 */
export function checkDatabaseFile(): CheckResult {
  const id = "db.file";
  const name = "Base de datos (archivo)";
  if (!existsSync(DB_PATH)) {
    return {
      id,
      name,
      status: "warn",
      detail: `no existe ${DB_PATH} (aún no se ha vinculado ninguna cuenta)`,
      fix: "Vincula WhatsApp con `wacon login`: la base se crea y se llena con la sincronización.",
    };
  }
  const moveAside = `Para el daemon (\`wacon daemon stop\`), aparta el archivo (\`mv ${DB_PATH} ${DB_PATH}.corrupt\`) y vuelve a sincronizar con \`wacon login\`; no lo borres hasta comprobar que no necesitas recuperar nada.`;
  let db: InstanceType<ReturnType<typeof loadSqlite>["DatabaseSync"]> | null = null;
  try {
    const { DatabaseSync } = loadSqlite();
    db = new DatabaseSync(DB_PATH, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 2000");
    const integrity = db.prepare("PRAGMA quick_check").all().map((r) => String(Object.values(r as object)[0]));
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      return { id, name, status: "fail", detail: `SQLite reporta daños: ${integrity.slice(0, 3).join("; ").slice(0, 200)}`, fix: moveAside };
    }
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String((r as { name: unknown }).name))
    );
    const required = ["messages", "chats", "sent_log"];
    const absent = required.filter((t) => !tables.has(t));
    if (absent.length === required.length) {
      return {
        id,
        name,
        status: "fail",
        detail: `${DB_PATH} es SQLite pero no es una base de Wacon (sin tablas ${required.join(", ")})`,
        fix: `Comprueba WACON_HOME (ahora ${WACON_HOME}); si el archivo no es de Wacon, apártalo y ejecuta \`wacon login\`.`,
      };
    }
    if (absent.length > 0) {
      return {
        id,
        name,
        status: "warn",
        detail: `faltan tablas: ${absent.join(", ")} (base de una versión antigua o a medio migrar)`,
        fix: "Arranca el daemon una vez (`wacon status`): aplica las migraciones al abrir la base.",
      };
    }
    const count = (t: string) => Number((db!.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number | bigint }).n);
    return { id, name, status: "ok", detail: `íntegra: ${count("messages")} mensajes, ${count("chats")} chats, ${count("sent_log")} envíos auditados` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { id, name, status: "fail", detail: `no se puede abrir como SQLite: ${msg.slice(0, 160)}`, fix: moveAside };
  } finally {
    try {
      db?.close();
    } catch {
      // already closed
    }
  }
}

/**
 * What actually governs a send right now: config.json (read without the
 * silent fallback) tightened by the persona. A broken config.json is a
 * failure, not a detail — loadConfig() would run on defaults and the user's
 * allowedChats and dryRun would quietly stop applying.
 */
export function checkSendGuardrails(): CheckResult {
  const id = "sends.guardrails";
  const name = "Salvaguardas de envío";
  const { exists, config, error } = inspectConfig();
  if (error) {
    return {
      id,
      name,
      status: "fail",
      detail: `config.json no es válido (${error.slice(0, 200)}); se ignora entero y rigen los valores por defecto: sin allowlist, sin bloqueados, dryRun desactivado`,
      fix: `Corrige ${CONFIG_PATH} antes de enviar nada (o renómbralo: Wacon crea uno nuevo con los valores por defecto al arrancar).`,
    };
  }
  const resolution = resolvePersona();
  const limits = effectiveLimits(config, resolution.persona);
  const parts = [
    config.dryRun ? "dryRun ACTIVO (nada sale a WhatsApp)" : "envío real",
    config.allowedChats.length > 0 ? `allowlist de ${config.allowedChats.length} chats` : "sin allowlist",
    `${config.blockedChats.length} bloqueados`,
    `máx. ${limits.sendRateLimitPerMinute}/min`,
  ];
  if (limits.maxMessageChars !== null) parts.push(`máx. ${limits.maxMessageChars} caracteres`);
  if (limits.activeHours) parts.push(`horario ${limits.activeHours.start}–${limits.activeHours.end}${limits.activeHours.timezone ? ` ${limits.activeHours.timezone}` : ""}`);
  if (!exists) parts.push("config.json aún no existe (valores por defecto)");
  return { id, name, status: "ok", detail: parts.join(", ") };
}

function isLocalEndpoint(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host.startsWith("127.") || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

/**
 * Wacon's promise is that the data stays on this machine: the session, the
 * history, the memory. This check verifies the two things that break it —
 * a WACON_HOME other users can read, and media backends that ship content to
 * a remote API — and names them, instead of leaving it to a README line.
 */
export function checkLocalData(): CheckResult {
  const id = "data.local";
  const name = "Datos locales";
  if (!existsSync(WACON_HOME)) {
    return { id, name, status: "warn", detail: `no existe ${WACON_HOME}`, fix: "Se crea con `wacon login`; si esperabas datos aquí, revisa la variable WACON_HOME." };
  }
  if (process.platform !== "win32") {
    const exposed = [WACON_HOME, join(WACON_HOME, "auth")].filter((p) => existsSync(p) && (statSync(p).mode & 0o077) !== 0);
    if (exposed.length > 0) {
      return {
        id,
        name,
        status: "warn",
        detail: `otros usuarios del sistema pueden leer ${exposed.join(" y ")} (sesión, mensajes y memoria)`,
        fix: `Restringe el acceso: \`chmod 700 ${exposed.join(" ")}\`.`,
      };
    }
  }
  const { config } = inspectConfig();
  const remote: string[] = [];
  const consider = (label: string, backend: string, endpoint?: string) => {
    if (backend !== "none" && endpoint && !isLocalEndpoint(endpoint)) {
      try {
        remote.push(`${label}→${new URL(endpoint).hostname}`);
      } catch {
        remote.push(`${label}→${endpoint.slice(0, 40)}`);
      }
    }
  };
  consider("audio", config.transcription.backend, config.transcription.endpoint);
  consider("imágenes", config.vision.backend, config.vision.endpoint);
  consider("voz", config.tts.backend, config.tts.endpoint);
  const tenant = WACON_TENANT ? `tenant ${WACON_TENANT}, ` : "";
  const where = `${tenant}todo en ${WACON_HOME}`;
  // Remote backends are the user's explicit choice in config.json, so they are
  // reported, not flagged: the point is that nobody has to guess.
  return {
    id,
    name,
    status: "ok",
    detail: remote.length > 0 ? `${where}; salen a APIs remotas que configuraste: ${remote.join(", ")}` : `${where}; ningún backend remoto configurado`,
  };
}
