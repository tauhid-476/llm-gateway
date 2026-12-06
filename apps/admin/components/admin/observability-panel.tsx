"use client";

import * as React from "react";
import { ActivityIcon, ExternalLinkIcon } from "lucide-react";
import { useTheme } from "next-themes";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { ObservabilityLinks } from "@/lib/types";

interface ObservabilityPanelProps {
  links: ObservabilityLinks;
}

const emptySubscribe = () => () => {};

export function ObservabilityPanel({ links }: ObservabilityPanelProps) {
  const { resolvedTheme } = useTheme();
  const mounted = React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  const themeParam = mounted && resolvedTheme === "dark" ? "dark" : "light";
  const iframeSrc = `${links.grafanaEmbedUrl}&theme=${themeParam}`;

  return (
    <Card>
      <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-col gap-1">
          <CardTitle>Live Observability (Grafana)</CardTitle>
          <CardDescription>
            Gateway latency, TTFT, throughput, provider fallbacks, cache hits, and circuit breaker metrics are powered by Prometheus, Jaeger, and Grafana.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <a href={links.jaegerUrl} target="_blank" rel="noreferrer">
              Jaeger Traces
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <a href={links.prometheusUrl} target="_blank" rel="noreferrer">
              Prometheus
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
          <Button size="sm" asChild>
            <a href={links.grafanaDashboardUrl} target="_blank" rel="noreferrer">
              Open Grafana
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Alert>
          <ActivityIcon />
          <AlertTitle>Embedded Grafana Dashboard</AlertTitle>
          <AlertDescription>
            Displaying <code className="font-mono text-xs">LLM Gateway Observability</code> from{" "}
            <a href={links.grafanaDashboardUrl} target="_blank" rel="noreferrer">
              {links.grafanaDashboardUrl}
            </a>
            . If the frame does not load, ensure Grafana is running via{" "}
            <code className="font-mono text-xs">docker compose up</code>.
          </AlertDescription>
        </Alert>

        <div className="overflow-hidden rounded-lg border bg-card">
          <iframe
            title="LLM Gateway Grafana Observability Dashboard"
            src={iframeSrc}
            className="h-[680px] w-full border-0"
          />
        </div>
      </CardContent>
    </Card>
  );
}
