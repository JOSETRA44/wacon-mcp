import { spawnSync } from "node:child_process";
import { statfsSync, existsSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "./store.js";
import type { ConnectionState } from "./connection.js";
import { loadNotebooksConfig } from "./notebooks-config.js";
import { loadConfig } from "./config.js";
import { resolvePersona, isTemplateBody } from "../memory/persona.js";
import { WACON_HOME, PERSONA_PATH } from "./paths.js";
import { findFfmpeg } from "../media/voice.js";
import { describeHistorySync, readHistorySync, type HistorySyncState } from "./sync-state.js";
import type { IngestStats } from "./ingest-queue.js";
import { checkSkills, checkDatabaseFile, checkSendGuardrails, checkLocalData } from "./doctor-local.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface CheckResult {
  /** Stable machine id (`session.creds`, `skills`…): match on this, not on the human name. */
  id: string;
  name: string;
  status: CheckStatus;
  detail: string;
  /** One concrete action. Present on every warn/fail; optional advice on ok. */
  fix?: string;
}

export interface DoctorReport {
  /** daemon: full diagnosis through the running daemon · offline: filesystem only, nothing started. */
  mode: "daemon" | "offline";
  checks: CheckResult[];
  /** No check failed (warnings allowed). `wacon doctor` exits 1 when false. */
  healthy: boolean;
  summary: { ok: number; warn: number; fail: number };
  /** What this mode could not verify, so a clean offline report is not mistaken for a full one. */
  notChecked: string[];
}

/**
 * Every id a check can carry. Skills and docs cite these (the security
 * contract points at them), and a test keeps this list and the checks in sync.
 */
export const DOCTOR_CHECK_IDS = [
  "session.connection",
  "session.creds",
  "session.auth-writes",
  "daemon.reachable",
  "daemon.process",
  "db.store",
  "db.file",
  "db.history-sync",
  "db.ingest",
  "persona",
  "sends.guardrails",
  "skills",
  "data.local",
  "notebooklm",
  "media",
  "disk",
] as const;

function finalize(mode: DoctorReport["mode"], checks: CheckResult[], notChecked: string[] = []): DoctorReport {
  const summary = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) summary[c.status]++;
  return { mode, checks, healthy: summary.fail === 0, summary, notChecked };
}

/** Try `nlm notebook list --json` and report whether a given notebook exists. */
function checkNotebookLM(nlmPath: string): CheckResult {
  let res;
  try {
    res = spawnSync(nlmPath, ["notebook", "list", "--json"], {
      encoding: "utf8",
      timeout: 30_000,
      shell: process.platform === "win32",
    });
  } catch (err) {
    return {
      id: "notebooklm", name: "NotebookLM (nlm)",
      status: "warn",
      detail: `no se pudo ejecutar nlm: ${err instanceof Error ? err.message : String(err)}`,
      fix: "Instala el CLI de NotebookLM y asegúrate de que 'nlm' esté en el PATH. El playbook es opcional; Wacon funciona sin él.",
    };
  }
  if (res.error || res.status !== 0) {
    const msg = res.stderr?.trim() || res.error?.message || `código ${res.status}`;
    // Auth failures usually surface here.
    return {
      id: "notebooklm", name: "NotebookLM (nlm)",
      status: "warn",
      detail: `nlm no respondió correctamente: ${msg.slice(0, 160)}`,
      fix: "Verifica que estés autenticado en NotebookLM (revisa `nlm --help` para el comando de login). El playbook es opcional.",
    };
  }
  const config = loadNotebooksConfig();
  const wanted = new Set(Object.values(config.tags).map((t) => t.notebook.toLowerCase()));
  let notebooks: { title?: string; id?: string }[] = [];
  try {
    const start = res.stdout.indexOf("[");
    notebooks = start >= 0 ? (JSON.parse(res.stdout.slice(start)) as { title?: string; id?: string }[]) : [];
  } catch {
    // couldn't parse; still counts as "nlm works"
  }
  const titles = new Set(notebooks.map((n) => (n.title ?? "").toLowerCase()));
  const ids = new Set(notebooks.map((n) => (n.id ?? "").toLowerCase()));
  const missing = [...wanted].filter((w) => !titles.has(w) && !ids.has(w));
  if (missing.length > 0) {
    return {
      id: "notebooklm", name: "NotebookLM (nlm)",
      status: "warn",
      detail: `nlm autenticado (${notebooks.length} notebooks) pero faltan los mapeados: ${missing.join(", ")}`,
      fix: `Crea el cuaderno en NotebookLM y cárgale tus fuentes, o ajusta ~/.wacon/notebooks.json para apuntar a un notebook existente.`,
    };
  }
  return {
    id: "notebooklm", name: "NotebookLM (nlm)",
    status: "ok",
    detail: `autenticado, ${notebooks.length} notebooks; los notebooks del playbook existen`,
  };
}

function checkDisk(): CheckResult {
  try {
    const s = statfsSync(WACON_HOME);
    const freeMb = (s.bavail * s.bsize) / (1024 * 1024);
    // Thresholds raised after a REAL failure: with ~544 MB free the WhatsApp
    // session could not reconnect at all — Baileys writes its auth state on
    // every handshake and died with ENOSPC, leaving the daemon stuck in
    // waiting_qr as if the session had been unlinked. The old 50/500 MB
    // limits reported that state as a mere "warn", which buried the real
    // cause. WhatsApp history sync + SQLite WAL + the media cache need GBs.
    if (freeMb < 1024) {
      return {
        id: "disk", name: "Espacio en disco",
        status: "fail",
        detail: `solo ${freeMb.toFixed(0)} MB libres en ${WACON_HOME}`,
        fix: "Libera espacio YA: sin disco, WhatsApp no puede reconectar (falla al guardar la sesión y parece que te desvincularon).",
      };
    }
    if (freeMb < 3072) {
      return {
        id: "disk", name: "Espacio en disco",
        status: "warn",
        detail: `${(freeMb / 1024).toFixed(1)} GB libres en ${WACON_HOME}`,
        fix: "Vas justo. La sincronización de historial y el caché de medios pueden llenar lo que queda.",
      };
    }
    return { id: "disk", name: "Espacio en disco", status: "ok", detail: `${(freeMb / 1024).toFixed(1)} GB libres` };
  } catch {
    return {
      id: "disk",
      name: "Espacio en disco",
      status: "warn",
      detail: `no se pudo medir el espacio libre en ${WACON_HOME}`,
      fix: `Comprueba que ${WACON_HOME} existe y es accesible (\`df -h ${WACON_HOME}\`); se crea con \`wacon login\`.`,
    };
  }
}

/**
 * Integrity of the stored WhatsApp credentials.
 *
 * Exists because of a real incident (2026-07-31): a full disk made Baileys
 * truncate `creds.json` to 0 bytes, yet the daemon kept working for a whole
 * day on its already-open socket. The loss only appeared on the next restart,
 * as a bare `waiting_qr` that looked like the user had been unlinked. A live
 * connection is NOT evidence that the session survives a restart — this is the
 * only check that looks at what is actually on disk.
 */
function checkSessionFiles(): CheckResult {
  const creds = join(WACON_HOME, "auth", "creds.json");
  const backup = `${creds}.bak`;
  const id = "session.creds";
  const name = "Credenciales de sesión";
  // A usable backup downgrades every failure below from "re-scan the QR" to
  // "restorable", so report it alongside the diagnosis instead of hiding it.
  const hasBackup = existsSync(backup) && (() => {
    try {
      return readFileSync(backup, "utf8").trim().length > 0;
    } catch {
      return false;
    }
  })();
  const restoreHint = hasBackup
    ? " Hay respaldo (creds.json.bak): `wacon doctor --fix` lo restaura sin re-escanear."
    : "";
  if (!existsSync(creds)) {
    return hasBackup
      ? { id, name, status: "fail", detail: `falta creds.json pero existe el respaldo`, fix: `Ejecuta \`wacon doctor --fix\` para restaurarlo, o \`wacon login\` para vincular de cero.` }
      : { id, name, status: "warn", detail: "no hay sesión guardada", fix: "Vincula con `wacon login`." };
  }
  let raw: string;
  try {
    raw = readFileSync(creds, "utf8");
  } catch {
    return { id, name, status: "fail", detail: "no se pudo leer creds.json", fix: "Revisa permisos; si persiste, `wacon login`." };
  }
  if (raw.trim().length === 0) {
    return {
      id,
      name,
      status: "fail",
      detail: "creds.json está VACÍO — la sesión se perderá al reiniciar",
      fix: `Casi siempre es disco lleno: libera espacio.${restoreHint || " Luego vuelve a vincular con `wacon login`."}`,
    };
  }
  try {
    JSON.parse(raw);
  } catch {
    return {
      id,
      name,
      status: "fail",
      detail: "creds.json está corrupto (JSON inválido)",
      fix: `Suele ser una escritura truncada por falta de disco: libera espacio.${restoreHint || " Luego `wacon login`."}`,
    };
  }
  return {
    id,
    name,
    status: "ok",
    detail: `sesión guardada e íntegra${hasBackup ? " (con respaldo)" : " — aún sin respaldo"}`,
    fix: hasBackup ? undefined : "El respaldo se crea solo en la próxima rotación de credenciales.",
  };
}

/**
 * Is the daemon recorded in daemon.json the one actually running?
 *
 * A daemon whose session died sits there answering /health with 200 forever,
 * and `ensureDaemon` happily reuses it — that is how a zombie from days ago
 * kept serving a dead `logged_out` state. A stale PID file plus an occupied
 * port is the other half: new daemons then crash in an EADDRINUSE loop.
 */
export function checkDaemonProcess(
  daemon: { port: number; pid: number } | null,
  connectionState: ConnectionState,
  opts: { expectRunning?: boolean } = { expectRunning: true }
): CheckResult {
  const id = "daemon.process";
  const name = "Proceso del daemon";
  const info = readDaemonInfoFile();
  if (!daemon) {
    if (info && !pidAlive(info.pid)) {
      return {
        id,
        name,
        status: "warn",
        detail: `daemon.json apunta al pid ${info.pid}, que ya no existe`,
        fix: "Registro obsoleto; se limpia solo al siguiente comando, o con `wacon doctor --fix`.",
      };
    }
    if (info && !opts.expectRunning) {
      return { id, name, status: "ok", detail: `registrado (pid ${info.pid}, puerto ${info.port}); --offline no lo consulta` };
    }
    if (!opts.expectRunning) {
      return { id, name, status: "ok", detail: "no está corriendo (arranca solo con el primer comando que lo necesite)" };
    }
    return { id, name, status: "warn", detail: "no reportado", fix: "El daemon arranca solo al usar cualquier comando; fuérzalo con `wacon status`." };
  }
  const uptimeMs = info?.startedAt ? Date.now() - new Date(info.startedAt).getTime() : 0;
  const days = uptimeMs / 86_400_000;
  // A long-lived daemon is fine when connected; stuck in a non-connected state
  // it is the zombie pattern, because nothing re-enters the connect path.
  if (connectionState !== "connected" && days >= 1) {
    return {
      id,
      name,
      status: "fail",
      detail: `lleva ${days.toFixed(1)} días vivo en estado '${connectionState}' — daemon zombi`,
      fix: "Reinícialo: `wacon daemon-restart` (o `wacon login`, que ya fuerza un enlace nuevo).",
    };
  }
  return { id, name, status: "ok", detail: `vivo (pid ${daemon.pid}, puerto ${daemon.port}${uptimeMs ? `, ${formatUptime(uptimeMs)}` : ""})` };
}

function formatUptime(ms: number): string {
  const h = ms / 3_600_000;
  if (h < 1) return `${Math.round(ms / 60_000)} min`;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} días`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readDaemonInfoFile(): { pid: number; port: number; startedAt?: string } | null {
  try {
    const p = join(WACON_HOME, "daemon.json");
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as { pid: number; port: number; startedAt?: string };
  } catch {
    return null;
  }
}

/** Surface a credential write that failed at runtime (e.g. disk filled up). */
export function checkAuthWrites(lastAuthError: string | null): CheckResult {
  const id = "session.auth-writes";
  const name = "Escritura de credenciales";
  if (!lastAuthError) return { id, name, status: "ok", detail: "sin errores al guardar la sesión" };
  return {
    id,
    name,
    status: "fail",
    detail: lastAuthError,
    fix: "La sesión en memoria sigue viva pero NO sobrevivirá a un reinicio. Libera disco y fuerza una rotación con `wacon status`.",
  };
}

/** Did the WhatsApp history sync finish, or did it stop halfway? */
export function checkHistorySync(state: HistorySyncState | null, now = Date.now(), pending = 0): CheckResult {
  const v = describeHistorySync(state, now, pending);
  return { id: "db.history-sync", name: "Sincronización de historial", status: v.level, detail: v.detail, fix: v.fix };
}

/** Items waiting with no write for this long: the ingest queue is stuck. */
export const INGEST_STUCK_MS = 2 * 60_000;

/**
 * Is what WhatsApp delivers being written? Pending items, items lost to a
 * failed write, and how often the queue filled up and made the socket wait.
 */
export function checkIngest(stats: IngestStats, now = Date.now()): CheckResult {
  const id = "db.ingest";
  const name = "Cola de ingesta";
  const parts = [stats.pending > 0 ? `${stats.pending} pendientes de guardar` : "al día", `${stats.processed} guardados`];
  if (stats.stalls > 0) parts.push(`se llenó ${stats.stalls} ${stats.stalls === 1 ? "vez" : "veces"} (el socket esperó a que se guardara; nada se descartó)`);
  const detail = parts.join(", ");
  if (stats.failed > 0) {
    return {
      id,
      name,
      status: "warn",
      detail: `${detail}, ${stats.failed} elementos no se pudieron guardar`,
      fix: "El motivo de cada lote fallido está en el registro de errores (operaciones sync.*).",
    };
  }
  if (stats.pending > 0 && now - (stats.lastWriteAt ?? 0) > INGEST_STUCK_MS) {
    return {
      id,
      name,
      status: "warn",
      detail: `${detail}, sin escribir nada desde hace más de ${Math.round(INGEST_STUCK_MS / 60_000)} min`,
      fix: "Revisa el registro de errores y el disco; reiniciar el daemon guarda lo pendiente antes de cerrar.",
    };
  }
  return { id, name, status: "ok", detail };
}

export interface DoctorInputs {
  connectionState: ConnectionState;
  store: Store;
  daemon: { port: number; pid: number } | null;
  /** Last credential write/read failure seen by the live connection, if any. */
  lastAuthError?: string | null;
  /** The live connection's ingest queue (absent when diagnosing without a daemon). */
  ingest?: IngestStats;
}

export function runDoctor(inputs: DoctorInputs): DoctorReport {
  const checks: CheckResult[] = [];

  // WhatsApp
  const s = inputs.connectionState;
  checks.push({
    id: "session.connection", name: "Sesión WhatsApp",
    status: s === "connected" ? "ok" : s === "waiting_qr" ? "warn" : "fail",
    detail: s,
    fix: s === "connected" ? undefined : s === "waiting_qr" ? "Escanea el QR con `wacon login`." : "Ejecuta `wacon login` para vincular la sesión.",
  });

  // Local DB
  try {
    const stats = inputs.store.stats();
    checks.push({ id: "db.store", name: "Base de datos local", status: "ok", detail: `${stats.messages} mensajes, ${stats.chats} chats` });
  } catch (err) {
    checks.push({
      id: "db.store",
      name: "Base de datos local",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      fix: "La base SQLite puede estar dañada: ejecuta `wacon doctor --offline --json` y sigue el Fix de `db.file`.",
    });
  }

  // History sync: finished, still running, or stalled halfway
  try {
    checks.push(checkHistorySync(readHistorySync(inputs.store), Date.now(), inputs.ingest?.pending ?? 0));
  } catch (err) {
    checks.push({
      id: "db.history-sync",
      name: "Sincronización de historial",
      status: "warn",
      detail: `no se pudo leer el estado: ${err instanceof Error ? err.message : String(err)}`,
      fix: "Revisa el registro de errores con `wacon errors`; si persiste, reinicia el daemon con `wacon daemon-restart`.",
    });
  }

  if (inputs.ingest) checks.push(checkIngest(inputs.ingest));

  // Daemon: liveness, staleness and the zombie pattern
  checks.push(checkDaemonProcess(inputs.daemon, s));

  // Knowledge layer: is the persona actually usable by agents (and is it this tenant's)?
  checks.push(checkPersona());
  checks.push(checkSendGuardrails());
  checks.push(checkSkills());
  checks.push(checkLocalData());

  // NotebookLM + media backends + disk
  const config = loadNotebooksConfig();
  checks.push(checkNotebookLM(config.nlmPath));
  checks.push(checkMediaBackends());
  checks.push(checkSessionFiles());
  checks.push(checkAuthWrites(inputs.lastAuthError ?? null));
  checks.push(checkDisk());

  return finalize("daemon", checks);
}

/** What the filesystem-only mode cannot see: it needs the live connection. */
export const OFFLINE_NOT_CHECKED = [
  "conexión WhatsApp en vivo (session.connection)",
  "escritura de credenciales en tiempo real (session.auth-writes)",
  "sincronización de historial y cola de ingesta (db.history-sync, db.ingest)",
  "NotebookLM y backends multimedia (notebooklm, media)",
];

/**
 * The checks that need nothing but the filesystem. Never starts the daemon,
 * never opens a socket, never writes a file — safe on a fixture home.
 *
 * Two callers. `wacon doctor --offline` asks for it explicitly: a daemon that
 * is simply not running is fine there (it starts on demand). The fallback
 * when the daemon does not answer passes `daemonUnreachable`: `wacon doctor`
 * used to run entirely through the daemon, so the one moment you most need a
 * diagnosis — the daemon won't start — was exactly when the command failed.
 */
export function runOfflineDoctor(opts: { daemonUnreachable?: boolean } = {}): DoctorReport {
  const checks: CheckResult[] = [];
  if (opts.daemonUnreachable) {
    checks.push({
      id: "daemon.reachable",
      name: "Daemon",
      status: "fail",
      detail: "no responde — diagnóstico en modo offline (solo disco y archivos)",
      fix: `Revisa el log (\`wacon daemon log\`, archivo ${join(WACON_HOME, "daemon.log")}) y reinícialo con \`wacon daemon-restart\`. Si el puerto está ocupado por un proceso colgado, ciérralo y reintenta.`,
    });
  }
  checks.push(
    checkDaemonProcess(null, "disconnected", { expectRunning: opts.daemonUnreachable === true }),
    checkSessionFiles(),
    checkDatabaseFile(),
    checkPersona(),
    checkSendGuardrails(),
    checkSkills(),
    checkLocalData(),
    checkDisk()
  );
  return finalize("offline", checks, OFFLINE_NOT_CHECKED);
}

export interface FixOutcome {
  action: string;
  applied: boolean;
  detail: string;
}

/**
 * Safe, reversible remediations only: restoring a credential backup and
 * clearing a stale PID file. Anything that could destroy a working session
 * (wiping the auth dir) stays a manual decision.
 */
export function applyFixes(): FixOutcome[] {
  const outcomes: FixOutcome[] = [];

  const creds = join(WACON_HOME, "auth", "creds.json");
  const backup = `${creds}.bak`;
  const credsUnusable = (() => {
    if (!existsSync(creds)) return true;
    try {
      const raw = readFileSync(creds, "utf8");
      if (raw.trim().length === 0) return true;
      JSON.parse(raw);
      return false;
    } catch {
      return true;
    }
  })();
  if (credsUnusable && existsSync(backup)) {
    try {
      // Keep the damaged original: if the backup turns out to be older than
      // expected, the user still has whatever the primary held.
      if (existsSync(creds)) copyFileSync(creds, `${creds}.broken`);
      copyFileSync(backup, creds);
      outcomes.push({ action: "Restaurar credenciales", applied: true, detail: "creds.json restaurado desde creds.json.bak (el dañado quedó en creds.json.broken)" });
    } catch (err) {
      outcomes.push({ action: "Restaurar credenciales", applied: false, detail: err instanceof Error ? err.message : String(err) });
    }
  } else if (credsUnusable) {
    outcomes.push({ action: "Restaurar credenciales", applied: false, detail: "no hay respaldo utilizable; hace falta `wacon login`" });
  }

  const info = readDaemonInfoFile();
  if (info && !pidAlive(info.pid)) {
    try {
      rmSync(join(WACON_HOME, "daemon.json"), { force: true });
      outcomes.push({ action: "Limpiar daemon.json obsoleto", applied: true, detail: `el pid ${info.pid} ya no existe` });
    } catch (err) {
      outcomes.push({ action: "Limpiar daemon.json obsoleto", applied: false, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  if (outcomes.length === 0) outcomes.push({ action: "Sin cambios", applied: false, detail: "no había nada reparable automáticamente" });
  return outcomes;
}

/**
 * The persona drives every message sent as the user, so an empty/boilerplate
 * one is a real problem — flag it instead of letting agents run on nothing.
 */
function checkPersona(): CheckResult {
  const resolution = resolvePersona();
  if (resolution.status === "refused") {
    return {
      id: "persona", name: "Persona (tu voz)",
      status: "fail",
      detail: `${resolution.reason}: los envíos están bloqueados`,
      fix: "Instala la persona correcta de este tenant con `wacon persona --import <archivo>` (o corrige persona.md a mano).",
    };
  }
  const persona = resolution.persona;
  if (!persona) {
    return { id: "persona", name: "Persona (tu voz)", status: "warn", detail: "no existe persona.md", fix: "Ejecuta `wacon init` para generarla desde tus mensajes." };
  }
  if (isTemplateBody(persona.body)) {
    return {
      id: "persona", name: "Persona (tu voz)",
      status: "warn",
      detail: "sigue con la plantilla vacía",
      fix: "Ejecuta `wacon init` para redactar un borrador con tus datos reales, y luego edítalo a mano.",
    };
  }
  if (resolution.activeTenant && !persona.tenant) {
    // Applied today, but nothing ties it to this tenant: copied into another
    // tenant's volume it would speak there too. --import binds it.
    return {
      id: "persona",
      name: "Persona (tu voz)",
      status: "warn",
      detail: `persona.md no está vinculada a ningún tenant y este proceso sirve al tenant ${resolution.activeTenant}`,
      fix: `Vincúlala reinstalándola (la importación la ata al tenant activo): \`wacon persona --import ${PERSONA_PATH}\`.`,
    };
  }
  const stats = persona.stats as { messageCount?: number } | null;
  const who = [persona.name, resolution.activeTenant ? `tenant ${resolution.activeTenant}` : null].filter(Boolean).join(", ");
  return { id: "persona", name: "Persona (tu voz)", status: "ok", detail: `redactada${stats?.messageCount ? ` desde ${stats.messageCount} mensajes` : ""}${who ? ` (${who})` : ""}` };
}

/** Report the optional layer-2 media backends (transcription/vision). */
function checkMediaBackends(): CheckResult {
  const cfg = loadConfig();
  const parts: string[] = [];
  const t = cfg.transcription.backend;
  const v = cfg.vision.backend;

  if (t === "none") {
    parts.push("audio→bloque nativo MCP");
  } else if (t === "whispercpp") {
    const ok = cfg.transcription.binPath && existsSync(cfg.transcription.binPath) && cfg.transcription.modelPath && existsSync(cfg.transcription.modelPath);
    if (!ok) {
      return {
        id: "media", name: "Multimedia (backends)",
        status: "warn",
        detail: "transcripción whispercpp configurada pero falta binPath/modelPath",
        fix: "Instala whisper.cpp y apunta transcription.binPath y modelPath en config.json, o pon backend 'none' para usar el bloque de audio nativo.",
      };
    }
    parts.push("audio→whisper.cpp");
  } else {
    if (!cfg.transcription.endpoint) {
      return {
        id: "media", name: "Multimedia (backends)",
        status: "warn",
        detail: "transcripción openai-compatible sin endpoint",
        fix: "Define transcription.endpoint (URL /audio/transcriptions) en config.json, o usa backend 'none'.",
      };
    }
    parts.push("audio→API");
  }
  parts.push(v === "none" ? "imagen→bloque nativo MCP" : "imagen→API");

  // Voice notes: the TTS engine and ffmpeg fail independently, and each failure
  // degrades differently — no voice at all vs. a voice note without a waveform.
  const ffmpeg = findFfmpeg(cfg.ffmpegPath);
  if (cfg.tts.backend === "none") {
    parts.push("voz→no configurada");
  } else if (!cfg.tts.endpoint) {
    return {
      id: "media", name: "Multimedia (backends)",
      status: "warn",
      detail: "tts openai-compatible sin endpoint",
      fix: "Define tts.endpoint (URL /audio/speech) y tts.apiKey en config.json, o pon tts.backend en 'none'.",
    };
  } else {
    parts.push(ffmpeg ? "voz→API (opus + onda)" : "voz→API (sin onda: falta ffmpeg)");
  }
  parts.push(ffmpeg ? `ffmpeg ok (${ffmpeg})` : "sin ffmpeg");

  if (cfg.tts.backend !== "none" && !ffmpeg) {
    return {
      id: "media", name: "Multimedia (backends)",
      status: "warn",
      detail: parts.join(", "),
      fix: "Instala ffmpeg (o apunta ffmpegPath en config.json) para que las notas de voz lleven onda y duración exacta, y para poder mandar audios que no sean opus. Sin él las notas siguen enviándose.",
    };
  }
  return { id: "media", name: "Multimedia (backends)", status: "ok", detail: parts.join(", ") };
}
