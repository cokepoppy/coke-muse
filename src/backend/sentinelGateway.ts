import crypto from "node:crypto";
import { HatchStateStore } from "./store.js";
import type { ApprovalRecord, GrantScope, PiiHighlight, VirtualCardGrant } from "./types.js";

const VALID_GRANTS = new Set<GrantScope>([
  "Allow once",
  "Allow for this task",
  "Allow for this site",
  "Always allow",
  "Deny",
]);

const PII_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "家庭住址/街道",
    pattern: /\b\d{2,5}\s+[A-Za-z0-9\s]+(?:St|Street|Ave|Avenue|Rd|Road|Terrace|Blvd|Ln|Lane|Dr|Drive|Apt)\b/i,
  },
  {
    label: "中文地址关键词",
    pattern: /(?:小区|号楼|单元|室|路\d+号|家庭住址|取货地址)/,
  },
  {
    label: "银行卡/证件号",
    pattern: /\b(?:\d[ -]*?){13,16}\b/,
  },
];

/**
 * Host-side credential vault (hatch-authd).
 * Runtime Cell only ever receives opaque surrogate tokens (`surr_tok_*`).
 */
export class HatchAuthd {
  private readonly vault = new Map<string, string>();
  private readonly connectorMap = new Map<string, string>();

  public storeSecret(connectorId: string, realSecret: string): string {
    const surrogate = `surr_tok_${connectorId}_${crypto.randomBytes(8).toString("hex")}`;
    this.vault.set(surrogate, realSecret);
    this.connectorMap.set(connectorId, surrogate);
    return surrogate;
  }

  public getSurrogate(connectorId: string): string | undefined {
    return this.connectorMap.get(connectorId);
  }

  public swapAtEgress(surrogateToken: string, authorized: boolean): string {
    if (!authorized) {
      throw new Error("PERMISSION_DENIED: Sentinel authorization required before secret swap.");
    }
    const secret = this.vault.get(surrogateToken);
    if (!secret) {
      throw new Error("NOT_FOUND: Unknown surrogate token.");
    }
    return secret;
  }
}

export interface ProposeActionInput {
  processId: string;
  title: string;
  connector: string;
  actionType: string;
  target: string;
  payloadText?: string;
  isPayment?: boolean;
  amountUsd?: number;
}

export interface ProposeActionResult {
  status: "approved" | "pending";
  approvalId: string | null;
  grantScope?: GrantScope;
  tainted: boolean;
  highRisk: boolean;
  piiHighlights: PiiHighlight[];
  stripeVirtualCard?: VirtualCardGrant;
}

/**
 * Independent host-side permission authority (Sentinel).
 * Invariant: Agent proposes; Sentinel decides; high-risk payments & PII hard-block `Always allow`.
 */
export class SentinelPolicyEngine {
  public readonly authd = new HatchAuthd();
  private readonly store: HatchStateStore;
  private readonly taintedProcesses = new Set<string>();
  private readonly standingGrants = new Map<string, GrantScope>();

  constructor(store: HatchStateStore) {
    this.store = store;
  }

  public markProcessTainted(processId: string, reason: string): void {
    this.taintedProcesses.add(processId);
    this.store.logActivity(
      "sentinel",
      "eBPF Taint Monitor",
      `进程 ${processId} 标记为 TAINTED（${reason}），已剥夺自动放行权限`,
      "TAINTED"
    );
  }

  public isTainted(processId: string): boolean {
    return this.taintedProcesses.has(processId);
  }

  public scanPii(text: string): PiiHighlight[] {
    const hits: PiiHighlight[] = [];
    for (const rule of PII_PATTERNS) {
      const m = rule.pattern.exec(text);
      if (m) {
        hits.push({ label: rule.label, value: m[0] });
      }
    }
    return hits;
  }

  public mintSingleUseCard(merchant: string, amountCapUsd: number, ttlSeconds = 900): VirtualCardGrant {
    const last4 = String(crypto.randomInt(1000, 10000));
    return {
      merchant,
      amountCapUsd: Math.round(amountCapUsd * 100) / 100,
      last4,
      expiresAt: Date.now() + ttlSeconds * 1000,
      ttlLabel: "15 分钟后自动作废",
    };
  }

  public proposeAction(input: ProposeActionInput): ProposeActionResult {
    const tainted = this.isTainted(input.processId);
    const payloadText = input.payloadText ?? "";
    const piiHighlights = this.scanPii(payloadText);
    const isPayment = Boolean(input.isPayment);
    const highRisk = isPayment || piiHighlights.length > 0;

    if (isPayment && typeof input.amountUsd === "number") {
      piiHighlights.unshift({
        label: "支付金额上限",
        value: `$${input.amountUsd.toFixed(2)} USD（单次锁额）`,
      });
    }

    const grantKey = `${input.connector}::${input.target}`;
    const existingGrant = this.standingGrants.get(grantKey);
    if (!tainted && !highRisk && existingGrant) {
      this.store.logActivity(
        "sentinel",
        "Sentinel Policy",
        `干净进程通过持久授权自动放行：${input.title}`,
        "AUTO_ALLOW"
      );
      return {
        status: "approved",
        approvalId: null,
        grantScope: existingGrant,
        tainted,
        highRisk,
        piiHighlights,
      };
    }

    const approvalId = `apr_${crypto.randomBytes(5).toString("hex")}`;
    const stripeVirtualCard =
      isPayment && typeof input.amountUsd === "number"
        ? this.mintSingleUseCard(input.target, input.amountUsd)
        : undefined;

    const record: ApprovalRecord = {
      approvalId,
      title: input.title,
      connector: input.connector,
      actionType: input.actionType,
      target: input.target,
      tainted,
      highRisk,
      piiHighlights,
      payloadText,
      stripeVirtualCard,
      status: "pending",
      createdAt: Date.now(),
    };

    this.store.mutate((draft) => {
      draft.approvals.unshift(record);
    });

    this.store.logActivity(
      "sentinel",
      "Sentinel Policy",
      `拦截提案「${input.title}」（tainted=${tainted}, highRisk=${highRisk}），已推送带外审批`,
      "PENDING"
    );

    return {
      status: "pending",
      approvalId,
      tainted,
      highRisk,
      piiHighlights,
      stripeVirtualCard,
    };
  }

  public decideOutOfBand(approvalId: string, grantScope: GrantScope): ApprovalRecord {
    if (!VALID_GRANTS.has(grantScope)) {
      throw new Error(`INVALID_GRANT: Unsupported grant scope '${grantScope}'.`);
    }

    const updated = this.store.mutate((draft) => {
      const rec = draft.approvals.find((a) => a.approvalId === approvalId);
      if (!rec) {
        throw new Error(`NOT_FOUND: Approval '${approvalId}' not found.`);
      }
      if (rec.highRisk && grantScope === "Always allow") {
        throw new Error(
          "PERMISSION_DENIED: Security policy forbids 'Always allow' on payments or sensitive PII actions."
        );
      }
      rec.status = grantScope === "Deny" ? "denied" : "approved";
      rec.grantScope = grantScope;
      rec.resolvedAt = Date.now();
      return { ...rec };
    });

    if (!updated.highRisk && (grantScope === "Always allow" || grantScope === "Allow for this site")) {
      this.standingGrants.set(`${updated.connector}::${updated.target}`, grantScope);
    }

    this.store.logActivity(
      "sentinel",
      "Sentinel Out-of-Band UI",
      `用户裁决「${updated.title}」-> ${grantScope}`,
      updated.status === "denied" ? "DENIED" : "APPROVED"
    );

    return updated;
  }

  public listPending(): ApprovalRecord[] {
    return this.store.read().approvals.filter((a) => a.status === "pending");
  }
}
