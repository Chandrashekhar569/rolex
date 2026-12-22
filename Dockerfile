FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY server.js db.js env.js providers.js ./
COPY index.html styles.css app.js ./
COPY exchange.html exchange.css exchange.js ./
COPY gold365.html gold365.css ./
COPY 11xplay.html 11xplay.css ./
COPY panel-core.js ./
COPY assets ./assets

RUN mkdir -p /app/data /app/uploads/qrs /app/uploads/screenshots

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/rolexpanel.db

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "server.js"]
