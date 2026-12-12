import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Store } from "../core/store.js";
import { WhatsAppConnection } from "../core/connection.js";
import { WaconService } from "../core/service.js";
import { loadConfig } from "../core/config.js";
import { localApi, type WaconApi } from "../mcp/api.js";
import { buildMcpServer } from "../mcp/server.js";
import { writeDaemonInfo, clearDaemonInfo, newToken } from "./lifecycle.js";
import { AUTH_DIR, ensureDirs } from "../core/paths.js";
import { readSelfIdentity } from "../core/auth-state.js";
import { evaluateHealth, listenAddress } from "./health.js";

const RPC_METHODS = new Set<keyof WaconApi>([
  "status",
  "qr",
  "listChats",
  "chatOverview",
  "readMessages",
  "messagesByIds",
  "messageStatuses",
  "react",
  "messageReactions",
  "searchMessages",
  "findLinks",
  "searchContacts",
  "recall",
  "listEpisodes",
  "readEpisode",
  "summarizeEpisode",
  "groupInfo",
  "send",
  "startWatch",
  "stopWatch",
  "watchStatus",
  "waitForMessages",
  "suggestWatchWindow",
  "digest",
  "setPresence",
  "markRead",
  "getProfile",
  "observe",
  "analyzeContact",
  "getPersona",
  "initAll",
  "rememberFact",
  "forgetFact",
  "getFacts",
  "tagChat",
  "untagChat",
  "listSpecialChats",
  "consultPlaybook",
  "prepareReply",
  "doctor",
  "viewImage",
  "transcribeAudio",
  "errorLog",
  "scheduleEvent",
  "listEvents",
  "cancelEvent",
  "completeEvent",
  "addTask",
  "listTasks",
  "completeTask",
  "getAgenda",
  "waitForTriggers",
  "resolveContact",
  "analysisTargets",
  "runBulkAnalysis",
  "analysisStatus",
  "getAnalysisBundle",
  "listSuggestedEvents",
  "confirmSuggestedEvent",
  "dismissSuggestedEvent",
  "dismissStaleSuggestions",
  "staleSuggestionCount",
  "readReceiptsMode",
  "contactPresence",
  "inbox",
  "commitments",
  "briefing",
  "groupMembers",
  "analyzeGroupMembers",
  "syncStickers",
  "listStickers",
  "sendSticker",
  "sendFile",
  "sendVoice",
  "logout",
  "relogin",
]);

export async function runDaemon(): Promise<void> {
  ensureDirs();
  const config = loadConfig();
  const { host, port } = listenAddress(config.daemonPort);
  const store = new Store();
  const connection = new WhatsAppConnection(store);
  const service = new WaconService(store, connection);
  const api = localApi(service, { port, pid: process.pid });
  const token = newToken();

  const app = express();
  app.use(express.json({ limit: "2mb" }));

  // Health is intentionally public: the spawner needs it to detect a live
  // daemon even when its token file is stale, and a container healthcheck has
  // no token. It reveals no messages, only whether the daemon works. Always
  // 200 while the process answers (the CLI treats non-200 as "dead, respawn");
  // `healthy` says whether it actually works.
  app.get("/health", (_req, res) => {
    res.json(
      evaluateHealth({
        connectionState: connection.state,
        probeStore: () => store.setMeta("health.probe", String(Date.now())),
        ingest: connection.ingest.stats(),
        lastAuthError: connection.lastAuthError,
        pid: process.pid,
      })
    );
  });

  app.use((req, res, next) => {
    const header = req.headers.authorization ?? "";
    const provided = header.startsWith("Bearer ") ? header.slice(7) : (req.headers["x-wacon-token"] as string | undefined);
    if (provided !== token) {
      res.status(401).json({ error: "Invalid or missing Wacon token. Read it from daemon.json in WACON_HOME (default ~/.wacon)" });
      return;
    }
    next();
  });

  /**
   * Single RPC surface: { method: keyof WaconApi, args: unknown[] }.
   * Tool-level input validation happens in the MCP layer; the CLI passes
   * already-typed values. The whitelist prevents calling anything else.
   */
  app.post("/rpc", (req, res) => {
    void (async () => {
      const { method, args } = req.body as { method?: string; args?: unknown[] };
      if (!method || !RPC_METHODS.has(method as keyof WaconApi)) {
        res.status(400).json({ error: `Unknown method: ${method}` });
        return;
      }
      try {
        const fn = api[method as keyof WaconApi] as (...a: unknown[]) => Promise<unknown>;
        // JSON turns omitted optional args into null, which would defeat the
        // default parameter values downstream (and hand null to SQLite).
        // No WaconApi method takes a meaningful null, so restore undefined.
        const cleanArgs = (args ?? []).map((a) => (a === null ? undefined : a));
        const result = await fn(...cleanArgs);
        res.json({ result: result ?? null });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  // MCP over Streamable HTTP (stateless): any local agent can connect to
  // http://127.0.0.1:<port>/mcp with the Bearer token from daemon.json.
  app.post("/mcp", (req, res) => {
    void (async () => {
      const mcpServer = buildMcpServer(api, "http-agent");
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void mcpServer.close();
      });
      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        if (!res.headersSent) {
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        }
      }
    })();
  });
  app.get("/mcp", (_req, res) => {
    res.status(405).json({ error: "Stateless MCP server: use POST" });
  });

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(port, host, () => resolve());
    server.on("error", reject);
  });

  writeDaemonInfo({ port, token, pid: process.pid, startedAt: new Date().toISOString() });
  console.log(`[wacon] daemon listening on ${host}:${port}`);

  const shutdown = async () => {
    clearDaemonInfo();
    service.scheduler.stop();
    service.watch.releaseAll(); // unblock any long-polling agent before we die
    await connection.stop().catch(() => undefined);
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const indexed = store.backfillVectors();
  if (indexed > 0) console.log(`[wacon] memory index: vectorized ${indexed} messages`);

  // Pin our own identity BEFORE any heuristic runs, so none can claim it.
  const me = readSelfIdentity(AUTH_DIR);
  store.setSelf(me.pn, me.lid);
  const linked = store.backfillJidMapFromGreetings();
  if (linked > 0) console.log(`[wacon] @lid map: linked ${linked} contacts to their chats`);

  service.scheduler.start();
  console.log(`[wacon] proactive scheduler started`);

  await connection.start();
  console.log(`[wacon] whatsapp connection started (state: ${connection.state})`);
}
