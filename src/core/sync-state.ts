import type { Store } from "./store.js";

/**
 * Where the WhatsApp history sync stands, kept in the store's `meta` table.
 *
 * Without it nobody could tell a finished sync from one that stalled halfway:
 * both just looked like "some chats are missing". Baileys tells us per batch
 * (syncType / progress / isLatest) and with a final `messaging-history.status`;
 * this folds both into one record that `wacon status` and `doctor` can read.
 */
export interface HistorySyncState {
  status: "in_progress" | "complete" | "paused";
  /** Last sync phase seen (RECENT, FULL, …). */
  syncType: string | null;
  /** Last progress WhatsApp reported for that phase, 0–100. */
  progress: number | null;
  /** True when this run started from a fresh link (Baileys' first history notification). */
  isLatest: boolean;
  chunks: number;
  messages: number;
  /** Messages that could not be stored (each one is in error_log). */
  failed: number;
  startedAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export const HISTORY_SYNC_META_KEY = "history_sync";

/** proto.HistorySync.HistorySyncType, by value. */
const SYNC_TYPE_NAMES = ["INITIAL_BOOTSTRAP", "INITIAL_STATUS_V3", "FULL", "RECENT", "PUSH_NAME", "NON_BLOCKING_DATA", "ON_DEMAND"];
/** The phases whose progress tracks the message history itself. */
const PROGRESS_PHASES = new Set(["RECENT", "FULL"]);

export function syncTypeName(t: number | null | undefined): string | null {
  return typeof t === "number" ? (SYNC_TYPE_NAMES[t] ?? String(t)) : null;
}

export function readHistorySync(store: Store): HistorySyncState | null {
  const raw = store.getMeta(HISTORY_SYNC_META_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HistorySyncState;
  } catch {
    return null;
  }
}

export function writeHistorySync(store: Store, state: HistorySyncState): void {
  store.setMeta(HISTORY_SYNC_META_KEY, JSON.stringify(state));
}

/** Fold one `messaging-history.set` batch into the record. */
export function applyHistoryChunk(
  prev: HistorySyncState | null,
  chunk: { syncType?: number | null; progress?: number | null; isLatest?: boolean; messages: number; failed: number },
  now = Date.now()
): HistorySyncState {
  // A fresh link restarts the count; otherwise batches accumulate into one run.
  const base: HistorySyncState =
    prev && !chunk.isLatest
      ? { ...prev }
      : { status: "in_progress", syncType: null, progress: null, isLatest: !!chunk.isLatest, chunks: 0, messages: 0, failed: 0, startedAt: now, updatedAt: now, completedAt: null };
  base.chunks += 1;
  base.messages += chunk.messages;
  base.failed += chunk.failed;
  base.updatedAt = now;
  const type = syncTypeName(chunk.syncType);
  const progress = typeof chunk.progress === "number" ? chunk.progress : null;
  // Push names, status and other side data carry no history progress: they
  // must not flip a finished sync back to "in progress" or vice versa.
  if (type && (PROGRESS_PHASES.has(type) || type === "INITIAL_BOOTSTRAP")) {
    base.syncType = type;
    if (progress !== null) base.progress = progress;
    if (PROGRESS_PHASES.has(type) && progress === 100) {
      base.status = "complete";
      base.completedAt = now;
    } else {
      base.status = "in_progress";
      base.completedAt = null;
    }
  }
  return base;
}

/** Fold Baileys' `messaging-history.status` milestone into the record. */
export function applyHistoryStatus(
  prev: HistorySyncState | null,
  ev: { syncType: number; status: "complete" | "paused"; explicit: boolean },
  now = Date.now()
): HistorySyncState | null {
  const type = syncTypeName(ev.syncType);
  if (!type || !PROGRESS_PHASES.has(type)) return prev;
  const base: HistorySyncState = prev
    ? { ...prev }
    : { status: "in_progress", syncType: type, progress: null, isLatest: false, chunks: 0, messages: 0, failed: 0, startedAt: now, updatedAt: now, completedAt: null };
  // A late RECENT milestone must not paper over a FULL sync still coming in.
  if (base.syncType && base.syncType !== type && base.status === "in_progress") return prev;
  base.syncType = type;
  base.updatedAt = now;
  if (ev.status === "complete") {
    base.status = "complete";
    base.completedAt = now;
  } else if (base.status !== "complete") {
    base.status = "paused";
  }
  return base;
}

/** A sync still "in progress" with no batch for this long has stalled. */
export const SYNC_STALL_MS = 10 * 60_000;

/**
 * One verdict for status and doctor: did the history sync finish, is it
 * still running, or did it stop halfway?
 *
 * `pending` is what the ingest queue has received but not yet written. The
 * record only moves when a batch is actually stored, so while items wait the
 * sync is still being saved — not stalled, however old its last batch.
 */
export function describeHistorySync(
  state: HistorySyncState | null,
  now = Date.now(),
  pending = 0
): { level: "ok" | "warn"; verdict: "complete" | "in_progress" | "stalled" | "paused" | "unknown"; detail: string; fix?: string } {
  const retry = "Deja el daemon conectado con el teléfono en línea; si no avanza, `wacon login` vuelve a vincular y repite la sincronización.";
  if (!state) {
    return {
      level: "warn",
      verdict: "unknown",
      detail: "sin registro: no se sabe si la sincronización de historial terminó",
      fix: "Se registra a partir de la próxima sincronización de historial (p. ej. al vincular con `wacon login`).",
    };
  }
  const phase = `${state.syncType ?? "historial"}${state.progress !== null ? ` ${state.progress}%` : ""}`;
  const counts = `${state.messages} mensajes en ${state.chunks} lotes`;
  const ago = (ts: number) => {
    const min = Math.round((now - ts) / 60_000);
    return min < 60 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} días`;
  };
  if (state.status === "complete") {
    const done = `completa (${phase}, ${counts}, hace ${ago(state.completedAt ?? state.updatedAt)})`;
    if (state.failed > 0) {
      return {
        level: "warn",
        verdict: "complete",
        detail: `${done}, pero ${state.failed} mensajes no se pudieron guardar`,
        fix: "El motivo de cada uno está en el registro de errores (operación sync.history).",
      };
    }
    return { level: "ok", verdict: "complete", detail: done };
  }
  if (state.status === "paused") {
    return { level: "warn", verdict: "paused", detail: `a medias: WhatsApp dejó de enviar lotes en ${phase} (${counts})`, fix: retry };
  }
  const queued = pending > 0 ? `; ${pending} pendientes de guardar` : "";
  if (pending > 0) {
    return { level: "ok", verdict: "in_progress", detail: `en curso: ${phase} (${counts}${queued})` };
  }
  if (now - state.updatedAt > SYNC_STALL_MS) {
    return { level: "warn", verdict: "stalled", detail: `a medias: ${phase}, último lote hace ${ago(state.updatedAt)} (${counts})`, fix: retry };
  }
  return { level: "ok", verdict: "in_progress", detail: `en curso: ${phase} (${counts})` };
}
