---
tags: [wacon, dependencias]
---

# Baileys

`@whiskeysockets/baileys` declarada como **`^7.0.0-rc.3`** en `package.json`; el `package-lock.json` la fija en **7.0.0-rc13**, que es la que se instala y contra la que se prueba. Es la librería de ingeniería inversa del protocolo WhatsApp Web más mantenida (2026). Habla el WebSocket multi-device directamente: sin Chromium, sin Puppeteer.

## Por qué esta y no otras
- **whatsapp-web.js**: necesita un Chromium headless completo (pesado, frágil ante cambios de UI)
- **whatsmeow** (Go): excelente, pero partiría el stack (MCP SDK y tooling en TS)

## Cómo la usamos (`core/connection.ts`)
- `useMultiFileAuthState(~/.wacon/auth)` + `makeCacheableSignalKeyStore`
- `syncFullHistory: true`, `markOnlineOnConnect: false` (ver [[Guardrails-y-Seguridad]])
- Eventos consumidos: `connection.update` (QR/reconexión), `messaging-history.set` (sync masivo, troceado en lotes de ≤100 mensajes por transacción y cada mensaje aislado), `messaging-history.status` (sync completa/pausada), `messages.upsert`, `messages.update` (recibos), `messages.delete`, `chats.upsert`, `chats.update`, `contacts.upsert`, `contacts.update`, `groups.update`, `group-participants.update`, `lid-mapping.update`, `presence.update`, `creds.update`
- El estado de la sync de historial queda en `meta.history_sync` y lo reportan `wacon status` (línea `sync:`) y `wacon doctor` («Sincronización de historial»)
- Los handlers solo encolan: todo lo que escribe en la DB pasa por una cola de ingesta FIFO (`src/core/ingest-queue.ts`) que guarda en orden, un lote por transacción, cediendo el event loop cada ~20 ms; así un historial grande no retrasa `creds.update` ni `connection.update` (que, junto con `presence.update`, se atienden directo). Si se acumulan 20 000 elementos sin guardar, el siguiente evento espera (se guarda en el acto hasta bajar a 10 000): nada se descarta, y cada llenado queda en stderr y en `wacon status` (línea `ingesta:`) / `wacon doctor` («Cola de ingesta»). Al parar el daemon se guarda lo pendiente antes de cerrar la DB
- Reconexión: backoff exponencial 2s→60s; `loggedOut` limpia credenciales

## Gotchas conocidos
- `makeInMemoryStore` fue eliminado en v7 → nuestro store SQLite propio es obligatorio (y mejor)
- JIDs `@lid` (privacy LIDs) conviven con `@s.whatsapp.net` → pendiente mapear ([[Roadmap]])
- Timestamps a veces `Long` → normalizados con `toMillis`

Relacionado: [[Arquitectura]]
