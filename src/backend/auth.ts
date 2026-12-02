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
  private readonly sessions = new Map<string, string>(); // token -> userId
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

  public login(email: string, password: string): { token: string; user: PublicUserProfile } {
    const normalized = email.trim().toLowerCase();
    const acc = DEMO_ACCOUNTS.find((a) => a.email.toLowerCase() === normalized && a.password === password);
    if (!acc) {
      throw new Error("UNAUTHORIZED: 邮箱或密码错误，请使用内置测试账号登录。");
    }
    const token = crypto.randomBytes(24).toString("hex");
    this.sessions.set(token, acc.userId);
    const ctx = this.getOrCreateSandbox(acc);
    ctx.store.logActivity("workspace", "Auth Gateway", `账号 ${acc.email} 登录并挂载独立云沙箱`, "LOGIN");
    return { token, user: this.toPublicUser(acc) };
  }

  public async logout(token: string | null): Promise<void> {
    if (token) {
      const userId = this.sessions.get(token);
      this.sessions.delete(token);
      if (userId && ![...this.sessions.values()].includes(userId)) {
        await this.sandboxes.get(userId)?.browser.close().catch(() => undefined);
      }
    }
  }

  public authenticate(token: string | null): UserSandboxContext | null {
    if (!token) return null;
    const userId = this.sessions.get(token);
    if (!userId) return null;
    const acc = DEMO_ACCOUNTS.find((a) => a.userId === userId);
    if (!acc) return null;
    return this.getOrCreateSandbox(acc);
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
