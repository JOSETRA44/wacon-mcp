import type { ConnectionState } from "../core/connection.js";
import type { IngestStats } from "../core/ingest-queue.js";
import { INGEST_STUCK_MS } from "../core/doctor.js";

/**
 * What `/health` reports. `healthy` is about the daemon itself — the part a
 * restart or an operator can act on — not about whether WhatsApp is linked:
 * a fresh tenant waiting for its QR is a healthy daemon that `needsLink`.
 */
export interface DaemonHealth {
  /** Kept for older clients: the process answered. */
  ok: true;
  healthy: boolean;
  problems: string[];
  state: ConnectionState;
  /** Nobody can fix this but the account owner scanning a QR. */
  needsLink: boolean;
  pid: number;
  ingest: { pending: number; failed: number; lastWriteAt: number | null };
}

export interface HealthInputs {
  connectionState: ConnectionState;
  /** Writes something small to SQLite; throws if the database cannot take writes. */
  probeStore: () => void;
  ingest: IngestStats;
  /** Last credential read/write failure, if any. */
  lastAuthError: string | null;
  pid: number;
  now?: number;
}

export function evaluateHealth(inputs: HealthInputs): DaemonHealth {
  const now = inputs.now ?? Date.now();
  const problems: string[] = [];

  try {
    inputs.probeStore();
  } catch (err) {
    problems.push(`sqlite: ${err instanceof Error ? err.message : String(err)}`);
  }

  const { ingest } = inputs;
  if (ingest.pending > 0 && now - (ingest.lastWriteAt ?? 0) > INGEST_STUCK_MS) {
    problems.push(`ingesta: ${ingest.pending} pendientes sin escribir desde hace más de ${Math.round(INGEST_STUCK_MS / 60_000)} min`);
  }

  // A session that cannot be saved is lost on the next restart.
  if (inputs.lastAuthError) problems.push(`credenciales: ${inputs.lastAuthError}`);

  return {
    ok: true,
    healthy: problems.length === 0,
    problems,
    state: inputs.connectionState,
    needsLink: inputs.connectionState === "waiting_qr" || inputs.connectionState === "logged_out",
    pid: inputs.pid,
    ingest: { pending: ingest.pending, failed: ingest.failed, lastWriteAt: ingest.lastWriteAt },
  };
}

/**
 * Where the daemon listens. Loopback by default; a container sets
 * WACON_BIND_HOST=0.0.0.0 so its published port can reach the daemon (the
 * host side of that port is what decides who can connect).
 */
export function listenAddress(configPort: number, env: NodeJS.ProcessEnv = process.env): { host: string; port: number } {
  const host = env.WACON_BIND_HOST?.trim() || "127.0.0.1";
  const raw = env.WACON_PORT?.trim();
  if (!raw) return { host, port: configPort };
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`WACON_PORT inválido: "${raw}" (debe ser un entero entre 1 y 65535)`);
  }
  return { host, port };
}
