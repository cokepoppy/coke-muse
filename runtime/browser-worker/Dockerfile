FROM mcr.microsoft.com/playwright:v1.65.2-noble

ENV NODE_ENV=production HOST=0.0.0.0 PORT=8092 \
    HOME=/tmp/muse-browser-home \
    XDG_CACHE_HOME=/tmp/muse-browser-cache
WORKDIR /app

COPY runtime/browser-worker/package.json runtime/browser-worker/package-lock.json ./
RUN npm ci --omit=dev
COPY runtime/browser-worker/server.mjs ./server.mjs
RUN chown -R pwuser:pwuser /app

USER pwuser
CMD ["node", "server.mjs"]
