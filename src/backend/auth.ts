import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AccessibilityBrowserSubAgent } from "./browserSubAgent.js";
import { HatchWorkspaceEngine } from "./hatchRuntime.js";
import { SentinelPolicyEngine } from "./sentinelGateway.js";
import { HatchStateStore } from "./store.js";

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
 * Mirrors Meta Muse's per-user dedicated VM isolation: Alex and Sarah never share
 * workspace files, Sentinel approvals, Spaces, or Activity logs.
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
                ? "自动从学校邮件提取通知、截止日并同步至日历"
                : "汇总跨团队里程碑、评审记录与上线检查清单",
            pinned: true,
            inMainTabs: false,
            scheduleRule: "工作日 07:00-19:00",
            items: [
              {
                id: "si1",
                text:
                  acc.userId === "alex"
                    ? "提交加州科学院秋游家长同意书（今日截止）"
                    : "完成 Muse Power 账单自动化回归测试",
                done: false,
                meta: "来自 Gmail 自动同步",
              },
              {
                id: "si2",
                text:
                  acc.userId === "alex"
                    ? "准备周三科学课回收纸箱材料"
                    : "更新 Q4 研发看板同步给团队",
                done: true,
                meta: "已同步至 Calendar",
              },
            ],
            updatedAt: Date.now(),
          },
          {
            spaceId: "gift-hub",
            name: "黑五礼物与比价中心",
            emoji: "🎁",
            description: "汇总 Instagram 收藏、Marketplace 询价与实时降价追踪",
            pinned: true,
            inMainTabs: false,
            scheduleRule: "周末自动置顶",
            items: [
              {
                id: "gi1",
                text: "Fellow Ode Gen 2 磨豆机 — 当前 $276（史低降 $69）",
                done: false,
                meta: "Shopify UCP · 支持单次卡",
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
