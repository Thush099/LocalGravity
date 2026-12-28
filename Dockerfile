FROM node:22-slim

WORKDIR /app

ENV NODE_ENV=production \
    LOCALGRAVITY_HOST=0.0.0.0 \
    PORT=3847 \
    LOCALGRAVITY_DISABLE_AGENDA_NOTIFIER=1 \
    LOG_LEVEL=info

COPY package.json ./
COPY backend ./backend
COPY ui ./ui
COPY scripts ./scripts

RUN mkdir -p /data && chown -R node:node /app /data
ENV LOCALGRAVITY_HOME=/data

USER node
EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3847) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "backend/server.mjs"]
