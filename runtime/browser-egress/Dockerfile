FROM node:24-bookworm-slim

ENV HOST=0.0.0.0 PORT=3130 NODE_ENV=production
WORKDIR /app

COPY runtime/browser-egress/package.json runtime/browser-egress/package-lock.json ./
RUN npm ci --omit=dev
COPY runtime/browser-egress/server.mjs ./server.mjs

RUN useradd --no-create-home --uid 10001 --shell /usr/sbin/nologin museproxy
USER 10001:10001
CMD ["node", "server.mjs"]
