import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ActivityCategory, ActivityItem, PersistedChatConversation, PersistedState } from "./types.js";

function createInitialState(): PersistedState {
  return {
    nextActivityId: 1,
    memoryClaims: [],
    forgetBlacklist: [],
    ideas: [
      {
        ideaId: "idea1",
        title: "自动整理你的旅行打包清单",
        summary: "结合日历行程与目的地天气，生成可勾选清单。",
        prompt: "帮我根据下周东京天气和日历，生成旅行打包清单。",
        armWeight: 0.91,
        dismissed: false,
      },
      {
        ideaId: "idea2",
        title: "帮你预约周末网球私教课",
        summary: "读取日历空档并起草邮件给教练，获批后自动写入日程。",
        prompt: "帮我查周六上午空档并起草邮件预约网球课。",
        armWeight: 0.84,
        dismissed: false,
      },
      {
        ideaId: "idea3",
        title: "监控已购商品降价并申请价保",
        summary: "跟踪电子小票与价保窗口，触发降价自动提醒。",
        prompt: "扫描最近30天购物小票检查价保条件。",
        armWeight: 0.88,
        dismissed: false,
      },
    ],
    spaces: [],
    approvals: [],
    activities: [],
    libraryArtifacts: [],
    publishedArtifacts: [],
    chatConversations: [],
  };
}

/**
 * Atomic JSON-backed durable state store mirroring Meta Muse's host-side Postgres tables.
 * Uses zero native C++ bindings so it runs identically on the supported Node.js 22+ runtime.
 */
export class HatchStateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(storePath?: string) {
    const requestedPath = path.resolve(storePath ?? path.join(process.cwd(), "workspace", "hatch_state.json"));
    const directory = path.dirname(requestedPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const directoryStat = fs.lstatSync(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
      throw new Error("PERMISSION_DENIED: State directory must be a private real directory.");
    }
    fs.chmodSync(directory, 0o700);
    this.filePath = path.join(fs.realpathSync(directory), path.basename(requestedPath));
    this.state = this.load();
  }

  private load(): PersistedState {
    try {
      const fileStat = fs.lstatSync(this.filePath);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
        throw new Error("PERMISSION_DENIED: State file must be a regular file.");
      }
      fs.chmodSync(this.filePath, 0o600);
      const loaded = JSON.parse(fs.readFileSync(this.filePath, "utf-8")) as Partial<PersistedState>;
      if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
        throw new Error("Persisted state has an invalid shape.");
      }
      const initial = createInitialState();
      const migrated = { ...initial, ...loaded } as PersistedState;
      const libraryArtifacts = Array.isArray(migrated.libraryArtifacts) ? migrated.libraryArtifacts : [];
      migrated.libraryArtifacts = libraryArtifacts
        .filter((artifact) => Boolean(
          artifact
          && typeof artifact === "object"
          && typeof artifact.artifactId === "string"
          && /^[a-zA-Z0-9_-]{1,100}$/.test(artifact.artifactId)
          && typeof artifact.type === "string"
          && ["DOC", "NOTE"].includes(artifact.type)
          && typeof artifact.title === "string"
          && artifact.title.length <= 160
          && typeof artifact.subtitle === "string"
          && artifact.subtitle.length <= 500
          && typeof artifact.content === "string"
          && Array.from(artifact.content).length <= 30_000
          && Number.isFinite(artifact.createdAt)
          && Number.isFinite(artifact.updatedAt)
        ))
        .slice(0, 100);
      const publishedArtifacts = Array.isArray(migrated.publishedArtifacts) ? migrated.publishedArtifacts : [];
      migrated.publishedArtifacts = publishedArtifacts
        .filter((share) => Boolean(
          share
          && typeof share === "object"
          && typeof share.shareUuid === "string"
          && /^[a-f0-9]{64}$/.test(share.shareUuid)
          && typeof share.artifactId === "string"
          && /^[a-zA-Z0-9_-]{1,100}$/.test(share.artifactId)
          && typeof share.title === "string"
          && share.title.length <= 160
          && typeof share.content === "string"
          && Array.from(share.content).length <= 30_000
          && Number.isFinite(share.createdAt)
        ))
        .slice(0, 500);
      const conversations = Array.isArray(migrated.chatConversations) ? migrated.chatConversations : [];
      migrated.chatConversations = conversations
        .filter((conversation) => Boolean(
          conversation
          && typeof conversation === "object"
          && /^[a-zA-Z0-9_-]{1,80}$/.test(conversation.conversationId)
          && typeof conversation.title === "string"
          && Array.isArray(conversation.messages)
          && Number.isFinite(conversation.updatedAt)
        ))
        .map((conversation) => ({
          conversationId: conversation.conversationId,
          title: conversation.title.slice(0, 72),
          updatedAt: conversation.updatedAt,
          messages: conversation.messages
            .filter((message) => Boolean(
              message
              && typeof message === "object"
              && typeof message.messageId === "string"
              && ["user", "assistant"].includes(message.role)
              && typeof message.content === "string"
              && message.content.length <= 12_000
              && Number.isFinite(message.createdAt)
            ))
            .slice(-100)
            .map((message) => ({
              messageId: message.messageId,
              role: message.role,
              content: message.content,
              createdAt: message.createdAt,
            })),
        }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 20);
      return migrated;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        const initial = createInitialState();
        this.persist(initial);
        return initial;
      }
      throw error;
    }
  }

  private persist(next: PersistedState): void {
    const tmp = `${this.filePath}.${crypto.randomBytes(8).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf-8", mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, this.filePath);
      fs.chmodSync(this.filePath, 0o600);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  public read(): PersistedState {
    return this.state;
  }

  public mutate<T>(updater: (draft: PersistedState) => T): T {
    const draft = JSON.parse(JSON.stringify(this.state)) as PersistedState;
    const result = updater(draft);
    this.persist(draft);
    this.state = draft;
    return result;
  }

  public mutateWithActivity<T>(
    updater: (draft: PersistedState) => T,
    category: ActivityCategory,
    actor: string,
    detail: string | ((result: T) => string),
    badge: string | ((result: T) => string)
  ): T {
    const draft = JSON.parse(JSON.stringify(this.state)) as PersistedState;
    const result = updater(draft);
    this.appendActivityToDraft(
      draft,
      category,
      actor,
      typeof detail === "function" ? detail(result) : detail,
      typeof badge === "function" ? badge(result) : badge
    );
    this.persist(draft);
    this.state = draft;
    return result;
  }

  public listChatConversations(): PersistedChatConversation[] {
    return this.state.chatConversations
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((conversation) => ({
        ...conversation,
        messages: conversation.messages.map((message) => ({ ...message })),
      }));
  }

  public saveChatTurn(conversationId: string, userText: string, assistantText: string): PersistedChatConversation {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(conversationId)) {
      throw new Error("INVALID_INPUT: Invalid conversation id.");
    }
    if (!userText.trim() || userText.length > 12_000 || assistantText.length > 12_000) {
      throw new Error("INVALID_INPUT: Chat turn exceeds the stored message limit.");
    }

    return this.mutate((draft) => {
      let conversation = draft.chatConversations.find((item) => item.conversationId === conversationId);
      const now = Date.now();
      if (!conversation) {
        conversation = { conversationId, title: userText.trim().slice(0, 72), messages: [], updatedAt: now };
        draft.chatConversations.push(conversation);
      }
      conversation.messages.push(
        { messageId: crypto.randomUUID(), role: "user", content: userText, createdAt: now },
        { messageId: crypto.randomUUID(), role: "assistant", content: assistantText, createdAt: now }
      );
      if (conversation.messages.length > 100) conversation.messages.splice(0, conversation.messages.length - 100);
      conversation.updatedAt = now;
      draft.chatConversations.sort((a, b) => b.updatedAt - a.updatedAt);
      if (draft.chatConversations.length > 20) draft.chatConversations.length = 20;
      return {
        ...conversation,
        messages: conversation.messages.map((message) => ({ ...message })),
      };
    });
  }

  public logActivity(
    category: ActivityCategory,
    actor: string,
    detail: string,
    badge: string
  ): ActivityItem {
    return this.mutate((draft) => {
      return this.appendActivityToDraft(draft, category, actor, detail, badge);
    });
  }

  private appendActivityToDraft(
    draft: PersistedState,
    category: ActivityCategory,
    actor: string,
    detail: string,
    badge: string
  ): ActivityItem {
    const item: ActivityItem = {
      id: draft.nextActivityId++,
      timestamp: Date.now(),
      category,
      actor,
      detail,
      badge,
    };
    draft.activities.unshift(item);
    if (draft.activities.length > 200) draft.activities.length = 200;
    return item;
  }

  public listActivities(limit = 50): ActivityItem[] {
    return this.state.activities.slice(0, limit);
  }
}
