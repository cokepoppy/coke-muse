import fs from "node:fs";
import path from "node:path";
import type { ActivityCategory, ActivityItem, PersistedState } from "./types.js";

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
    publishedArtifacts: [],
  };
}

/**
 * Atomic JSON-backed durable state store mirroring Meta Muse's host-side Postgres tables.
 * Uses zero native C++ bindings so it runs identically on any Node.js 18/20/22 container.
 */
export class HatchStateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(storePath?: string) {
    this.filePath = storePath ?? path.resolve(process.cwd(), "workspace", "hatch_state.json");
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.state = this.load();
  }

  private load(): PersistedState {
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf-8");
      return JSON.parse(raw) as PersistedState;
    }
    const init = createInitialState();
    this.persist(init);
    return init;
  }

  private persist(next: PersistedState): void {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
    fs.renameSync(tmp, this.filePath);
  }

  public read(): PersistedState {
    return this.state;
  }

  public mutate<T>(updater: (draft: PersistedState) => T): T {
    const result = updater(this.state);
    this.persist(this.state);
    return result;
  }

  public logActivity(
    category: ActivityCategory,
    actor: string,
    detail: string,
    badge: string
  ): ActivityItem {
    return this.mutate((draft) => {
      const item: ActivityItem = {
        id: draft.nextActivityId++,
        timestamp: Date.now(),
        category,
        actor,
        detail,
        badge,
      };
      draft.activities.unshift(item);
      if (draft.activities.length > 200) {
        draft.activities.length = 200;
      }
      return item;
    });
  }

  public listActivities(limit = 50): ActivityItem[] {
    return this.state.activities.slice(0, limit);
  }
}
