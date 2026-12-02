FROM node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src/ ./src/
RUN npm run build

FROM node:22-slim
# Non-root unprivileged runtime cell user (mirrors systemd-nspawn UID remapping)
RUN useradd -m -u 10001 -s /bin/bash hatch
WORKDIR /app
COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist
COPY frontend/ ./frontend/
COPY skills/ ./skills/
RUN mkdir -p /app/workspace && chown -R hatch:hatch /app

USER hatch
ENV HOST=0.0.0.0 PORT=8080 NODE_ENV=production
EXPOSE 8080
CMD ["node", "dist/backend/server.js"]
