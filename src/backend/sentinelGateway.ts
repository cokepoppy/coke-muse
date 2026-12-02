import crypto from "node:crypto";
import { HatchStateStore } from "./store.js";
import type { ApprovalRecord, GrantScope, PiiHighlight } from "./types.js";

const DECISIONS = new Set<GrantScope>(["Allow once", "Deny"]);
const APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_APPROVALS = 200;
const MAX_PUBLIC_SHARES = 500;

export function fingerprintArtifact(title: string, content: string): string {
  return crypto.createHash("sha256").update(JSON.stringify([title, content])).digest("hex");
}

const PII_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "家庭住址/街道", pattern: /\b\d{2,5}\s+[A-Za-z0-9\s]+(?:St|Street|Ave|Avenue|Rd|Road|Terrace|Blvd|Ln|Lane|Dr|Drive|Apt)\b/i },
  { label: "中文地址关键词", pattern: /(?:小区|号楼|单元|室|路\d+号|家庭住址|取货地址)/ },
  { label: "电子邮箱", pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i },
  { label: "电话号码", pattern: /\b1[3-9]\d{9}\b/ },
  { label: "银行卡号", pattern: /\b(?:\d[ -]*?){13,16}\b/ },
  { label: "身份证号", pattern: /\b\d{17}[\dXx]\b/ },
];

const PAYMENT_TERMS = /(?:\b(?:payment|purchase|buy|checkout|charge|transfer|refund|donation|payout)\b|支付|付款|购买|下单|转账|退款)/i;

export interface ProposeActionInput {
  processId: string;
  title: string;
  connector: string;
  actionType: string;
  target: string;
  payloadText?: string;
  isPayment?: boolean;
  amountUsd?: number;
  piiScanText?: string;
  publicationArtifactId?: string;
  publicationFingerprint?: string;
}

export interface ProposeActionResult {
  status: "pending";
  approvalId: string;
  tainted: boolean;
  highRisk: boolean;
  piiHighlights: PiiHighlight[];
  taintReason: string;
  expiresAt: number;
}

/**
 * Host-side approval ledger. It records user decisions only; no connector
 * executor or credential substitution is wired into this text-only release.
 */
export class SentinelPolicyEngine {
  private readonly store: HatchStateStore;
  private readonly taintedProcesses = new Set<string>();

  constructor(store: HatchStateStore) {
    this.store = store;
  }

  public markProcessTainted(processId: string): void {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(processId)) {
      throw new Error("INVALID_INPUT: Invalid process identity.");
    }
    this.taintedProcesses.add(processId);
    this.store.logActivity(
      "sentinel",
      "Sentinel Input Policy",
      "未经过 Runtime 身份证明的浏览器/API 提案已标记为不可信，禁止自动放行",
      "TAINTED"
    );
  }

  public isTainted(processId: string): boolean {
    return this.taintedProcesses.has(processId);
  }

  public scanPii(text: string): PiiHighlight[] {
    const hits: PiiHighlight[] = [];
    for (const rule of PII_PATTERNS) {
      const match = rule.pattern.exec(text);
      if (match) hits.push({ label: rule.label, value: match[0] });
    }
    return hits;
  }

  public proposeAction(input: ProposeActionInput): ProposeActionResult {
    const processId = this.requireText(input.processId, "processId", 80);
    if (!/^[a-zA-Z0-9_-]+$/.test(processId)) throw new Error("INVALID_INPUT: Invalid process identity.");
    const title = this.requireText(input.title, "title", 200);
    const connector = this.requireText(input.connector, "connector", 120);
    const actionType = this.requireText(input.actionType, "actionType", 160);
    const target = this.requireText(input.target, "target", 512);
    const payloadText = input.payloadText ?? "";
    if (typeof payloadText !== "string" || payloadText.length > 12_000) {
      throw new Error("INVALID_INPUT: Proposed action content exceeds the 12,000 character limit.");
    }
    const piiScanText = input.piiScanText ?? "";
    if (typeof piiScanText !== "string" || Array.from(piiScanText).length > 30_000) {
      throw new Error("INVALID_INPUT: PII scan content exceeds the 30,000 character limit.");
    }
    if (input.publicationArtifactId !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(input.publicationArtifactId)) {
      throw new Error("INVALID_INPUT: Invalid publication artifact id.");
    }
    if (input.publicationFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(input.publicationFingerprint)) {
      throw new Error("INVALID_INPUT: Invalid publication fingerprint.");
    }
    if (Boolean(input.publicationArtifactId) !== Boolean(input.publicationFingerprint)) {
      throw new Error("INVALID_INPUT: Publication approval metadata is incomplete.");
    }
    if (input.isPayment !== undefined && typeof input.isPayment !== "boolean") {
      throw new Error("INVALID_INPUT: Invalid payment risk flag.");
    }
    if (input.amountUsd !== undefined && (!Number.isFinite(input.amountUsd) || input.amountUsd <= 0 || input.amountUsd > 1_000_000)) {
      throw new Error("INVALID_INPUT: Payment amount is outside the supported range.");
    }

    const combinedText = [title, connector, actionType, target, payloadText, piiScanText].join("\n");
    const piiHighlights = this.scanPii(combinedText);
    const isPayment = Boolean(input.isPayment) || PAYMENT_TERMS.test(combinedText) || input.amountUsd !== undefined;
    const highRisk = isPayment || piiHighlights.length > 0;
    if (input.amountUsd !== undefined) {
      piiHighlights.unshift({ label: "支付金额上限", value: `$${input.amountUsd.toFixed(2)} USD（单次锁额）` });
    }

    this.expirePendingApprovals();
    const tainted = this.isTainted(processId);
    const approvalId = `apr_${crypto.randomUUID()}`;
    const createdAt = Date.now();
    const expiresAt = createdAt + APPROVAL_TTL_MS;
    const taintReason = tainted
      ? "提案来自未经过 Runtime 身份证明的浏览器/API 客户端；Sentinel 按不可信来源处理。"
      : "需要人工确认。";
    const record: ApprovalRecord = {
      approvalId,
      title,
      connector,
      actionType,
      target,
      tainted,
      highRisk,
      piiHighlights,
      payloadText,
      status: "pending",
      createdAt,
      expiresAt,
      taintReason,
      ...(input.publicationArtifactId ? { publicationArtifactId: input.publicationArtifactId } : {}),
      ...(input.publicationFingerprint ? { publicationFingerprint: input.publicationFingerprint } : {}),
    };

    this.store.mutateWithActivity((draft) => {
      const pendingCount = draft.approvals.filter((approval) => approval.status === "pending").length;
      if (pendingCount >= 50) throw new Error("CONFLICT: Too many pending approvals; resolve one before proposing another.");
      draft.approvals.unshift(record);
      for (let index = draft.approvals.length - 1; draft.approvals.length > MAX_APPROVALS && index >= 0; index -= 1) {
        if (draft.approvals[index].status !== "pending") draft.approvals.splice(index, 1);
      }
    },
      "sentinel",
      "Sentinel Policy",
      `已拦截未执行的外部动作提案（${approvalId}），等待用户审批`,
      "PENDING"
    );

    return { status: "pending", approvalId, tainted, highRisk, piiHighlights, taintReason, expiresAt };
  }

  public decideOutOfBand(approvalId: string, grantScope: GrantScope): ApprovalRecord & { shareUuid?: string; shareUrl?: string } {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(approvalId)) throw new Error("INVALID_INPUT: Invalid approval id.");
    if (!DECISIONS.has(grantScope)) {
      throw new Error("PERMISSION_DENIED: Only one-time authorization or denial is supported until a connector executor is available.");
    }

    this.expirePendingApprovals();
    const now = Date.now();
    const outcome = this.store.mutateWithActivity((draft) => {
      const record = draft.approvals.find((item) => item.approvalId === approvalId);
      if (!record) throw new Error(`NOT_FOUND: Approval '${approvalId}' not found.`);
      if (record.status !== "pending") throw new Error("CONFLICT: This approval has already been resolved.");
      if ((record.expiresAt ?? record.createdAt + APPROVAL_TTL_MS) <= now) {
        record.status = "denied";
        record.grantScope = "Deny";
        record.resolvedAt = now;
        return { expired: true as const, stale: false as const };
      }
      let shareUuid: string | undefined;
      if (grantScope === "Allow once" && record.publicationArtifactId) {
        const artifact = draft.libraryArtifacts.find((item) => item.artifactId === record.publicationArtifactId);
        if (!artifact || !record.publicationFingerprint
          || fingerprintArtifact(artifact.title, artifact.content) !== record.publicationFingerprint) {
          record.status = "denied";
          record.grantScope = "Deny";
          record.resolvedAt = now;
          return {
            expired: false as const,
            stale: true as const,
            record: { ...record, piiHighlights: record.piiHighlights.map((item) => ({ ...item })) },
          };
        }
        if (!Array.isArray(draft.publishedArtifacts)) draft.publishedArtifacts = [];
        if (draft.publishedArtifacts.length >= MAX_PUBLIC_SHARES) {
          throw new Error("CONFLICT: 当前账号的公开分享数量已达上限，请先撤销旧链接。");
        }
        shareUuid = crypto.randomBytes(32).toString("hex");
        draft.publishedArtifacts.unshift({
          shareUuid,
          artifactId: artifact.artifactId,
          title: artifact.title,
          content: artifact.content,
          createdAt: now,
        });
      }
      record.status = grantScope === "Deny" ? "denied" : "approved";
      record.grantScope = grantScope;
      record.resolvedAt = now;
      return {
        expired: false as const,
        stale: false as const,
        shareUuid,
        record: { ...record, piiHighlights: record.piiHighlights.map((item) => ({ ...item })) },
      };
    },
      "sentinel",
      "Sentinel Out-of-Band UI",
      (result) => result.expired
        ? "过期审批 " + approvalId + " 已自动拒绝；没有执行外部动作"
        : result.stale
        ? "产物内容在审批期间已更改，公开分享申请 " + approvalId + " 已自动拒绝"
        : result.shareUuid
        ? "用户单次批准 Library 产物公开分享（" + approvalId + "）"
        : "用户裁决 " + approvalId + "：" + grantScope + "；本版本没有外部动作执行器",
      (result) => result.expired ? "EXPIRED" : result.stale ? "STALE" : result.record.status === "denied" ? "DENIED" : result.shareUuid ? "PUBLISHED" : "AUTHORIZED"
    );
    if (outcome.expired) {
      throw new Error("CONFLICT: This approval has expired and was denied.");
    }
    if (outcome.stale) {
      throw new Error("CONFLICT: 文档在审批期间已更改，分享申请已自动拒绝；请重新申请。");
    }
    const updated = outcome.record;
    return outcome.shareUuid ? { ...updated, shareUuid: outcome.shareUuid, shareUrl: `/s/${outcome.shareUuid}` } : updated;
  }

  public listPending(): ApprovalRecord[] {
    this.expirePendingApprovals();
    return this.store.read().approvals
      .filter((record) => record.status === "pending")
      .map((record) => ({ ...record, piiHighlights: record.piiHighlights.map((item) => ({ ...item })) }));
  }

  private requireText(value: unknown, field: string, maxLength: number): string {
    if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
      throw new Error(`INVALID_INPUT: ${field} is missing or too long.`);
    }
    return value.trim();
  }

  private expirePendingApprovals(): void {
    const now = Date.now();
    const expiredIds = new Set(this.store.read().approvals
      .filter((record) => record.status === "pending" && (record.expiresAt ?? record.createdAt + APPROVAL_TTL_MS) <= now)
      .map((record) => record.approvalId));
    if (expiredIds.size === 0) return;

    this.store.mutateWithActivity((draft) => {
      for (const record of draft.approvals) {
        if (record.status !== "pending" || !expiredIds.has(record.approvalId)) continue;
        record.status = "denied";
        record.grantScope = "Deny";
        record.resolvedAt = now;
      }
    },
      "sentinel",
      "Sentinel Policy",
      "过期审批已自动拒绝；没有执行外部动作",
      "EXPIRED"
    );
  }
}
