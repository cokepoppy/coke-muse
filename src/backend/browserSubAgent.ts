import crypto from "node:crypto";
import type { BrowserAction, BrowserSessionState, BrowserStatus } from "./types.js";

const DEFAULT_BROWSER_URL = "http://muse-browser-worker:8092";
const MAX_BROWSER_RESPONSE_BYTES = 2 * 1024 * 1024;

function initialState(sessionId: string): BrowserSessionState {
  return {
    sessionId,
    url: "about:blank",
    title: "",
    status: "idle",
    needsAttention: false,
    userTakeover: false,
    playwrightInstalled: false,
    screenshotDataUrl: "",
    a11ySnapshot: null,
    updatedAt: Date.now(),
  };
}

/**
 * Authenticated bridge from the trusted Muse API to an isolated Browser User
 * container. Browser state remains in worker memory and is never persisted.
 */
export class AccessibilityBrowserSubAgent {
  private readonly sessionId: string;
  private state: BrowserSessionState;

  constructor(userId: string) {
    const hash = crypto.createHash("sha256").update(`coke-muse-browser:${userId}`).digest("hex").slice(0, 32);
    this.sessionId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
    this.state = initialState(this.sessionId);
  }

  private endpoint(path: string): URL {
    const rawUrl = process.env.MUSE_BROWSER_URL ?? DEFAULT_BROWSER_URL;
    let base: URL;
    try { base = new URL(rawUrl); } catch { throw new Error("BROWSER_UNAVAILABLE: Browser 地址配置无效。"); }
    if (base.protocol !== "http:" || base.hostname !== "muse-browser-worker" || base.port !== "8092"
      || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
      throw new Error("BROWSER_UNAVAILABLE: Browser 地址配置无效。");
    }
    return new URL(path, base);
  }

  private async request(path: string, method: string, body?: unknown): Promise<unknown> {
    const token = process.env.MUSE_BROWSER_TOKEN;
    if (!token) throw new Error("BROWSER_UNAVAILABLE: Browser 服务未配置。");
    let response: Response;
    try {
      response = await fetch(this.endpoint(path), {
        method,
        redirect: "error",
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new Error("BROWSER_UNAVAILABLE: 隔离浏览器暂时不可用。");
    }
    const declaredBytes = Number(response.headers.get("content-length") ?? 0);
    if (declaredBytes > MAX_BROWSER_RESPONSE_BYTES) {
      throw new Error("BROWSER_RESPONSE_TOO_LARGE: 浏览器页面数据超过限制。");
    }
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BROWSER_RESPONSE_BYTES) {
      throw new Error("BROWSER_RESPONSE_TOO_LARGE: 浏览器页面数据超过限制。");
    }
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(text) as Record<string, unknown>; } catch {
      throw new Error("BROWSER_UNAVAILABLE: 隔离浏览器返回了无效响应。");
    }
    if (!response.ok) {
      const code = typeof payload.error === "string" ? payload.error : "BROWSER_UNAVAILABLE";
      if (code === "INVALID_URL") throw new Error("INVALID_URL: 请输入有效的 HTTPS 地址。");
      if (code === "URL_POLICY_DENIED") throw new Error("URL_POLICY_DENIED: 此站点或端口不在浏览器访问策略范围内。");
      if (code === "SESSION_CAPACITY") throw new Error("SESSION_CAPACITY: 当前浏览器会话已满，请稍后再试。");
      if (code === "TAKEOVER_REQUIRED") throw new Error("TAKEOVER_REQUIRED: 请先接管浏览器再操作页面。");
      if (code === "USER_TAKEOVER_ACTIVE") throw new Error("USER_TAKEOVER_ACTIVE: 用户正在接管浏览器，请先结束接管再让 Muse 查看页面。");
      if (code === "BROWSER_BUSY") throw new Error("BROWSER_BUSY: 浏览器正在执行另一项操作，请稍后再试。");
      if (code === "SESSION_NOT_FOUND") throw new Error("SESSION_NOT_FOUND: 浏览器会话已过期，请重新打开网页。");
      throw new Error("BROWSER_UNAVAILABLE: 隔离浏览器无法完成此操作。");
    }
    return payload;
  }

  private acceptState(payload: unknown): BrowserSessionState {
    if (!payload || typeof payload !== "object") throw new Error("BROWSER_UNAVAILABLE: 浏览器状态格式无效。");
    const value = payload as Partial<BrowserSessionState>;
    const allowedStatuses: BrowserStatus[] = ["idle", "running", "ready", "needs_attention", "user_takeover", "error"];
    const status = allowedStatuses.find((candidate) => candidate === value.status);
    if (value.sessionId !== this.sessionId || typeof value.url !== "string"
      || !status
      || typeof value.needsAttention !== "boolean" || typeof value.userTakeover !== "boolean"
      || typeof value.playwrightInstalled !== "boolean" || typeof value.screenshotDataUrl !== "string"
      || value.screenshotDataUrl.length > 1_500_000) {
      throw new Error("BROWSER_UNAVAILABLE: 浏览器状态格式无效。");
    }
    const screenshotDataUrl = value.screenshotDataUrl && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value.screenshotDataUrl)
      ? value.screenshotDataUrl
      : "";
    this.state = {
      sessionId: this.sessionId,
      url: value.url.slice(0, 2048),
      title: typeof value.title === "string" ? value.title.slice(0, 300) : "",
      status,
      needsAttention: value.needsAttention,
      userTakeover: value.userTakeover,
      playwrightInstalled: value.playwrightInstalled,
      screenshotDataUrl,
      a11ySnapshot: value.a11ySnapshot && typeof value.a11ySnapshot === "object"
        ? value.a11ySnapshot as Record<string, unknown>
        : null,
      updatedAt: Number.isFinite(value.updatedAt) ? Number(value.updatedAt) : Date.now(),
      ...(typeof value.error === "string" ? { error: value.error.slice(0, 160) } : {}),
    };
    return this.getState();
  }

  public async navigate(rawUrl: string): Promise<BrowserSessionState> {
    this.validateUrl(rawUrl);
    const payload = await this.request("/session/navigate", "POST", { sessionId: this.sessionId, url: rawUrl });
    return this.acceptState(payload);
  }

  public async refresh(): Promise<BrowserSessionState> {
    try {
      const payload = await this.request(`/session/${encodeURIComponent(this.sessionId)}`, "GET");
      return this.acceptState(payload);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("SESSION_NOT_FOUND:")) {
        this.state = initialState(this.sessionId);
        return this.getState();
      }
      throw error;
    }
  }

  public async beginUserTakeover(): Promise<BrowserSessionState> {
    const payload = await this.request(`/session/${encodeURIComponent(this.sessionId)}/takeover`, "POST", { enabled: true });
    return this.acceptState(payload);
  }

  public async endUserTakeover(): Promise<BrowserSessionState> {
    const payload = await this.request(`/session/${encodeURIComponent(this.sessionId)}/takeover`, "POST", { enabled: false });
    return this.acceptState(payload);
  }

  public async performUserAction(action: BrowserAction): Promise<BrowserSessionState> {
    const payload = await this.request(`/session/${encodeURIComponent(this.sessionId)}/action`, "POST", { action });
    return this.acceptState(payload);
  }

  public async close(): Promise<void> {
    try {
      await this.request(`/session/${encodeURIComponent(this.sessionId)}/close`, "POST", {});
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("SESSION_NOT_FOUND:")) throw error;
    } finally {
      this.state = initialState(this.sessionId);
    }
  }

  public validateUrl(rawUrl: string): void {
    if (typeof rawUrl !== "string" || rawUrl.length > 2048) throw new Error("INVALID_URL: URL 长度超出限制。");
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { throw new Error("INVALID_URL: URL 格式不正确。"); }
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const blockedDomains = ["facebook.com", "instagram.com", "threads.net", "threads.com"];
    const blockedFirstParty = blockedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
    if (parsed.protocol !== "https:" || parsed.username || parsed.password
      || (parsed.port && parsed.port !== "443") || blockedFirstParty) {
      throw new Error("URL_POLICY_DENIED: 只允许 HTTPS 公网网页；Meta 一方站点请使用对应原生连接器。");
    }
    if (!hostname.includes(".") || hostname === "localhost" || hostname.endsWith(".localhost")
      || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
      throw new Error("URL_POLICY_DENIED: 私有或本地网络地址不允许访问。");
    }
  }

  public getState(): BrowserSessionState {
    return { ...this.state, a11ySnapshot: this.state.a11ySnapshot ? { ...this.state.a11ySnapshot } : null };
  }
}
