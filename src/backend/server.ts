import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AuthAndTenantManager, DEMO_ACCOUNTS } from "./auth.js";
import type { GrantScope, SpaceRecord } from "./types.js";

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

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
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
            browserState: ctx.browser.getState(),
          },
          { "Set-Cookie": `muse_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax` }
        );
        return;
      }

      if (method === "POST" && pathname === "/api/auth/logout") {
        auth.logout(extractToken(req));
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
          browserState: ctx.browser.getState(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/workspace/files") {
        sendJson(res, 200, { agentName: ctx.workspace.getAgentName(), files: ctx.workspace.listFiles() });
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
          processId?: string;
          taintReason?: string;
          title: string;
          connector: string;
          actionType: string;
          target: string;
          payloadText?: string;
          isPayment?: boolean;
          amountUsd?: number;
        }>(req);
        const procId = body.processId ?? "proc_main";
        if (body.taintReason) {
          ctx.sentinel.markProcessTainted(procId, body.taintReason);
        }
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

      if (method === "POST" && pathname === "/api/browser/navigate") {
        const body = await readJsonBody<{ url: string }>(req);
        const state = await ctx.browser.navigate(body.url);
        ctx.store.logActivity("browser", "Browser Sub-Agent", `导航至 ${body.url}（状态：${state.status}）`, state.status.toUpperCase());
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/takeover") {
        const state = ctx.browser.beginUserTakeover();
        ctx.store.logActivity("browser", "Live Browser Takeover", "用户接管实时浏览器，子智能体已挂起", "TAKEOVER");
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/browser/resume") {
        const state = ctx.browser.completeTakeoverAndResume();
        ctx.store.logActivity("browser", "Live Browser Takeover", "用户完成人机验证并交还浏览器控制权", "VERIFIED");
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
      const status = msg.startsWith("UNAUTHORIZED")
        ? 401
        : msg.startsWith("PERMISSION_DENIED")
        ? 403
        : msg.startsWith("NOT_FOUND")
        ? 404
        : 400;
      sendJson(res, status, { error: msg });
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
