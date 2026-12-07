"use client";

import * as React from "react";
import { ArrowUpRightIcon, AlertTriangleIcon, CpuIcon, DatabaseIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatCostUsd, formatDurationMs } from "@/lib/pricing";
import type { GatewayDebugMetadata } from "@/lib/types";

interface GatewayDebugBarProps {
  debug: GatewayDebugMetadata;
  jaegerUrl: string;
  isStreaming?: boolean;
}

export function GatewayDebugBar({
  debug,
  jaegerUrl,
  isStreaming = false,
}: GatewayDebugBarProps) {
  const normalizedJaegerBase = jaegerUrl.replace(/\/+$/, "");
  const traceHref = debug.traceId
    ? `${normalizedJaegerBase}/trace/${encodeURIComponent(debug.traceId)}`
    : null;

  const hasUsage = debug.promptTokens !== null && debug.completionTokens !== null;
  const ttftText =
    debug.ttftMs !== null
      ? formatDurationMs(debug.ttftMs)
      : isStreaming
        ? "…"
        : "—";
  const totalText = isStreaming
    ? "streaming…"
    : formatDurationMs(debug.totalLatencyMs);

  return (
    <div
      data-testid="gateway-debug-bar"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-t bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground"
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="secondary" className="h-5 gap-1 font-mono text-[11px]">
            <CpuIcon className="size-3" />
            Provider: {debug.provider ?? (isStreaming ? "…" : "unknown")}
          </Badge>
        </TooltipTrigger>
        <TooltipContent>
          <span>
            Alias: {debug.modelAlias}
            {debug.upstreamModel ? ` · Upstream model: ${debug.upstreamModel}` : ""}
          </span>
        </TooltipContent>
      </Tooltip>

      {debug.fallbackCount > 0 ? (
        <Badge
          variant="outline"
          className="h-5 gap-1 border-amber-500/40 bg-amber-500/15 font-mono text-[11px] text-amber-700 dark:text-amber-300"
        >
          <AlertTriangleIcon className="size-3" />
          Fallback ×{debug.fallbackCount}
        </Badge>
      ) : null}

      {debug.cacheStatus === "HIT" ? (
        <Badge
          variant="outline"
          className="h-5 gap-1 border-emerald-500/40 bg-emerald-500/15 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
        >
          <DatabaseIcon className="size-3" />
          CACHE HIT
        </Badge>
      ) : (
        <Badge
          variant="outline"
          className="h-5 gap-1 font-mono text-[11px] text-muted-foreground"
        >
          <DatabaseIcon className="size-3" />
          {debug.cacheStatus === "MISS" ? "CACHE MISS" : "CACHE —"}
        </Badge>
      )}

      <span className="text-border" aria-hidden="true">
        |
      </span>

      <span className="whitespace-nowrap">
        TTFT: <strong className="font-medium text-foreground">{ttftText}</strong>
        <span className="mx-1.5 text-muted-foreground/60">·</span>
        Total: <strong className="font-medium text-foreground">{totalText}</strong>
      </span>

      <span className="text-border" aria-hidden="true">
        |
      </span>

      <span className="whitespace-nowrap">
        {hasUsage ? (
          <>
            <strong className="font-medium text-foreground">
              {debug.promptTokens} in / {debug.completionTokens} out
            </strong>
            <span className="mx-1.5 text-muted-foreground/60">·</span>
            <strong className="font-medium text-foreground">
              {formatCostUsd(debug.estimatedCostUsd)}
            </strong>
          </>
        ) : (
          <span>—</span>
        )}
      </span>

      {traceHref && debug.traceId ? (
        <>
          <span className="text-border" aria-hidden="true">
            |
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <a
                href={traceHref}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 whitespace-nowrap text-primary underline-offset-4 hover:underline"
              >
                Trace: {debug.traceId.slice(0, 8)}...
                <ArrowUpRightIcon className="size-3" />
              </a>
            </TooltipTrigger>
            <TooltipContent>
              <span className="font-mono">{debug.traceId}</span>
            </TooltipContent>
          </Tooltip>
        </>
      ) : null}
    </div>
  );
}
