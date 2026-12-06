CREATE TABLE "request_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"virtual_key_id" uuid,
	"model_alias" text,
	"resolved_provider" text,
	"resolved_model" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"estimated_usd_cost" numeric(16, 9) DEFAULT '0' NOT NULL,
	"ttft_ms" double precision,
	"total_latency_ms" double precision NOT NULL,
	"status_code" integer NOT NULL,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"fallback_count" integer DEFAULT 0 NOT NULL,
	"stream" boolean DEFAULT false NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "request_logs_virtual_key_id_idx" ON "request_logs" USING btree ("virtual_key_id");--> statement-breakpoint
CREATE INDEX "request_logs_created_at_idx" ON "request_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "request_logs_model_alias_idx" ON "request_logs" USING btree ("model_alias");--> statement-breakpoint
CREATE INDEX "request_logs_status_code_idx" ON "request_logs" USING btree ("status_code");