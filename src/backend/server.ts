import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { AuthAndTenantManager } from "./auth.js";
import { fingerprintArtifact } from "./sentinelGateway.js";
import { HatchStateStore } from "./store.js";
import type { BrowserAction, GrantScope, LibraryArtifactRecord, PublishedArtifact, SpaceRecord } from "./types.js";

const DEFAULT_PORT = Number(process.env.PORT ?? 8080);
const SPACE_SCHEDULE_RULES = new Set(["手动维护", "工作日查看", "周末查看", "常驻置顶"]);
const SAFE_SPACE_ID = /^[a-zA-Z0-9_-]{1,100}$/;

function boundedText(value: unknown, label: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string") throw new Error(`INVALID_INPUT: ${label}格式不正确。`);
  const normalized = value.trim();
  if ((!allowEmpty && !normalized) || Array.from(normalized).length > maxLength) {
    throw new Error(`INVALID_INPUT: ${label}不能为空且不能超过${maxLength}个字符。`);
  }
  return normalized;
}

function boundedContent(value: unknown): string {
  if (typeof value !== "string") throw new Error("INVALID_INPUT: 产物内容格式不正确。");
  if (Array.from(value).length > 30_000) throw new Error("INVALID_INPUT: 产物内容不能超过 30000 个字符。");
  return value;
}

function safeSpaceSegment(raw: string): string {
  let value: string;
  try { value = decodeURIComponent(raw); } catch { throw new Error("INVALID_INPUT: Space 地址格式不正确。"); }
  if (!SAFE_SPACE_ID.test(value)) throw new Error("INVALID_INPUT: Space 地址格式不正确。");
  return value;
}

function safeLibraryArtifactSegment(raw: string): string {
  let value: string;
  try { value = decodeURIComponent(raw); } catch { throw new Error("INVALID_INPUT: 文本产物地址格式不正确。"); }
  if (!SAFE_SPACE_ID.test(value)) throw new Error("INVALID_INPUT: 文本产物地址格式不正确。");
  return value;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[character] as string);
}

function sendHtml(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store, no-cache, private",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  });
  res.end(body);
}

function publicPrefix(req: http.IncomingMessage): string {
  const value = req.headers["x-forwarded-prefix"];
  return typeof value === "string" && /^\/[A-Za-z0-9_-]{1,32}$/.test(value) ? value : "";
}

function libraryArtifactsForOwner(store: HatchStateStore, prefix = ""): Array<LibraryArtifactRecord & {
  publishedShares: Array<{ shareUuid: string; url: string; createdAt: number }>;
}> {
  const state = store.read();
  const shares = Array.isArray(state.publishedArtifacts) ? state.publishedArtifacts : [];
  return state.libraryArtifacts.map((artifact) => ({
    ...artifact,
    publishedShares: shares
      .filter((share) => share.artifactId === artifact.artifactId && /^[a-f0-9]{64}$/.test(share.shareUuid))
      .map((share) => ({ shareUuid: share.shareUuid, url: prefix + "/s/" + share.shareUuid, createdAt: share.createdAt })),
  }));
}

function publicSharePage(artifact: PublishedArtifact): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<meta name="referrer" content="no-referrer"><title>' + escapeHtml(artifact.title) + '</title>'
    + '<style>body{margin:0;background:#f7f5f0;color:#1f2937;font:16px/1.65 system-ui,-apple-system,sans-serif}'
    + 'main{max-width:760px;margin:8vh auto;padding:32px;background:white;border:1px solid #e5e7eb;border-radius:20px}'
    + 'h1{font-size:24px;line-height:1.3;margin:0 0 16px}p{color:#6b7280;font-size:13px}'
    + 'pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;background:#faf9f6;padding:20px;border-radius:14px}'
    + '@media(max-width:640px){main{margin:0;min-height:100vh;border:0;border-radius:0;padding:24px 18px;box-sizing:border-box}}</style>'
    + '</head><body><main><h1>' + escapeHtml(artifact.title) + '</h1>'
    + '<p>此文本由持有随机分享链接的用户共享。</p><pre>' + escapeHtml(artifact.content) + '</pre>'
    + '</main></body></html>';
}

async function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
    } else if (!tooLarge) {
      chunks.push(buffer);
    }
  }
  if (tooLarge) throw new Error("PAYLOAD_TOO_LARGE: 请求内容超出限制。");
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  return (text ? JSON.parse(text) : {}) as T;
}

function extractToken(req: http.IncomingMessage): string | null {
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0 || part.slice(0, separator).trim() !== "muse_session") continue;
      const value = part.slice(separator + 1).trim();
      if (value) {
        try { return decodeURIComponent(value); } catch { return null; }
      }
    }
  }
  return null;
}

function requestIsSameOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  const fetchSite = req.headers["sec-fetch-site"];
  if (!origin) return fetchSite !== "cross-site";

  const forwardedHost = req.headers["x-forwarded-host"];
  const rawHost = typeof forwardedHost === "string" ? forwardedHost : req.headers.host ?? "";
  const expectedHost = rawHost.split(",")[0].trim().toLowerCase();
  const forwardedProto = req.headers["x-forwarded-proto"];
  const expectedProto = typeof forwardedProto === "string"
    ? forwardedProto.split(",")[0].trim().toLowerCase()
    : (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  try {
    const parsedOrigin = new URL(origin);
    return parsedOrigin.host.toLowerCase() === expectedHost
      && parsedOrigin.protocol === `${expectedProto}:`;
  } catch {
    return false;
  }
}

function clientAddress(req: http.IncomingMessage): string {
  const forwardedAddress = req.headers["x-real-ip"];
  if (typeof forwardedAddress === "string" && isIP(forwardedAddress.trim())) return forwardedAddress.trim();
  return req.socket.remoteAddress ?? "unknown";
}

function sessionCookie(req: http.IncomingMessage, token: string, maxAge: number): string {
  const prefix = publicPrefix(req);
  const forwardedProto = req.headers["x-forwarded-proto"];
  const secure = (req.socket as { encrypted?: boolean }).encrypted === true
    || (typeof forwardedProto === "string" && forwardedProto.split(",")[0].trim().toLowerCase() === "https");
  return `muse_session=${encodeURIComponent(token)}; HttpOnly; Path=${prefix || ""}/; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export interface ServerOptions {
  rootWorkspaceDir?: string;
  frontendPath?: string;
}

export function createHatchServer(options?: ServerOptions): http.Server {
  const frontendPath = options?.frontendPath ?? path.resolve(process.cwd(), "frontend", "index.html");
  const auth = new AuthAndTenantManager(options?.rootWorkspaceDir);

  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", `http://localhost:${DEFAULT_PORT}`);
    const pathname = parsed.pathname;

    try {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && !requestIsSameOrigin(req)) {
        sendJson(res, 403, { error: "请求来源不匹配。" }, { "Cache-Control": "no-store" });
        return;
      }

      if (method === "GET" && pathname === "/") {
        if (fs.existsSync(frontendPath)) {
          const html = fs.readFileSync(frontendPath, "utf-8");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          res.end(html);
          return;
        }
        sendJson(res, 200, { service: "Meta Muse TS Hatch Runtime", status: "ok" });
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, { status: "ok", runtime: "TypeScript / Node.js" }, { "Cache-Control": "no-store" });
        return;
      }

      if (method === "GET" && pathname.startsWith("/s/")) {
        const match = pathname.match(/^\/s\/([a-f0-9]{64})$/);
        const artifact = match ? auth.findPublishedArtifact(match[1]) : null;
        if (!artifact) {
          sendHtml(res, 404, "<!doctype html><html><head><meta charset=\"utf-8\"><title>Not found</title></head><body><main><h1>分享链接不可用</h1></main></body></html>");
          return;
        }
        sendHtml(res, 200, publicSharePage(artifact));
        return;
      }

      if (method === "POST" && pathname === "/api/auth/login") {
        const body = await readJsonBody<{ username?: unknown; password?: unknown }>(req, 8 * 1024);
        const username = typeof body.username === "string" ? body.username : "";
        const password = typeof body.password === "string" ? body.password : "";
        let login: ReturnType<AuthAndTenantManager["login"]>;
        try {
          login = auth.login(username, password, clientAddress(req));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith("RATE_LIMITED:")) {
            const seconds = Number(message.match(/\d+/)?.[0] ?? 900);
            sendJson(res, 429, { error: "登录尝试过多，请稍后再试。" }, {
              "Retry-After": String(Math.max(1, Math.min(seconds, 900))),
              "Cache-Control": "no-store",
            });
            return;
          }
          if (message.startsWith("UNAUTHORIZED:")) {
            sendJson(res, 401, { error: "用户名或密码不正确。" }, { "Cache-Control": "no-store" });
            return;
          }
          throw err;
        }
        const { token, user } = login;
        const ctx = auth.authenticate(token)!;
        sendJson(
          res,
          200,
          {
            user,
            agentName: ctx.workspace.getAgentName(),
            workspaceFiles: ctx.workspace.listFiles(),
            spaces: ctx.store.read().spaces,
            libraryArtifacts: libraryArtifactsForOwner(ctx.store, publicPrefix(req)),
            pendingApprovals: ctx.sentinel.listPending(),
            activities: ctx.store.listActivities(50),
            chats: ctx.store.listChatConversations(),
            browserState: ctx.browser.getState(),
          },
          {
            "Set-Cookie": sessionCookie(req, token, 12 * 60 * 60),
            "Cache-Control": "no-store",
          }
        );
        return;
      }

      if (method === "POST" && pathname === "/api/auth/logout") {
        await auth.logout(extractToken(req));
        sendJson(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": sessionCookie(req, "", 0),
            "Cache-Control": "no-store",
          }
        );
        return;
      }

      // Authenticated per-user sandbox routes below
      const ctx = auth.authenticate(extractToken(req));
      if (!ctx) {
        sendJson(res, 401, { error: "UNAUTHORIZED: 请先登录。" }, { "Cache-Control": "no-store" });
        return;
      }
      res.setHeader("Cache-Control", "private, no-store");

      if (method === "GET" && pathname === "/api/auth/me") {
        sendJson(res, 200, {
          user: ctx.user,
          agentName: ctx.workspace.getAgentName(),
          workspaceFiles: ctx.workspace.listFiles(),
          spaces: ctx.store.read().spaces,
          libraryArtifacts: libraryArtifactsForOwner(ctx.store, publicPrefix(req)),
          pendingApprovals: ctx.sentinel.listPending(),
          activities: ctx.store.listActivities(50),
          chats: ctx.store.listChatConversations(),
          browserState: ctx.browser.getState(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/workspace/files") {
        sendJson(res, 200, { agentName: ctx.workspace.getAgentName(), files: ctx.workspace.listFiles() });
        return;
      }

      if (method === "GET" && pathname === "/api/library/artifacts") {
        sendJson(res, 200, { artifacts: libraryArtifactsForOwner(ctx.store, publicPrefix(req)) });
        return;
      }

      if (method === "POST" && pathname === "/api/library/artifacts") {
        const body = await readJsonBody<Record<string, unknown>>(req, 160 * 1024);
        const title = boundedText(body.title, "产物标题", 160);
        const subtitle = boundedText(body.subtitle ?? "", "说明", 500, true);
        const content = boundedContent(body.content ?? "");
        const type = body.type ?? "DOC";
        if (type !== "DOC" && type !== "NOTE") throw new Error("INVALID_INPUT: 当前只支持文档和笔记。");
        const created = ctx.store.mutate((draft) => {
          if (draft.libraryArtifacts.length >= 100) throw new Error("CONFLICT: 每个账号最多保存 100 个文本产物。");
          const now = Date.now();
          const artifact: LibraryArtifactRecord = {
            artifactId: crypto.randomUUID(), type, title, subtitle, content,
            createdAt: now, updatedAt: now,
          };
          draft.libraryArtifacts.unshift(artifact);
          return artifact;
        });
        ctx.store.logActivity("workspace", "Library", `保存文本产物「${created.title}」`, "ARTIFACT");
        sendJson(res, 200, created);
        return;
      }

      const libraryArtifactPath = pathname.match(/^\/api\/library\/artifacts\/([^/]+)$/);
      const libraryPublishPath = pathname.match(/^\/api\/library\/artifacts\/([^/]+)\/publish$/);
      if (method === "POST" && libraryPublishPath) {
        const artifactId = safeLibraryArtifactSegment(libraryPublishPath[1]);
        const artifact = ctx.store.read().libraryArtifacts.find((candidate) => candidate.artifactId === artifactId);
        if (!artifact) throw new Error("NOT_FOUND: Library artifact not found");
        if (ctx.store.read().approvals.some((approval) => approval.status === "pending" && approval.publicationArtifactId === artifactId)) {
          throw new Error("CONFLICT: 该产物已有待处理的分享审批。");
        }
        const processId = "ui_" + ctx.user.userId;
        ctx.sentinel.markProcessTainted(processId);
        const proposal = ctx.sentinel.proposeAction({
          processId,
          title: "请求公开分享文本产物「" + artifact.title + "」",
          connector: "Library Public Share",
          actionType: "单次公开分享",
          target: "持有随机链接者可查看；链接将在批准后生成",
          payloadText: ("文本产物：" + artifact.title + "\n\n" + artifact.content).slice(0, 11_800),
          piiScanText: artifact.content,
          publicationArtifactId: artifact.artifactId,
          publicationFingerprint: fingerprintArtifact(artifact.title, artifact.content),
        });
        sendJson(res, 200, { ...proposal, publicationArtifactId: artifactId });
        return;
      }

      const librarySharePath = pathname.match(/^\/api\/library\/artifacts\/([^/]+)\/shares\/([a-f0-9]{64})$/);
      if (method === "DELETE" && librarySharePath) {
        const artifactId = safeLibraryArtifactSegment(librarySharePath[1]);
        const shareUuid = librarySharePath[2];
        const revoked = ctx.store.mutate((draft) => {
          if (!draft.libraryArtifacts.some((candidate) => candidate.artifactId === artifactId)) {
            throw new Error("NOT_FOUND: Library artifact not found");
          }
          const shares = Array.isArray(draft.publishedArtifacts) ? draft.publishedArtifacts : [];
          const index = shares.findIndex((share) => share.artifactId === artifactId && share.shareUuid === shareUuid);
          if (index < 0) throw new Error("NOT_FOUND: Public share not found");
          shares.splice(index, 1);
          draft.publishedArtifacts = shares;
          return true;
        });
        if (revoked) {
          ctx.store.logActivity("workspace", "Library", "撤销一个公开分享链接", "REVOKED");
          sendJson(res, 200, { ok: true });
        }
        return;
      }

      if (method === "PATCH" && libraryArtifactPath) {
        const artifactId = safeLibraryArtifactSegment(libraryArtifactPath[1]);
        const body = await readJsonBody<Record<string, unknown>>(req, 160 * 1024);
        const updated = ctx.store.mutate((draft) => {
          const artifact = draft.libraryArtifacts.find((candidate) => candidate.artifactId === artifactId);
          if (!artifact) throw new Error("NOT_FOUND: Library artifact not found");
          let changed = false;
          let publicationRelevantChanged = false;
          if (Object.hasOwn(body, "title")) {
            const nextTitle = boundedText(body.title, "产物标题", 160);
            publicationRelevantChanged ||= nextTitle !== artifact.title;
            artifact.title = nextTitle;
            changed = true;
          }
          if (Object.hasOwn(body, "subtitle")) { artifact.subtitle = boundedText(body.subtitle, "说明", 500, true); changed = true; }
          if (Object.hasOwn(body, "content")) {
            const nextContent = boundedContent(body.content);
            publicationRelevantChanged ||= nextContent !== artifact.content;
            artifact.content = nextContent;
            changed = true;
          }
          if (Object.hasOwn(body, "type")) {
            if (body.type !== "DOC" && body.type !== "NOTE") throw new Error("INVALID_INPUT: 当前只支持文档和笔记。");
            artifact.type = body.type;
            changed = true;
          }
          if (!changed) throw new Error("INVALID_INPUT: 没有可更新的产物字段。");
          artifact.updatedAt = Date.now();
          if (publicationRelevantChanged) {
            for (const approval of draft.approvals) {
              if (approval.status === "pending" && approval.publicationArtifactId === artifactId) {
                approval.status = "denied";
                approval.grantScope = "Deny";
                approval.resolvedAt = Date.now();
              }
            }
          }
          return artifact;
        });
        ctx.store.logActivity("workspace", "Library", `更新文本产物「${updated.title}」`, "ARTIFACT");
        sendJson(res, 200, updated);
        return;
      }

      if (method === "DELETE" && libraryArtifactPath) {
        const artifactId = safeLibraryArtifactSegment(libraryArtifactPath[1]);
        const removed = ctx.store.mutate((draft) => {
          const index = draft.libraryArtifacts.findIndex((candidate) => candidate.artifactId === artifactId);
          if (index < 0) throw new Error("NOT_FOUND: Library artifact not found");
          const [artifact] = draft.libraryArtifacts.splice(index, 1);
          draft.publishedArtifacts = (Array.isArray(draft.publishedArtifacts) ? draft.publishedArtifacts : [])
            .filter((share) => share.artifactId !== artifactId);
          for (const approval of draft.approvals) {
            if (approval.status === "pending" && approval.publicationArtifactId === artifactId) {
              approval.status = "denied";
              approval.grantScope = "Deny";
              approval.resolvedAt = Date.now();
            }
          }
          return artifact;
        });
        ctx.store.logActivity("workspace", "Library", `删除文本产物「${removed.title}」`, "ARTIFACT");
        sendJson(res, 200, { ok: true, artifactId });
        return;
      }

      if (method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody<{ conversationId?: string; message?: string }>(req, 20 * 1024);
        const conversationId = body.conversationId ?? "";
        const message = body.message?.trim() ?? "";
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(conversationId) || !message || message.length > 12_000) {
          sendJson(res, 400, { error: "对话内容格式不正确或超过长度限制。" });
          return;
        }

        const runtimeToken = process.env.MUSE_RUNTIME_TOKEN;
        const runtimeUrl = process.env.MUSE_RUNTIME_URL ?? "http://muse-runtime:8090";
        if (!runtimeToken) {
          sendJson(res, 503, { error: "DSH Runtime 尚未配置。" });
          return;
        }

        let parsedRuntimeUrl: URL;
        try {
          parsedRuntimeUrl = new URL(runtimeUrl);
        } catch {
          sendJson(res, 503, { error: "DSH Runtime 地址配置无效。" });
          return;
        }
        if (parsedRuntimeUrl.protocol !== "http:" || parsedRuntimeUrl.hostname !== "muse-runtime" || parsedRuntimeUrl.port !== "8090") {
          sendJson(res, 503, { error: "DSH Runtime 地址配置无效。" });
          return;
        }

        try {
          const runtimeRes = await fetch(new URL("/run", parsedRuntimeUrl), {
            method: "POST",
            redirect: "error",
            headers: { authorization: `Bearer ${runtimeToken}`, "content-type": "application/json" },
            body: JSON.stringify({
              userId: ctx.user.userId,
              browserSessionId: ctx.browser.getState().sessionId,
              conversationId,
              message,
            }),
            signal: AbortSignal.timeout(180_000),
          });
          const runtimeData = await runtimeRes.json().catch(() => null) as { sessionId?: unknown; message?: unknown } | null;
          if (runtimeRes.status === 409) {
            sendJson(res, 409, { error: "这条对话已有一条回复正在生成，请稍等片刻再试。" });
            return;
          }
          if (!runtimeRes.ok || typeof runtimeData?.sessionId !== "string" || typeof runtimeData.message !== "string") {
            sendJson(res, 502, { error: "DSH 暂时无法生成回复，请稍后重试。" });
            return;
          }
          const responseLimit = 12_000;
          const truncationNote = "\n\n[此回复过长，已截断；可以继续追问。]";
          const assistantMessage = runtimeData.message.length > responseLimit
            ? runtimeData.message.slice(0, responseLimit - truncationNote.length) + truncationNote
            : runtimeData.message;
          ctx.store.saveChatTurn(conversationId, message, assistantMessage);
          ctx.store.logActivity("agent", "Muse DSH Runtime", "完成一轮真实模型对话", "REPLY");
          sendJson(res, 200, { sessionId: runtimeData.sessionId, message: assistantMessage });
        } catch {
          sendJson(res, 502, { error: "DSH 暂时无法生成回复，请稍后重试。" });
        }
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/workspace/files/")) {
        const relPath = decodeURIComponent(pathname.slice("/api/workspace/files/".length));
        const body = await readJsonBody<{ content: string }>(req);
        sendJson(res, 200, ctx.workspace.writeFile(relPath, body.content ?? ""));
        return;
      }

      if (method === "POST" && pathname === "/api/workspace/forget") {
        const body = await readJsonBody<{ topic: string }>(req);
        sendJson(res, 200, ctx.workspace.forgetTopic(body.topic ?? ""));
        return;
      }

      if (method === "GET" && pathname === "/api/sentinel/pending") {
        sendJson(res, 200, { pending: ctx.sentinel.listPending() });
        return;
      }

      if (method === "POST" && pathname === "/api/sentinel/propose") {
        const body = await readJsonBody<{
          title: string;
          connector: string;
          actionType: string;
          target: string;
          payloadText?: string;
          isPayment?: boolean;
          amountUsd?: number;
        }>(req);
        const procId = `ui_${ctx.user.userId}`;
        ctx.sentinel.markProcessTainted(procId);
        const result = ctx.sentinel.proposeAction({
          processId: procId,
          title: body.title,
          connector: body.connector,
          actionType: body.actionType,
          target: body.target,
          payloadText: body.payloadText,
          isPayment: body.isPayment,
          amountUsd: body.amountUsd,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/sentinel/decide/")) {
        const approvalId = decodeURIComponent(pathname.slice("/api/sentinel/decide/".length));
        const body = await readJsonBody<{ grantScope: GrantScope }>(req);
        const result = ctx.sentinel.decideOutOfBand(approvalId, body.grantScope);
        if (result.shareUrl) result.shareUrl = publicPrefix(req) + result.shareUrl;
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/browser/state") {
        const state = await ctx.browser.refresh();
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/navigate") {
        const body = await readJsonBody<{ url?: string }>(req, 8 * 1024);
        if (typeof body.url !== "string") {
          sendJson(res, 400, { error: "INVALID_URL: 请输入网页地址。" });
          return;
        }
        const state = await ctx.browser.navigate(body.url);
        const hostname = new URL(state.url).hostname;
        ctx.store.logActivity("browser", "Browser User", `打开隔离浏览器站点 ${hostname}（状态：${state.status}）`, state.status.toUpperCase());
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/takeover") {
        const body = await readJsonBody<{ enabled?: boolean }>(req, 1024);
        if (body.enabled !== true && body.enabled !== false) {
          sendJson(res, 400, { error: "INVALID_ACTION: 接管状态不正确。" });
          return;
        }
        const state = body.enabled ? await ctx.browser.beginUserTakeover() : await ctx.browser.endUserTakeover();
        ctx.store.logActivity("browser", "Browser User", body.enabled ? "用户接管隔离浏览器" : "用户结束浏览器接管", body.enabled ? "TAKEOVER" : "USER_RETURN");
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/resume") {
        const state = await ctx.browser.endUserTakeover();
        ctx.store.logActivity("browser", "Browser User", "用户结束浏览器接管；页面仍保持打开", "USER_RETURN");
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/action") {
        const body = await readJsonBody<{ action?: BrowserAction }>(req, 4 * 1024);
        if (!body.action || typeof body.action !== "object") {
          sendJson(res, 400, { error: "INVALID_ACTION: 浏览器操作格式不正确。" });
          return;
        }
        const state = await ctx.browser.performUserAction(body.action);
        const actionLabel = body.action.type === "click" ? "点击"
          : body.action.type === "type" ? "输入文字"
          : body.action.type === "press" ? "按键"
          : body.action.type === "scroll" ? "滚动"
          : "导航";
        let hostname = "当前页面";
        try { hostname = new URL(state.url).hostname; } catch { /* about:blank */ }
        ctx.store.logActivity("browser", "Browser User", `用户在隔离浏览器${actionLabel}（${hostname}）；未记录输入内容`, "USER_ACTION");
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/close") {
        await ctx.browser.close();
        const state = ctx.browser.getState();
        ctx.store.logActivity("browser", "Browser User", "用户关闭隔离浏览器会话", "CLOSED");
        sendJson(res, 200, state);
        return;
      }

      if (method === "GET" && pathname === "/api/spaces") {
        sendJson(res, 200, { spaces: ctx.store.read().spaces });
        return;
      }

      if (method === "POST" && pathname === "/api/spaces") {
        const body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024);
        const name = boundedText(body.name, "Space 名称", 80);
        const emoji = boundedText(body.emoji ?? "📌", "图标", 8);
        const description = boundedText(body.description ?? "", "说明", 500, true);
        const scheduleRule = boundedText(body.scheduleRule ?? "手动维护", "查看偏好", 40);
        if (!SPACE_SCHEDULE_RULES.has(scheduleRule)) throw new Error("INVALID_INPUT: 查看偏好不在允许范围内。");
        const created = ctx.store.mutate((draft) => {
          if (draft.spaces.length >= 100) throw new Error("CONFLICT: 每个账号最多保存 100 个 Space。");
          const sp: SpaceRecord = {
            spaceId: `space-${crypto.randomUUID()}`,
            name,
            emoji,
            description,
            pinned: true,
            inMainTabs: false,
            scheduleRule,
            items: [],
            updatedAt: Date.now(),
          };
          draft.spaces.unshift(sp);
          return sp;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `创建本地 Space「${created.name}」`, "SPACE");
        sendJson(res, 200, created);
        return;
      }

      const spacePath = pathname.match(/^\/api\/spaces\/([^/]+)$/);
      if (method === "PATCH" && spacePath) {
        const spaceId = safeSpaceSegment(spacePath[1]);
        const body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024);
        const updated = ctx.store.mutate((draft) => {
          const space = draft.spaces.find((candidate) => candidate.spaceId === spaceId);
          if (!space) throw new Error("NOT_FOUND: Space not found");
          let changed = false;
          if (Object.hasOwn(body, "name")) { space.name = boundedText(body.name, "Space 名称", 80); changed = true; }
          if (Object.hasOwn(body, "emoji")) { space.emoji = boundedText(body.emoji, "图标", 8); changed = true; }
          if (Object.hasOwn(body, "description")) { space.description = boundedText(body.description, "说明", 500, true); changed = true; }
          if (Object.hasOwn(body, "scheduleRule")) {
            const rule = boundedText(body.scheduleRule, "查看偏好", 40);
            if (!SPACE_SCHEDULE_RULES.has(rule)) throw new Error("INVALID_INPUT: 查看偏好不在允许范围内。");
            space.scheduleRule = rule;
            changed = true;
          }
          if (Object.hasOwn(body, "pinned")) {
            if (typeof body.pinned !== "boolean") throw new Error("INVALID_INPUT: 固定状态格式不正确。");
            space.pinned = body.pinned;
            changed = true;
          }
          if (Object.hasOwn(body, "inMainTabs")) {
            if (typeof body.inMainTabs !== "boolean") throw new Error("INVALID_INPUT: 主标签状态格式不正确。");
            if (body.inMainTabs) {
              for (const candidate of draft.spaces) candidate.inMainTabs = candidate.spaceId === spaceId;
            } else {
              space.inMainTabs = false;
            }
            changed = true;
          }
          if (!changed) throw new Error("INVALID_INPUT: 没有可更新的 Space 字段。");
          space.updatedAt = Date.now();
          return space;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `更新本地 Space「${updated.name}」`, "SPACE");
        sendJson(res, 200, updated);
        return;
      }

      const spaceItemsPath = pathname.match(/^\/api\/spaces\/([^/]+)\/items$/);
      if (method === "POST" && spaceItemsPath) {
        const spaceId = safeSpaceSegment(spaceItemsPath[1]);
        const body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024);
        const text = boundedText(body.text, "清单内容", 1000);
        const updated = ctx.store.mutate((draft) => {
          const space = draft.spaces.find((candidate) => candidate.spaceId === spaceId);
          if (!space) throw new Error("NOT_FOUND: Space not found");
          if (space.items.length >= 100) throw new Error("CONFLICT: 每个 Space 最多保存 100 条清单。");
          space.items.unshift({ id: `item-${crypto.randomUUID()}`, text, done: false, meta: "手动添加" });
          space.updatedAt = Date.now();
          return space;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `向 Space「${updated.name}」添加一条手动记录`, "ITEM");
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/spaces/") && pathname.endsWith("/toggle-item")) {
        const rawSpaceId = pathname.slice("/api/spaces/".length, -"/toggle-item".length);
        const spaceId = safeSpaceSegment(rawSpaceId);
        const body = await readJsonBody<Record<string, unknown>>(req, 8 * 1024);
        const itemId = typeof body.itemId === "string" ? body.itemId : "";
        if (!SAFE_SPACE_ID.test(itemId)) throw new Error("INVALID_INPUT: 清单地址格式不正确。");
        const updated = ctx.store.mutate((draft) => {
          const sp = draft.spaces.find((s) => s.spaceId === spaceId);
          if (!sp) throw new Error("NOT_FOUND: Space not found");
          const item = sp.items.find((candidate) => candidate.id === itemId);
          if (!item) throw new Error("NOT_FOUND: Space item not found");
          item.done = !item.done;
          sp.updatedAt = Date.now();
          return sp;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `更新 Space「${updated.name}」的一条清单状态`, "ITEM");
        sendJson(res, 200, updated);
        return;
      }

      const spaceItemDeletePath = pathname.match(/^\/api\/spaces\/([^/]+)\/items\/([^/]+)$/);
      if (method === "DELETE" && spaceItemDeletePath) {
        const spaceId = safeSpaceSegment(spaceItemDeletePath[1]);
        const itemId = safeSpaceSegment(spaceItemDeletePath[2]);
        const updated = ctx.store.mutate((draft) => {
          const space = draft.spaces.find((candidate) => candidate.spaceId === spaceId);
          if (!space) throw new Error("NOT_FOUND: Space not found");
          const index = space.items.findIndex((candidate) => candidate.id === itemId);
          if (index < 0) throw new Error("NOT_FOUND: Space item not found");
          space.items.splice(index, 1);
          space.updatedAt = Date.now();
          return space;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `从 Space「${updated.name}」移除一条清单记录`, "ITEM");
        sendJson(res, 200, updated);
        return;
      }

      if (method === "DELETE" && spacePath) {
        const spaceId = safeSpaceSegment(spacePath[1]);
        const removed = ctx.store.mutate((draft) => {
          const index = draft.spaces.findIndex((candidate) => candidate.spaceId === spaceId);
          if (index < 0) throw new Error("NOT_FOUND: Space not found");
          const [space] = draft.spaces.splice(index, 1);
          return space;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `删除本地 Space「${removed.name}」`, "SPACE");
        sendJson(res, 200, { ok: true, spaceId });
        return;
      }

      if (method === "GET" && pathname === "/api/activity") {
        sendJson(res, 200, { items: ctx.store.listActivities(50) });
        return;
      }

      sendJson(res, 404, { error: "Not Found", path: pathname });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = msg.startsWith("PAYLOAD_TOO_LARGE")
        ? 413
        : msg.startsWith("SERVICE_UNAVAILABLE")
        ? 503
        : msg.startsWith("CONFLICT")
        ? 409
        : msg.startsWith("UNAUTHORIZED")
        ? 401
        : msg.startsWith("PERMISSION_DENIED")
        ? 403
        : msg.startsWith("NOT_FOUND")
        ? 404
        : 400;
      sendJson(res, status, { error: status === 413 ? "请求内容超出限制。" : msg });
    }
  });
}

if (process.env.NODE_ENV !== "test") {
  const server = createHatchServer();
  const bindHost = process.env.HOST ?? "127.0.0.1";
  server.listen(DEFAULT_PORT, bindHost, () => {
    console.log(`[Meta Muse TS Runtime] Listening on http://${bindHost}:${DEFAULT_PORT}`);
  });
}
