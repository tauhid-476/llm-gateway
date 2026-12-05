CREATE TYPE "public"."virtual_key_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TABLE "model_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"alias" text NOT NULL,
	"targets" jsonb NOT NULL,
	"ttft_timeout_ms" integer DEFAULT 5000 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_aliases_alias_unique" UNIQUE("alias")
);
--> statement-breakpoint
CREATE TABLE "virtual_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"status" "virtual_key_status" DEFAULT 'active' NOT NULL,
	"rpm_limit" integer,
	"tpm_limit" integer,
	"usd_budget_limit" numeric(12, 6),
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "virtual_keys_key_prefix_unique" UNIQUE("key_prefix")
);
--> statement-breakpoint
CREATE INDEX "model_aliases_is_active_idx" ON "model_aliases" USING btree ("is_active");--> statement-breakpoint
CREATE INDEX "virtual_keys_status_idx" ON "virtual_keys" USING btree ("status");