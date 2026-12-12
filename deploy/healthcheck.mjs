/**
 * Container healthcheck: asks the daemon whether it actually works, not just
 * whether the process exists. Exit 0 = healthy, 1 = not. Prints the daemon's
 * own report so `docker inspect` and `wacon-tenant status` can show why.
 *
 * Unhealthy when: the daemon does not answer within the timeout (crashed or
 * wedged event loop), SQLite cannot take a write, the ingest queue is stuck,
 * or the WhatsApp credentials cannot be saved. A tenant waiting for its QR is
 * healthy (`needsLink: true`): restarting it would not help.
 */
const port = Number(process.env.WACON_PORT || 8317);
const timeoutMs = Number(process.env.WACON_HEALTH_TIMEOUT_MS || 4000);

try {
  const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
  const body = await res.json();
  console.log(JSON.stringify(body));
  process.exit(res.ok && body.healthy === true ? 0 : 1);
} catch (err) {
  console.log(JSON.stringify({ healthy: false, problems: [`daemon sin respuesta: ${err instanceof Error ? err.message : String(err)}`] }));
  process.exit(1);
}
