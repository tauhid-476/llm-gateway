"use client";

import * as React from "react";
import Link from "next/link";
import {
  ExternalLinkIcon,
  LogOutIcon,
  MoonIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  SunIcon,
  TerminalIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { ObservabilityLinks } from "@/lib/types";

interface AdminHeaderProps {
  activeNav: "console" | "playground";
  observabilityLinks: ObservabilityLinks;
  onSignOut: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
}

const emptySubscribe = () => () => {};

export function AdminHeader({
  activeNav,
  observabilityLinks,
  onSignOut,
  onRefresh,
  refreshing = false,
}: AdminHeaderProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  return (
    <header className="border-b bg-card">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-4">
        <div className="flex flex-wrap items-center gap-4 sm:gap-6">
          <div className="flex items-center gap-3">
            <ShieldCheckIcon className="size-5 text-primary" />
            <div className="flex flex-col">
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">
                  LLM Gateway Admin
                </h1>
                <Badge variant="secondary">Control Plane</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                Virtual keys, rate-limit budgets, routing policies, and live Playground
              </p>
            </div>
          </div>

          <nav aria-label="Primary" className="flex items-center gap-1 rounded-lg border bg-muted/40 p-1">
            <Button
              variant={activeNav === "console" ? "secondary" : "ghost"}
              size="sm"
              asChild
            >
              <Link href="/">
                <SlidersHorizontalIcon data-icon="inline-start" />
                Console
              </Link>
            </Button>
            <Button
              variant={activeNav === "playground" ? "secondary" : "ghost"}
              size="sm"
              asChild
            >
              <Link href="/playground">
                <TerminalIcon data-icon="inline-start" />
                Playground
              </Link>
            </Button>
          </nav>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <a
              href={observabilityLinks.grafanaDashboardUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open Grafana
              <ExternalLinkIcon data-icon="inline-end" />
            </a>
          </Button>
          {onRefresh ? (
            <Button
              variant="outline"
              size="sm"
              onClick={onRefresh}
              disabled={refreshing}
            >
              {refreshing ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              Refresh
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Toggle color theme"
            onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          >
            {mounted && resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
          </Button>
          <Button variant="ghost" size="sm" onClick={onSignOut}>
            <LogOutIcon data-icon="inline-start" />
            Sign Out
          </Button>
        </div>
      </div>
    </header>
  );
}
