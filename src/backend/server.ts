import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AuthAndTenantManager, DEMO_ACCOUNTS } from "./auth.js";
import type { BrowserAction, GrantScope, SpaceRecord } from "./types.js";

const DEFAULT_PORT = Number(process.env.PORT ?? 8080);

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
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
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === "muse_session" && v) {
        return decodeURIComponent(v);
      }
    }
  }
  return null;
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
      if (method === "GET" && pathname === "/") {
        if (fs.existsSync(frontendPath)) {
          const html = fs.readFileSync(frontendPath, "utf-8");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(html);
          return;
        }
        sendJson(res, 200, { service: "Meta Muse TS Hatch Runtime", status: "ok" });
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          status: "ok",
          runtime: "TypeScript / Node.js",
          demoAccounts: DEMO_ACCOUNTS.map((a) => ({ email: a.email, displayName: a.displayName, plan: a.plan })),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/auth/login") {
        const body = await readJsonBody<{ email?: string; password?: string }>(req);
        const { token, user } = auth.login(body.email ?? "", body.password ?? "");
        const ctx = auth.authenticate(token)!;
        sendJson(
          res,
          200,
          {
            token,
            user,
            agentName: ctx.workspace.getAgentName(),
            workspaceFiles: ctx.workspace.listFiles(),
            spaces: ctx.store.read().spaces,
            pendingApprovals: ctx.sentinel.listPending(),
            activities: ctx.store.listActivities(50),
            chats: ctx.store.listChatConversations(),
            browserState: ctx.browser.getState(),
          },
          { "Set-Cookie": `muse_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax` }
        );
        return;
      }

      if (method === "POST" && pathname === "/api/auth/logout") {
        await auth.logout(extractToken(req));
        sendJson(
          res,
          200,
          { ok: true },
          { "Set-Cookie": "muse_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax" }
        );
        return;
      }

      // Authenticated per-user sandbox routes below
      const ctx = auth.authenticate(extractToken(req));
      if (!ctx) {
        sendJson(res, 401, { error: "UNAUTHORIZED: 请先登录测试账号。" });
        return;
      }

      if (method === "GET" && pathname === "/api/auth/me") {
        sendJson(res, 200, {
          user: ctx.user,
          agentName: ctx.workspace.getAgentName(),
          workspaceFiles: ctx.workspace.listFiles(),
          spaces: ctx.store.read().spaces,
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
            body: JSON.stringify({ userId: ctx.user.userId, conversationId, message }),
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

      if (method === "POST" && pathname === "/api/workspace/publish") {
        const body = await readJsonBody<{ artifactId: string; title: string; content: string }>(req);
        sendJson(res, 200, ctx.workspace.publishArtifactUuid(body.artifactId, body.title, body.content));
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
        sendJson(res, 200, ctx.sentinel.decideOutOfBand(approvalId, body.grantScope));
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
        const body = await readJsonBody<{ name: string; emoji?: string; description?: string; scheduleRule?: string }>(req);
        const created = ctx.store.mutate((draft) => {
          const sp: SpaceRecord = {
            spaceId: `space-${crypto.randomBytes(4).toString("hex")}`,
            name: body.name || "自定义 Space",
            emoji: body.emoji || "🏋️",
            description: body.description || "自然语言生成的个人动态 Space",
            pinned: true,
            inMainTabs: false,
            scheduleRule: body.scheduleRule || "工作日 18:00-21:00",
            items: [
              { id: "fi1", text: "周一：上肢推拉 45 分钟 + 核心训练", done: true, meta: "已自动打卡" },
              { id: "fi2", text: "周三：下肢深蹲与硬拉（目标 4 组）", done: false, meta: "已写入 Calendar 19:00" },
            ],
            updatedAt: Date.now(),
          };
          draft.spaces.unshift(sp);
          return sp;
        });
        ctx.store.logActivity("workspace", "Spaces Engine", `创建动态迷你应用「${created.name}」`, "SPACE");
        sendJson(res, 200, created);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/spaces/") && pathname.endsWith("/toggle-item")) {
        const spaceId = pathname.slice("/api/spaces/".length, -"/toggle-item".length);
        const body = await readJsonBody<{ itemId: string }>(req);
        const updated = ctx.store.mutate((draft) => {
          const sp = draft.spaces.find((s) => s.spaceId === spaceId);
          if (!sp) throw new Error("NOT_FOUND: Space not found");
          const item = sp.items.find((i) => i.id === body.itemId);
          if (item) item.done = !item.done;
          sp.updatedAt = Date.now();
          return sp;
        });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/spaces/") && pathname.endsWith("/sync")) {
        const spaceId = pathname.slice("/api/spaces/".length, -"/sync".length);
        const updated = ctx.store.mutate((draft) => {
          const sp = draft.spaces.find((s) => s.spaceId === spaceId);
          if (!sp) throw new Error("NOT_FOUND: Space not found");
          sp.updatedAt = Date.now();
          return sp;
        });
        ctx.store.logActivity("loop", "Spaces Sync", `后台静默同步 Space「${updated.name}」`, "SYNC");
        sendJson(res, 200, updated);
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
