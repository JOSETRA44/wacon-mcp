import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";

/**
 * All Wacon state lives under WACON_HOME (default ~/.wacon).
 * Overridable via env var so agents/tests can use isolated homes.
 */
export const WACON_HOME = process.env.WACON_HOME ?? join(homedir(), ".wacon");

/**
 * The tenant this process serves (one tenant = one WACON_HOME = one WhatsApp
 * account). Set by deploy/tenant/compose.yaml; unset on a personal install.
 * Read once, like WACON_HOME, so a process can never switch tenants midway.
 */
export const WACON_TENANT: string | null = process.env.WACON_TENANT?.trim() || null;

export const AUTH_DIR = join(WACON_HOME, "auth");
export const PROFILES_DIR = join(WACON_HOME, "profiles");
export const DB_PATH = join(WACON_HOME, "wacon.db");
export const PERSONA_PATH = join(WACON_HOME, "persona.md");
export const CONFIG_PATH = join(WACON_HOME, "config.json");
export const NOTEBOOKS_PATH = join(WACON_HOME, "notebooks.json");
export const DAEMON_INFO_PATH = join(WACON_HOME, "daemon.json");
export const DAEMON_LOG_PATH = join(WACON_HOME, "daemon.log");

export function ensureDirs(): void {
  // Owner-only: the session in auth/ is the whole WhatsApp account, and the
  // DB holds every message. The mode applies only when a directory is created;
  // `wacon doctor` (data.local) flags older installs that are still open.
  for (const dir of [WACON_HOME, AUTH_DIR, PROFILES_DIR]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}
