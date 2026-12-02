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
    const requestedRoot = path.resolve(workspaceDir ?? path.join(process.cwd(), "workspace"));
    fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 });
    const rootStat = fs.lstatSync(requestedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error("PERMISSION_DENIED: Workspace root must be a private real directory.");
    }
    this.workspaceDir = fs.realpathSync(requestedRoot);
    fs.chmodSync(this.workspaceDir, 0o700);
    this.bootstrapFiles();
  }

  private isInsideWorkspace(candidate: string): boolean {
    const relative = path.relative(this.workspaceDir, candidate);
    return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }

  private bootstrapFiles(): void {
    const defaults = buildDefaultWorkspaceFiles(this.defaultAgentName);
    for (const [rel, content] of Object.entries(defaults)) {
      const full = this.safePath(rel);
      if (!fs.existsSync(full)) {
        this.writePrivateFile(full, content);
      }
    }
  }

  private safePath(relPath: string): string {
    if (typeof relPath !== "string" || !relPath || relPath.includes("\0") || relPath.length > 240) {
      throw new Error("PERMISSION_DENIED: Invalid workspace path.");
    }
    const slashPath = relPath.replace(/\\/g, "/");
    const segments = slashPath.split("/");
    if (slashPath.startsWith("/") || slashPath.startsWith("~")
      || segments.some((segment) => !segment || segment === "." || segment === "..")) {
      throw new Error("PERMISSION_DENIED: Path traversal outside Hatch workspace is strictly forbidden.");
    }
    if (!segments[segments.length - 1].endsWith(".md")) {
      throw new Error("PERMISSION_DENIED: Only Markdown workspace files are available.");
    }

    const target = path.resolve(this.workspaceDir, ...segments);
    if (!this.isInsideWorkspace(target)) throw new Error("PERMISSION_DENIED: Access outside ~/workspace is blocked.");
    let cursor = this.workspaceDir;
    segments.forEach((segment, index) => {
      cursor = path.join(cursor, segment);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(cursor);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error("PERMISSION_DENIED: Workspace symlinks are not allowed.");
      if (index < segments.length - 1 && !stat.isDirectory()) {
        throw new Error("PERMISSION_DENIED: Workspace path parent must be a directory.");
      }
      if (index === segments.length - 1 && !stat.isFile()) {
        throw new Error("PERMISSION_DENIED: Workspace path must refer to a regular file.");
      }
      if (index < segments.length - 1) fs.chmodSync(cursor, 0o700);
      else fs.chmodSync(cursor, 0o600);
      if (!this.isInsideWorkspace(fs.realpathSync(cursor))) {
        throw new Error("PERMISSION_DENIED: Resolved workspace path escaped its tenant root.");
      }
    });
    return target;
  }

  private ensureParentDirectories(fullPath: string): void {
    const relativeParent = path.relative(this.workspaceDir, path.dirname(fullPath));
    let cursor = this.workspaceDir;
    for (const segment of relativeParent ? relativeParent.split(path.sep) : []) {
      cursor = path.join(cursor, segment);
      try {
        fs.lstatSync(cursor);
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
        fs.mkdirSync(cursor, { mode: 0o700 });
      }
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !this.isInsideWorkspace(fs.realpathSync(cursor))) {
        throw new Error("PERMISSION_DENIED: Workspace directory path is unsafe.");
      }
      fs.chmodSync(cursor, 0o700);
    }
  }

  private writePrivateFile(fullPath: string, content: string): void {
    this.ensureParentDirectories(fullPath);
    const temporaryPath = `${fullPath}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(temporaryPath, content, { encoding: "utf-8", mode: 0o600, flag: "wx" });
      fs.renameSync(temporaryPath, fullPath);
      fs.chmodSync(fullPath, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temporaryPath); } catch {}
      throw error;
    }
  }

  public listFiles(): Record<string, string> {
    const result: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          fs.chmodSync(full, 0o700);
          walk(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
          const rel = path.relative(this.workspaceDir, full).replace(/\\/g, "/");
          fs.chmodSync(full, 0o600);
          result[rel] = fs.readFileSync(this.safePath(rel), "utf-8");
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
    if (typeof content !== "string" || Buffer.byteLength(content, "utf-8") > 256 * 1024) {
      throw new Error("INVALID_INPUT: Workspace file content exceeds the 256 KB limit.");
    }
    this.writePrivateFile(full, content);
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
