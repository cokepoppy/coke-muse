import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HatchStateStore } from "./store.js";
import type { PublishedArtifact } from "./types.js";

function buildDefaultWorkspaceFiles(defaultAgentName: string): Record<string, string> {
  return {
    "SOUL.md":
      "# SOUL.md\n\n_You're not a chatbot. You're becoming someone._\n\n" +
      "- **真诚帮忙，拒绝表演式客套**：跳过套话，直接把事办妥。\n" +
      "- **先查证再开口**：先读工作区文件与上下文，带着答案回来。\n" +
      "- **严守 Sentinel 边界**：涉及外发、隐私住址与资金支付必须经由带外通道确认。\n",
    "IDENTITY.md":
      `# IDENTITY.md\n\n- **Name:** ${defaultAgentName}\n- **Character:** 专属个人智能体 (Hatch TS Runtime)\n- **Vibe:** 敏锐、温润、务实\n`,
    "USER.md": "# USER.md\n\n- 语言：中文为主\n- 偏好：直接给结论、重视隐私与可控性\n",
    "MEMORY.md": "# MEMORY.md\n\n- 正在推进 Meta Muse 纯 TypeScript 像素级复刻项目。\n- 下周计划前往东京，偏好直飞靠窗座位。\n",
    "memory/shopping/PROFILE.md": "# Shopping Profile\n\n- 鞋码：EU 42.5 / US 9.5\n- 支付：默认使用 Link by Stripe 单次限额虚拟卡\n",
    "memory/people/annie.md": "---\ndisplay_name: Annie\nrelationship: 伴侣\n---\n\n# Annie\n- 纪念日：6 月 4 日\n",
  };
}

/**
 * Sandboxed Markdown Workspace Engine (OpenClaw-inspired plain-text files).
 * Enforces strict path jailing (blocking rootfs tar/read exfiltration),
 * Enhanced Forget semantics with compaction blacklist, and opaque UUID sharing.
 */
export class HatchWorkspaceEngine {
  private readonly workspaceDir: string;
  private readonly store: HatchStateStore;
  private readonly defaultAgentName: string;

  constructor(store: HatchStateStore, workspaceDir?: string, defaultAgentName = "Muse") {
    this.store = store;
    this.defaultAgentName = defaultAgentName;
    this.workspaceDir = path.resolve(workspaceDir ?? path.join(process.cwd(), "workspace"));
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    this.bootstrapFiles();
  }

  private bootstrapFiles(): void {
    const defaults = buildDefaultWorkspaceFiles(this.defaultAgentName);
    for (const [rel, content] of Object.entries(defaults)) {
      const full = this.safePath(rel);
      if (!fs.existsSync(full)) {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf-8");
      }
    }
  }

  private safePath(relPath: string): string {
    const cleaned = relPath.replace(/^\/+/, "");
    const normalized = path.normalize(cleaned);
    if (normalized.split(path.sep).includes("..")) {
      throw new Error("PERMISSION_DENIED: Path traversal outside Hatch workspace is strictly forbidden.");
    }
    const target = path.resolve(this.workspaceDir, normalized);
    if (target !== this.workspaceDir && !target.startsWith(this.workspaceDir + path.sep)) {
      throw new Error("PERMISSION_DENIED: Access outside ~/workspace is blocked.");
    }
    return target;
  }

  public listFiles(): Record<string, string> {
    const result: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const rel = path.relative(this.workspaceDir, full).replace(/\\/g, "/");
          result[rel] = fs.readFileSync(full, "utf-8");
        }
      }
    };
    walk(this.workspaceDir);
    return result;
  }

  public readFile(relPath: string): string {
    const full = this.safePath(relPath);
    if (!fs.existsSync(full)) {
      throw new Error(`NOT_FOUND: ${relPath}`);
    }
    return fs.readFileSync(full, "utf-8");
  }

  public writeFile(relPath: string, content: string): { path: string; agentName: string } {
    const full = this.safePath(relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf-8");
    this.store.logActivity("workspace", "Workspace Engine", `热更新明文工作区文件 ~/${relPath}`, "SAVED");
    return { path: relPath, agentName: this.getAgentName() };
  }

  public getAgentName(): string {
    try {
      const text = this.readFile("IDENTITY.md");
      const m = /\*\*Name:\*\*\s*(.+)/i.exec(text);
      if (m && m[1].trim()) return m[1].trim();
    } catch {
      // fallback
    }
    return this.defaultAgentName;
  }

  public forgetTopic(topic: string): { forgotten: string; compactionBlocked: boolean } {
    const clean = topic.trim();
    if (!clean) throw new Error("INVALID_INPUT: Topic cannot be empty.");

    const mem = this.readFile("MEMORY.md");
    const nextLines = mem.split("\n").filter((ln) => !ln.toLowerCase().includes(clean.toLowerCase()));
    this.writeFile("MEMORY.md", nextLines.join("\n"));

    this.store.mutate((draft) => {
      for (const claim of draft.memoryClaims) {
        if (claim.claimText.toLowerCase().includes(clean.toLowerCase())) {
          claim.status = "retracted";
        }
      }
      const lower = clean.toLowerCase();
      if (!draft.forgetBlacklist.includes(lower)) {
        draft.forgetBlacklist.push(lower);
      }
    });

    this.store.logActivity("workspace", "Forget Engine", `已擦除记忆并加入压缩黑名单：${clean}`, "ERASED");
    return { forgotten: clean, compactionBlocked: true };
  }

  public compactContextSafely(messages: string[]): string[] {
    const banned = this.store.read().forgetBlacklist;
    return messages.filter((m) => !banned.some((b) => m.toLowerCase().includes(b)));
  }

  public publishArtifactUuid(artifactId: string, title: string, content: string): { shareUuid: string; url: string } {
    const shareUuid = crypto.randomBytes(8).toString("hex");
    const record: PublishedArtifact = {
      shareUuid,
      artifactId,
      title,
      content,
      createdAt: Date.now(),
    };
    this.store.mutate((draft) => {
      draft.publishedArtifacts.unshift(record);
    });
    const url = `/s/${shareUuid}`;
    this.store.logActivity("workspace", "Artifact Publisher", `生成随机 UUID 公开分享页 ${url}（零标题泄露）`, "PUBLISHED");
    return { shareUuid, url };
  }
}
