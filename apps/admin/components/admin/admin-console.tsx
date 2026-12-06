"use client";

import * as React from "react";
import {
  ActivityIcon,
  ExternalLinkIcon,
  GitForkIcon,
  KeyRoundIcon,
  LogOutIcon,
  MoonIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SunIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type {
  ModelAliasPolicyItem,
  ObservabilityLinks,
  ProviderStatusItem,
  VirtualKeyItem,
} from "@/lib/types";
import { LoginGate } from "./login-gate";
import { ObservabilityPanel } from "./observability-panel";
import { PoliciesPanel } from "./policies-panel";
import { VirtualKeysPanel } from "./virtual-keys-panel";

interface AdminConsoleProps {
  initialAuthenticated: boolean;
  observabilityLinks: ObservabilityLinks;
}

const emptySubscribe = () => () => {};

interface LoadedAdminPayload {
  keys: VirtualKeyItem[];
  policies: ModelAliasPolicyItem[];
  providers: ProviderStatusItem[];
}

async function loadAdminDataFromGateway(): Promise<
  | { status: "ok"; data: LoadedAdminPayload }
  | { status: "unauthorized" }
  | { status: "error"; message: string }
> {
  try {
    const [keysRes, policiesRes, providersRes] = await Promise.all([
      fetch("/api/admin/keys", { cache: "no-store" }),
      fetch("/api/admin/policies", { cache: "no-store" }),
      fetch("/api/admin/providers", { cache: "no-store" }),
    ]);

    if (
      keysRes.status === 401 ||
      policiesRes.status === 401 ||
      providersRes.status === 401
    ) {
      return { status: "unauthorized" };
    }

    if (!keysRes.ok || !policiesRes.ok || !providersRes.ok) {
      const failedRes = !keysRes.ok
        ? keysRes
        : !policiesRes.ok
          ? policiesRes
          : providersRes;
      const errBody = (await failedRes.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      return {
        status: "error",
        message: errBody?.error?.message ?? `Gateway returned HTTP ${failedRes.status}.`,
      };
    }

    const [keysData, policiesData, providersData] = (await Promise.all([
      keysRes.json(),
      policiesRes.json(),
      providersRes.json(),
    ])) as [
      { keys: VirtualKeyItem[] },
      { policies: ModelAliasPolicyItem[] },
      { providers: ProviderStatusItem[] },
    ];

    return {
      status: "ok",
      data: {
        keys: keysData.keys ?? [],
        policies: policiesData.policies ?? [],
        providers: providersData.providers ?? [],
      },
    };
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Failed to load admin data from Gateway.",
    };
  }
}

export function AdminConsole({
  initialAuthenticated,
  observabilityLinks,
}: AdminConsoleProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  const [authenticated, setAuthenticated] = React.useState(initialAuthenticated);
  const [keys, setKeys] = React.useState<VirtualKeyItem[]>([]);
  const [policies, setPolicies] = React.useState<ModelAliasPolicyItem[]>([]);
  const [providers, setProviders] = React.useState<ProviderStatusItem[]>([]);
  const [loading, setLoading] = React.useState(initialAuthenticated);
  const [refreshing, setRefreshing] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const handleUnauthorized = React.useCallback(() => {
    setAuthenticated(false);
    setKeys([]);
    setPolicies([]);
    setProviders([]);
    toast.error("Admin session expired or invalid. Please sign in again.");
  }, []);

  const applyResult = React.useCallback(
    (result: Awaited<ReturnType<typeof loadAdminDataFromGateway>>) => {
      if (result.status === "unauthorized") {
        handleUnauthorized();
        return;
      }
      if (result.status === "error") {
        setLoadError(result.message);
        return;
      }
      setLoadError(null);
      setKeys(result.data.keys);
      setPolicies(result.data.policies);
      setProviders(result.data.providers);
    },
    [handleUnauthorized],
  );

  const refreshData = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await loadAdminDataFromGateway();
      applyResult(result);
    } finally {
      setRefreshing(false);
    }
  }, [applyResult]);

  React.useEffect(() => {
    if (!authenticated) {
      return;
    }

    let cancelled = false;
    void loadAdminDataFromGateway().then((result) => {
      if (cancelled) {
        return;
      }
      applyResult(result);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [authenticated, applyResult]);

  async function handleSignOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setAuthenticated(false);
    setKeys([]);
    setPolicies([]);
    setProviders([]);
    setLoadError(null);
  }

  if (!authenticated) {
    return (
      <LoginGate
        onAuthenticated={() => {
          setLoading(true);
          setLoadError(null);
          setAuthenticated(true);
        }}
      />
    );
  }

  const activeKeysCount = keys.filter((k) => k.status === "active").length;
  const revokedKeysCount = keys.length - activeKeysCount;
  const activePoliciesCount = policies.filter((p) => p.isActive).length;
  const openBreakersCount = providers.filter(
    (p) => p.circuitBreaker?.state === "open",
  ).length;

  return (
    <div className="min-h-svh bg-background text-foreground">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-4">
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
                Virtual keys, rate-limit budgets, routing policies, and Grafana observability
              </p>
            </div>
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
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refreshData()}
              disabled={refreshing}
            >
              {refreshing ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <RefreshCwIcon data-icon="inline-start" />
              )}
              Refresh
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Toggle color theme"
              onClick={() =>
                setTheme(resolvedTheme === "dark" ? "light" : "dark")
              }
            >
              {mounted && resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleSignOut()}>
              <LogOutIcon data-icon="inline-start" />
              Sign Out
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-7xl flex-col gap-6 px-6 py-6">
        {loadError ? (
          <Alert variant="destructive">
            <AlertTitle>Unable to sync with Gateway</AlertTitle>
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        ) : null}

        {/* Minimal Status Strip */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Card size="sm">
            <CardHeader>
              <CardDescription>Virtual API Keys</CardDescription>
              <CardTitle className="text-2xl font-mono">{activeKeysCount} active</CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {revokedKeysCount} revoked ({keys.length} total)
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardDescription>Routing &amp; Fallback Policies</CardDescription>
              <CardTitle className="text-2xl font-mono">
                {activePoliciesCount} active
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {policies.length} configured model aliases
            </CardContent>
          </Card>

          <Card size="sm">
            <CardHeader>
              <CardDescription>Provider Circuits</CardDescription>
              <CardTitle className="text-2xl font-mono">
                {providers.length - openBreakersCount}/{providers.length} healthy
              </CardTitle>
            </CardHeader>
            <CardContent className="text-xs text-muted-foreground">
              {openBreakersCount > 0
                ? `${openBreakersCount} circuit breaker open`
                : "All circuit breakers closed"}
            </CardContent>
          </Card>
        </div>

        <Separator />

        <Tabs defaultValue="keys" className="w-full">
          <TabsList>
            <TabsTrigger value="keys">
              <KeyRoundIcon />
              Virtual Keys
            </TabsTrigger>
            <TabsTrigger value="policies">
              <GitForkIcon />
              Routing &amp; Fallback Policies
            </TabsTrigger>
            <TabsTrigger value="observability">
              <ActivityIcon />
              Live Grafana
            </TabsTrigger>
          </TabsList>

          <TabsContent value="keys" className="pt-4">
            <VirtualKeysPanel
              keys={keys}
              isLoading={loading}
              onRefresh={refreshData}
              onUnauthorized={handleUnauthorized}
            />
          </TabsContent>

          <TabsContent value="policies" className="pt-4">
            <PoliciesPanel
              policies={policies}
              providers={providers}
              isLoading={loading}
              onRefresh={refreshData}
              onUnauthorized={handleUnauthorized}
            />
          </TabsContent>

          <TabsContent value="observability" className="pt-4">
            <ObservabilityPanel links={observabilityLinks} />
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}
