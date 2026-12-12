# Imagen oficial de Wacon: un contenedor = un tenant (un daemon, una cuenta de
# WhatsApp, un WACON_HOME). Guía de despliegue: docs/DEPLOYMENT.md
#
#   docker build -t wacon:local .
#   docker build --build-arg INSTALL_FFMPEG=true -t wacon:local .   # notas de voz

FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV WACON_SKIP_POSTINSTALL=1
COPY package.json package-lock.json tsconfig.json tsup.config.ts ./
COPY scripts ./scripts
COPY src ./src
# --ignore-scripts: better-sqlite3 trae su binario N-API en prebuilds/ y no
# necesita ningún script de instalación, pero `npm ci` (npm 10 y 11) arma el
# árbol desde package-lock.json, que no guarda su "gypfile": false; al ver
# binding.gyp le inyecta un `node-gyp rebuild` implícito que exige Python y
# compilador (que esta imagen slim no trae). Los demás scripts de install del
# árbol no hacen falta (comprobación de versión de Node en baileys, aviso de
# protobufjs, optimización de esbuild; el postinstall propio ya se salta con
# WACON_SKIP_POSTINSTALL). Por eso `prepare` no corre solo: se compila dist/
# a mano y luego se quitan las devDependencies.
RUN npm ci --ignore-scripts && npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-bookworm-slim
ARG INSTALL_FFMPEG=false
RUN if [ "$INSTALL_FFMPEG" = "true" ]; then \
      apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*; \
    fi
ENV NODE_ENV=production \
    WACON_HOME=/data \
    WACON_BIND_HOST=0.0.0.0 \
    WACON_PORT=8317 \
    WACON_SKIP_POSTINSTALL=1 \
    HOME=/tmp
WORKDIR /app
# El código pertenece a root y es de solo lectura para el proceso: lo único
# escribible es /data (el volumen del tenant) y /tmp.
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
COPY skills ./skills
COPY deploy/healthcheck.mjs ./deploy/healthcheck.mjs
RUN chmod +x dist/index.js && ln -s /app/dist/index.js /usr/local/bin/wacon \
    && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8317
HEALTHCHECK --interval=30s --timeout=6s --start-period=60s --retries=3 \
  CMD ["node", "/app/deploy/healthcheck.mjs"]
CMD ["node", "/app/dist/daemon.js"]
