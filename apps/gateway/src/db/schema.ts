import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const virtualKeyStatusEnum = pgEnum("virtual_key_status", ["active", "revoked"]);

export interface AliasTarget {
  provider: "mock" | "openai" | "gemini" | (string & {});
  model: string;
}

export const virtualKeys = pgTable(
  "virtual_keys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull().unique(),
    keyHash: text("key_hash").notNull(),
    status: virtualKeyStatusEnum("status").notNull().default("active"),
    rpmLimit: integer("rpm_limit"),
    tpmLimit: integer("tpm_limit"),
    usdBudgetLimit: numeric("usd_budget_limit", { precision: 12, scale: 6 }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("virtual_keys_status_idx").on(table.status)],
);

export const modelAliases = pgTable(
  "model_aliases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    alias: text("alias").notNull().unique(),
    targets: jsonb("targets").$type<AliasTarget[]>().notNull(),
    ttftTimeoutMs: integer("ttft_timeout_ms").notNull().default(5000),
    isActive: boolean("is_active").notNull().default(true),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("model_aliases_is_active_idx").on(table.isActive)],
);

export const requestLogs = pgTable(
  "request_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    virtualKeyId: uuid("virtual_key_id"),
    modelAlias: text("model_alias"),
    resolvedProvider: text("resolved_provider"),
    resolvedModel: text("resolved_model"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    estimatedUsdCost: numeric("estimated_usd_cost", { precision: 16, scale: 9 })
      .notNull()
      .default("0"),
    ttftMs: doublePrecision("ttft_ms"),
    totalLatencyMs: doublePrecision("total_latency_ms").notNull(),
    statusCode: integer("status_code").notNull(),
    cacheHit: boolean("cache_hit").notNull().default(false),
    fallbackCount: integer("fallback_count").notNull().default(0),
    stream: boolean("stream").notNull().default(false),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("request_logs_virtual_key_id_idx").on(table.virtualKeyId),
    index("request_logs_created_at_idx").on(table.createdAt),
    index("request_logs_model_alias_idx").on(table.modelAlias),
    index("request_logs_status_code_idx").on(table.statusCode),
  ],
);

export type VirtualKey = typeof virtualKeys.$inferSelect;
export type NewVirtualKey = typeof virtualKeys.$inferInsert;
export type ModelAlias = typeof modelAliases.$inferSelect;
export type NewModelAlias = typeof modelAliases.$inferInsert;
export type RequestLog = typeof requestLogs.$inferSelect;
export type NewRequestLog = typeof requestLogs.$inferInsert;
