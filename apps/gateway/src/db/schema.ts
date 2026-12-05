import {
  boolean,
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

export type VirtualKey = typeof virtualKeys.$inferSelect;
export type NewVirtualKey = typeof virtualKeys.$inferInsert;
export type ModelAlias = typeof modelAliases.$inferSelect;
export type NewModelAlias = typeof modelAliases.$inferInsert;
