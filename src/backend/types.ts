export type GrantScope =
  | "Allow once"
  | "Allow for this task"
  | "Allow for this site"
  | "Always allow"
  | "Deny";

export type ApprovalStatus = "pending" | "approved" | "denied";

export type ActivityCategory = "sentinel" | "browser" | "workspace" | "loop" | "agent";

export interface PiiHighlight {
  label: string;
  value: string;
}

export interface VirtualCardGrant {
  merchant: string;
  amountCapUsd: number;
  last4: string;
  expiresAt: number;
  ttlLabel: string;
}

export interface ApprovalRecord {
  approvalId: string;
  title: string;
  connector: string;
  actionType: string;
  target: string;
  tainted: boolean;
  highRisk: boolean;
  piiHighlights: PiiHighlight[];
  payloadText: string;
  stripeVirtualCard?: VirtualCardGrant;
  status: ApprovalStatus;
  grantScope?: GrantScope;
  createdAt: number;
  expiresAt?: number;
  taintReason?: string;
  resolvedAt?: number;
  publicationArtifactId?: string;
  publicationFingerprint?: string;
}

export interface ActivityItem {
  id: number;
  timestamp: number;
  category: ActivityCategory;
  actor: string;
  detail: string;
  badge: string;
}

export interface MemoryClaim {
  claimId: string;
  claimText: string;
  status: "active" | "retracted";
  source: string;
  createdAt: number;
}

export interface PublishedArtifact {
  shareUuid: string;
  artifactId: string;
  title: string;
  content: string;
  createdAt: number;
}

export interface LibraryArtifactRecord {
  artifactId: string;
  type: "DOC" | "NOTE";
  title: string;
  subtitle: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface PersistedChatMessage {
  messageId: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
}

export interface PersistedChatConversation {
  conversationId: string;
  title: string;
  messages: PersistedChatMessage[];
  updatedAt: number;
}

export interface IdeaBanditArm {
  ideaId: string;
  title: string;
  summary: string;
  prompt: string;
  armWeight: number;
  dismissed: boolean;
}

export interface SpaceItem {
  id: string;
  text: string;
  done: boolean;
  meta: string;
}

export interface SpaceRecord {
  spaceId: string;
  name: string;
  emoji: string;
  description: string;
  pinned: boolean;
  inMainTabs: boolean;
  scheduleRule: string;
  items: SpaceItem[];
  updatedAt: number;
}

export type BrowserStatus =
  | "idle"
  | "running"
  | "ready"
  | "needs_attention"
  | "user_takeover"
  | "error";

export type BrowserAction =
  | { type: "click"; x: number; y: number }
  | { type: "type"; text: string }
  | { type: "press"; key: string }
  | { type: "scroll"; deltaY: number }
  | { type: "navigate"; url: string };

export interface BrowserSessionState {
  sessionId: string;
  url: string;
  title: string;
  status: BrowserStatus;
  needsAttention: boolean;
  userTakeover: boolean;
  playwrightInstalled: boolean;
  screenshotDataUrl: string;
  a11ySnapshot: Record<string, unknown> | null;
  updatedAt: number;
  error?: string;
}

export interface PersistedState {
  nextActivityId: number;
  memoryClaims: MemoryClaim[];
  forgetBlacklist: string[];
  ideas: IdeaBanditArm[];
  spaces: SpaceRecord[];
  approvals: ApprovalRecord[];
  activities: ActivityItem[];
  libraryArtifacts: LibraryArtifactRecord[];
  publishedArtifacts: PublishedArtifact[];
  chatConversations: PersistedChatConversation[];
}
