export interface RateLimitUsage {
  rpm: number;
  tpm: number;
  usdNanodollars: number;
  usdSpent: number;
}

export interface VirtualKeyItem {
  id: string;
  name: string;
  keyPrefix: string;
  maskedKey: string;
  status: "active" | "revoked";
  rpmLimit: number | null;
  tpmLimit: number | null;
  usdBudgetLimit: string | null;
  usage?: RateLimitUsage;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AliasTargetItem {
  provider: string;
  model: string;
}

export interface ModelAliasPolicyItem {
  id: string;
  alias: string;
  targets: AliasTargetItem[];
  ttftTimeoutMs: number;
  isActive: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CircuitBreakerSnapshotItem {
  provider: string;
  state: "closed" | "open" | "half_open";
  totalRequests: number;
  failedRequests: number;
  failureRate: number;
  consecutiveFailures: number;
  openedAt: number | null;
  cooldownRemainingMs: number;
}

export interface ProviderStatusItem {
  name: string;
  configured: boolean;
  circuitBreaker: CircuitBreakerSnapshotItem | null;
}

export interface ObservabilityLinks {
  grafanaDashboardUrl: string;
  grafanaEmbedUrl: string;
  jaegerUrl: string;
  prometheusUrl: string;
}
