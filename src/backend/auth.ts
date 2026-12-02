import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AccessibilityBrowserSubAgent } from "./browserSubAgent.js";
import { HatchWorkspaceEngine } from "./hatchRuntime.js";
import { SentinelPolicyEngine } from "./sentinelGateway.js";
import { HatchStateStore } from "./store.js";
import type { PersistedState, PublishedArtifact } from "./types.js";

export interface DemoAccount {
  userId: string;
  email: string;
  password: string;
  displayName: string;
  plan: string;
  weeklyTokensUsed: number;
  weeklyTokensCap: number;
  defaultAgentName: string;
}

export interface PublicUserProfile {
  userId: string;
  email: string;
  displayName: string;
  plan: string;
  weeklyTokensUsed: number;
  weeklyTokensCap: number;
}

export const DEMO_ACCOUNTS: DemoAccount[] = [
  {
    userId: "alex",
    email: "alex@muse.demo",
    password: "MuseDemo2026!",
    displayName: "Alex Lin",
    plan: "Free · 100M/周",
    weeklyTokensUsed: 68.4,
    weeklyTokensCap: 100,
    defaultAgentName: "Muse",
  },
  {
    userId: "sarah",
    email: "sarah@muse.demo",
    password: "MusePower2026!",
    displayName: "Sarah Chen",
    plan: "Power · 500M/周",
    weeklyTokensUsed: 142.8,
    weeklyTokensCap: 500,
    defaultAgentName: "Nova",
  },
];

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 128;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_TRACKERS = 4096;
const SCRYPT_N = 32_768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

interface ServiceLoginConfig {
  username: string;
  normalizedUsername: string;
  passwordHash: string;
}

interface LoginSession {
  accountId: string;
  user: PublicUserProfile;
  expiresAt: number;
}

interface LoginFailures {
  windowStartedAt: number;
  count: number;
  blockedUntil: number;
}

function parsePasswordHash(encoded: string): { salt: Buffer; expected: Buffer } | null {
  const parts = encoded.split(".");
  if (parts.length !== 3 || parts[0] !== "scrypt-v1"
    || !/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) return null;
  try {
    const salt = Buffer.from(parts[1], "base64url");
    const expected = Buffer.from(parts[2], "base64url");
    if (salt.length !== 16 || expected.length !== SCRYPT_KEY_BYTES
      || salt.toString("base64url") !== parts[1] || expected.toString("base64url") !== parts[2]) return null;
    return { salt, expected };
  } catch {
    return null;
  }
}

function verifyPassword(password: string, encoded: string): boolean {
  const parsed = parsePasswordHash(encoded);
  if (!parsed || Buffer.byteLength(password, "utf8") < 1 || Buffer.byteLength(password, "utf8") > 1024) return false;
  const actual = crypto.scryptSync(password, parsed.salt, SCRYPT_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return crypto.timingSafeEqual(actual, parsed.expected);
}

function readServiceLoginConfig(): ServiceLoginConfig | null {
  const username = (process.env.MUSE_AUTH_USERNAME ?? "").trim();
  const passwordHash = (process.env.MUSE_AUTH_PASSWORD_HASH ?? "").trim();
  if (!username && !passwordHash) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("MUSE_AUTH_USERNAME and MUSE_AUTH_PASSWORD_HASH are required in production.");
    }
    return null;
  }
  if (!username || username.length > 80 || !parsePasswordHash(passwordHash)) {
    throw new Error("Muse login configuration is incomplete or invalid.");
  }
  return { username, normalizedUsername: username.toLowerCase(), passwordHash };
}

export interface UserSandboxContext {
  user: PublicUserProfile;
  store: HatchStateStore;
  workspace: HatchWorkspaceEngine;
  sentinel: SentinelPolicyEngine;
  browser: AccessibilityBrowserSubAgent;
}

/**
 * Multi-tenant auth & per-user isolated Hatch Sandbox Manager.
 * Alex and Sarah never share workspace files, Sentinel approvals, Spaces, or Activity logs.
 */
export class AuthAndTenantManager {
  private readonly rootWorkspaceDir: string;
  private readonly serviceLogin = readServiceLoginConfig();
  private readonly sessions = new Map<string, LoginSession>();
  private readonly failedLogins = new Map<string, LoginFailures>();
  private readonly sandboxes = new Map<string, UserSandboxContext>();

  constructor(rootWorkspaceDir?: string) {
    const requestedRoot = path.resolve(rootWorkspaceDir ?? path.join(process.cwd(), "workspace", "users"));
    fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 });
    const rootStat = fs.lstatSync(requestedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error("PERMISSION_DENIED: Tenant root must be a private real directory.");
    }
    fs.chmodSync(requestedRoot, 0o700);
    this.rootWorkspaceDir = fs.realpathSync(requestedRoot);
  }

  public toPublicUser(acc: DemoAccount): PublicUserProfile {
    return {
      userId: acc.userId,
      email: acc.email,
      displayName: acc.displayName,
      plan: acc.plan,
      weeklyTokensUsed: acc.weeklyTokensUsed,
      weeklyTokensCap: acc.weeklyTokensCap,
    };
  }

  public login(username: string, password: string, sourceAddress = "unknown"): { token: string; user: PublicUserProfile } {
    const source = sourceAddress.slice(0, 128) || "unknown";
    const now = Date.now();
    this.pruneExpiredSessions(now);
    this.assertLoginAllowed(source, now);

    let acc: DemoAccount | undefined;
    let user: PublicUserProfile | undefined;
    if (this.serviceLogin) {
      const normalized = username.trim().toLowerCase();
      const usernameMatches = normalized === this.serviceLogin.normalizedUsername;
      const passwordMatches = verifyPassword(password, this.serviceLogin.passwordHash);
      if (usernameMatches && passwordMatches) {
        acc = DEMO_ACCOUNTS.find((candidate) => candidate.userId === "alex") ?? DEMO_ACCOUNTS[0];
        user = {
          userId: "muse",
          email: this.serviceLogin.username,
          displayName: "Muse",
          plan: "个人工作区",
          weeklyTokensUsed: acc.weeklyTokensUsed,
          weeklyTokensCap: acc.weeklyTokensCap,
        };
      }
    } else {
      const normalized = username.trim().toLowerCase();
      acc = DEMO_ACCOUNTS.find((candidate) => candidate.email.toLowerCase() === normalized && candidate.password === password);
      if (acc) user = this.toPublicUser(acc);
    }

    if (!acc || !user) {
      this.recordLoginFailure(source, now);
      throw new Error("UNAUTHORIZED: 用户名或密码不正确。");
    }
    this.failedLogins.delete(source);
    if (this.sessions.size >= MAX_SESSIONS) {
      throw new Error("SERVICE_UNAVAILABLE: 当前登录会话数量已满，请稍后再试。");
    }
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { accountId: acc.userId, user, expiresAt: now + SESSION_TTL_MS });
    const ctx = this.getOrCreateSandbox(acc);
    ctx.store.logActivity("workspace", "Auth Gateway", `账号 ${user.email} 登录并挂载独立云沙箱`, "LOGIN");
    return { token, user };
  }

  public async logout(token: string | null): Promise<void> {
    if (token) {
      const session = this.sessions.get(token);
      this.sessions.delete(token);
      if (session && ![...this.sessions.values()].some((candidate) => candidate.accountId === session.accountId)) {
        await this.sandboxes.get(session.accountId)?.browser.close().catch(() => undefined);
      }
    }
  }

  public authenticate(token: string | null): UserSandboxContext | null {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      if (![...this.sessions.values()].some((candidate) => candidate.accountId === session.accountId)) {
        void this.sandboxes.get(session.accountId)?.browser.close().catch(() => undefined);
      }
      return null;
    }
    const acc = DEMO_ACCOUNTS.find((a) => a.userId === session.accountId);
    if (!acc) return null;
    return { ...this.getOrCreateSandbox(acc), user: session.user };
  }

  private pruneExpiredSessions(now: number): void {
    const expiredAccounts = new Set<string>();
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(token);
        expiredAccounts.add(session.accountId);
      }
    }
    for (const accountId of expiredAccounts) {
      if (![...this.sessions.values()].some((session) => session.accountId === accountId)) {
        void this.sandboxes.get(accountId)?.browser.close().catch(() => undefined);
      }
    }
    for (const [source, attempts] of this.failedLogins) {
      if (attempts.blockedUntil <= now && now - attempts.windowStartedAt >= LOGIN_WINDOW_MS) {
        this.failedLogins.delete(source);
      }
    }
  }

  private assertLoginAllowed(source: string, now: number): void {
    const attempts = this.failedLogins.get(source);
    if (attempts && attempts.blockedUntil > now) {
      const retrySeconds = Math.max(1, Math.ceil((attempts.blockedUntil - now) / 1000));
      throw new Error(`RATE_LIMITED: 登录尝试过多，请在 ${retrySeconds} 秒后重试。`);
    }
  }

  private recordLoginFailure(source: string, now: number): void {
    let attempts = this.failedLogins.get(source);
    if (!attempts || now - attempts.windowStartedAt >= LOGIN_WINDOW_MS) {
      attempts = { windowStartedAt: now, count: 0, blockedUntil: 0 };
    }
    attempts.count += 1;
    if (attempts.count >= LOGIN_FAILURE_LIMIT) attempts.blockedUntil = now + LOGIN_WINDOW_MS;
    if (!this.failedLogins.has(source) && this.failedLogins.size >= MAX_LOGIN_TRACKERS) {
      const oldestSource = this.failedLogins.keys().next().value;
      if (oldestSource) this.failedLogins.delete(oldestSource);
    }
    this.failedLogins.set(source, attempts);
  }

  public findPublishedArtifact(shareUuid: string): PublishedArtifact | null {
    if (!/^[a-f0-9]{64}$/.test(shareUuid)) return null;
    const match = (value: unknown): PublishedArtifact | null => {
      if (!value || typeof value !== "object") return null;
      const record = value as Partial<PublishedArtifact>;
      if (record.shareUuid !== shareUuid
        || typeof record.artifactId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(record.artifactId)
        || typeof record.title !== "string" || record.title.length > 160
        || typeof record.content !== "string" || Array.from(record.content).length > 30_000
        || !Number.isFinite(record.createdAt)) return null;
      return {
        shareUuid,
        artifactId: record.artifactId,
        title: record.title,
        content: record.content,
        createdAt: record.createdAt as number,
      };
    };

    for (const account of DEMO_ACCOUNTS) {
      const existing = this.sandboxes.get(account.userId);
      if (existing) {
        const found = (Array.isArray(existing.store.read().publishedArtifacts)
          ? existing.store.read().publishedArtifacts : []).find((record) => record.shareUuid === shareUuid);
        const result = match(found);
        if (result) return result;
        continue;
      }

      const userRoot = path.join(this.rootWorkspaceDir, account.userId);
      try {
        const directoryStat = fs.lstatSync(userRoot);
        const realUserRoot = fs.realpathSync(userRoot);
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()
          || !realUserRoot.startsWith(this.rootWorkspaceDir + path.sep)) continue;
        const statePath = path.join(realUserRoot, "hatch_state.json");
        const stateStat = fs.lstatSync(statePath);
        if (!stateStat.isFile() || stateStat.isSymbolicLink()) continue;
        const loaded = JSON.parse(fs.readFileSync(statePath, "utf-8")) as Partial<PersistedState>;
        const shares = Array.isArray(loaded?.publishedArtifacts) ? loaded.publishedArtifacts : [];
        const result = match(shares.find((record) => record?.shareUuid === shareUuid));
        if (result) return result;
      } catch {
        // A missing or malformed tenant state is indistinguishable from an unknown share.
      }
    }
    return null;
  }

  private getOrCreateSandbox(acc: DemoAccount): UserSandboxContext {
    const existing = this.sandboxes.get(acc.userId);
    if (existing) return existing;

    const userRoot = path.join(this.rootWorkspaceDir, acc.userId);
    fs.mkdirSync(userRoot, { recursive: true, mode: 0o700 });
    const userRootStat = fs.lstatSync(userRoot);
    const realUserRoot = fs.realpathSync(userRoot);
    if (!userRootStat.isDirectory() || userRootStat.isSymbolicLink()
      || !realUserRoot.startsWith(this.rootWorkspaceDir + path.sep)) {
      throw new Error("PERMISSION_DENIED: Tenant data directory is not isolated.");
    }
    fs.chmodSync(realUserRoot, 0o700);
    const store = new HatchStateStore(path.join(realUserRoot, "hatch_state.json"));
    const workspace = new HatchWorkspaceEngine(store, path.join(realUserRoot, "home"), acc.defaultAgentName);
    const sentinel = new SentinelPolicyEngine(store);
    const browser = new AccessibilityBrowserSubAgent(acc.userId);

    // Seed initial per-user Spaces if empty
    if (store.read().spaces.length === 0) {
      store.mutate((draft) => {
        draft.spaces.push(
          {
            spaceId: "school-hub",
            name: acc.userId === "alex" ? "家庭学校日程板" : "产品发布倒计时",
            emoji: acc.userId === "alex" ? "🎒" : "🚀",
            description:
              acc.userId === "alex"
                ? "家庭学校待办清单（手动维护）"
                : "跨团队里程碑与发布检查清单（手动维护）",
            pinned: true,
            inMainTabs: false,
            scheduleRule: "工作日查看",
            items: [
              {
                id: "si1",
                text:
                  acc.userId === "alex"
                    ? "提交加州科学院秋游家长同意书（今日截止）"
                    : "完成 Muse Power 账单自动化回归测试",
                done: false,
                meta: "本机示例记录 · 手动维护",
              },
              {
                id: "si2",
                text:
                  acc.userId === "alex"
                    ? "准备周三科学课回收纸箱材料"
                    : "更新 Q4 研发看板同步给团队",
                done: true,
                meta: "本机清单状态",
              },
            ],
            updatedAt: Date.now(),
          },
          {
            spaceId: "gift-hub",
            name: "黑五礼物与比价中心",
            emoji: "🎁",
            description: "礼物和价格记录（手动维护）",
            pinned: true,
            inMainTabs: false,
            scheduleRule: "周末查看",
            items: [
              {
                id: "gi1",
                text: "Fellow Ode Gen 2 磨豆机 — 目标价记录",
                done: false,
                meta: "本机示例记录 · 价格需自行核验",
              },
            ],
            updatedAt: Date.now(),
          }
        );
      });
    }

    const ctx: UserSandboxContext = {
      user: this.toPublicUser(acc),
      store,
      workspace,
      sentinel,
      browser,
    };
    this.sandboxes.set(acc.userId, ctx);
    return ctx;
  }
}
