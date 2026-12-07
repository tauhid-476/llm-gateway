"use client";

import * as React from "react";
import Link from "next/link";
import {
  AlertCircleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  EyeIcon,
  EyeOffIcon,
  FlameIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  SendIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SquareIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react";
import { toast } from "sonner";
import { AdminHeader } from "@/components/admin/admin-header";
import { LoginGate } from "@/components/admin/login-gate";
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
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Slider } from "@/components/ui/slider";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  consumeChatCompletionSseStream,
  parseUsagePayload,
} from "@/lib/playground-sse";
import { calculateEstimatedCostUsd } from "@/lib/pricing";
import type {
  GatewayDebugMetadata,
  ModelAliasPolicyItem,
  ObservabilityLinks,
  PlaygroundErrorState,
  PlaygroundMessage,
} from "@/lib/types";
import { GatewayDebugBar } from "./gateway-debug-bar";

interface PlaygroundConsoleProps {
  initialAuthenticated: boolean;
  observabilityLinks: ObservabilityLinks;
}

const SESSION_VIRTUAL_KEY_STORAGE = "llm_gateway_playground_virtual_key";
const VIRTUAL_KEY_EVENT = "llm-gateway-playground-key-change";
const CACHE_PRESET_PROMPT =
  "Explain how exact-match Redis prompt caching reduces LLM gateway latency in two concise sentences.";
const FAILOVER_PRESET_PROMPT =
  "Confirm which upstream provider served this response after primary failover.";

function subscribeVirtualKeyStore(callback: () => void): () => void {
  window.addEventListener("storage", callback);
  window.addEventListener(VIRTUAL_KEY_EVENT, callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener(VIRTUAL_KEY_EVENT, callback);
  };
}

function getVirtualKeySnapshot(): string {
  try {
    return window.sessionStorage.getItem(SESSION_VIRTUAL_KEY_STORAGE) ?? "";
  } catch {
    return "";
  }
}

function getVirtualKeyServerSnapshot(): string {
  return "";
}

type PoliciesLoadResult =
  | { status: "ok"; policies: ModelAliasPolicyItem[] }
  | { status: "unauthorized" }
  | { status: "error"; message: string };

async function loadPoliciesFromAdminApi(): Promise<PoliciesLoadResult> {
  try {
    const response = await fetch("/api/admin/policies", { cache: "no-store" });
    if (response.status === 401) {
      return { status: "unauthorized" };
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      return {
        status: "error",
        message:
          body?.error?.message ??
          `Failed to load routing policies (HTTP ${response.status}).`,
      };
    }
    const data = (await response.json()) as { policies?: ModelAliasPolicyItem[] };
    return { status: "ok", policies: data.policies ?? [] };
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error
          ? err.message
          : "Unable to load routing policies from Gateway.",
    };
  }
}

function createMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function parseFallbackCount(raw: string | null): number {
  if (!raw) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parseCacheHeader(raw: string | null): "HIT" | "MISS" | null {
  if (raw === "HIT" || raw === "MISS") {
    return raw;
  }
  return null;
}

function parseErrorTitle(status: number): string {
  if (status === 429) {
    return "429 Too Many Requests";
  }
  if (status === 401) {
    return "401 Unauthorized — Invalid or Revoked Virtual Key";
  }
  if (status === 404) {
    return "404 Model Alias Not Found";
  }
  if (status >= 500) {
    return `${status} Upstream / Gateway Error`;
  }
  return `Request Failed (HTTP ${status})`;
}

export function PlaygroundConsole({
  initialAuthenticated,
  observabilityLinks,
}: PlaygroundConsoleProps) {
  const [authenticated, setAuthenticated] = React.useState(initialAuthenticated);
  const [policies, setPolicies] = React.useState<ModelAliasPolicyItem[]>([]);
  const [loadingPolicies, setLoadingPolicies] = React.useState(initialAuthenticated);
  const [policiesError, setPoliciesError] = React.useState<string | null>(null);

  const virtualKey = React.useSyncExternalStore(
    subscribeVirtualKeyStore,
    getVirtualKeySnapshot,
    getVirtualKeyServerSnapshot,
  );
  const [showVirtualKey, setShowVirtualKey] = React.useState(false);
  const [selectedAlias, setSelectedAlias] = React.useState("fast");
  const [temperature, setTemperature] = React.useState(0.7);
  const [streamEnabled, setStreamEnabled] = React.useState(true);
  const [simulatePrimary429, setSimulatePrimary429] = React.useState(false);
  const [mobileConfigOpen, setMobileConfigOpen] = React.useState(true);

  const [promptInput, setPromptInput] = React.useState("");
  const [messages, setMessages] = React.useState<PlaygroundMessage[]>([]);
  const [isSending, setIsSending] = React.useState(false);
  const [errorState, setErrorState] = React.useState<PlaygroundErrorState | null>(null);

  const virtualKeyInputRef = React.useRef<HTMLInputElement | null>(null);
  const messagesEndRef = React.useRef<HTMLDivElement | null>(null);
  const activeAbortRef = React.useRef<AbortController | null>(null);

  const handleVirtualKeyChange = React.useCallback((nextValue: string) => {
    try {
      if (nextValue.trim().length > 0) {
        window.sessionStorage.setItem(SESSION_VIRTUAL_KEY_STORAGE, nextValue);
      } else {
        window.sessionStorage.removeItem(SESSION_VIRTUAL_KEY_STORAGE);
      }
      window.dispatchEvent(new Event(VIRTUAL_KEY_EVENT));
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const handleUnauthorized = React.useCallback(() => {
    setAuthenticated(false);
    setPolicies([]);
    toast.error("Admin session expired or invalid. Please sign in again.");
  }, []);

  const applyPoliciesResult = React.useCallback(
    (result: PoliciesLoadResult) => {
      if (result.status === "unauthorized") {
        handleUnauthorized();
        return;
      }
      if (result.status === "error") {
        setPoliciesError(result.message);
        return;
      }
      setPoliciesError(null);
      setPolicies(result.policies);

      const active = result.policies.filter((p) => p.isActive);
      if (active.length > 0) {
        setSelectedAlias((prev) => {
          if (active.some((p) => p.alias === prev)) {
            return prev;
          }
          const fastPolicy = active.find((p) => p.alias === "fast");
          return fastPolicy ? fastPolicy.alias : active[0]!.alias;
        });
      }
    },
    [handleUnauthorized],
  );

  const fetchPolicies = React.useCallback(async () => {
    setLoadingPolicies(true);
    try {
      const result = await loadPoliciesFromAdminApi();
      applyPoliciesResult(result);
    } finally {
      setLoadingPolicies(false);
    }
  }, [applyPoliciesResult]);

  React.useEffect(() => {
    if (!authenticated) {
      return;
    }
    let cancelled = false;
    void loadPoliciesFromAdminApi().then((result) => {
      if (cancelled) {
        return;
      }
      applyPoliciesResult(result);
      setLoadingPolicies(false);
    });
    return () => {
      cancelled = true;
    };
  }, [authenticated, applyPoliciesResult]);

  React.useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  React.useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
    };
  }, []);

  const activePolicies = React.useMemo(
    () => policies.filter((p) => p.isActive),
    [policies],
  );

  const selectedPolicy = React.useMemo(
    () => activePolicies.find((p) => p.alias === selectedAlias) ?? null,
    [activePolicies, selectedAlias],
  );

  async function handleSignOut() {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    setAuthenticated(false);
    setPolicies([]);
  }

  function handleClearConversation() {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setIsSending(false);
    setMessages([]);
    setErrorState(null);
  }

  function handleStopStreaming() {
    activeAbortRef.current?.abort();
  }

  async function sendChatRequest(options: {
    promptText: string;
    overrideAlias?: string;
    overrideTemperature?: number;
    overrideStream?: boolean;
    overrideSimulate429?: boolean;
    clearDraft?: boolean;
  }) {
    const trimmedPrompt = options.promptText.trim();
    if (!trimmedPrompt || isSending) {
      return;
    }

    const trimmedKey = virtualKey.trim();
    if (!trimmedKey) {
      setErrorState({
        status: 401,
        title: "Virtual API Key Required",
        message:
          "Paste an active virtual API key (sk-gw-...) in the left Configuration panel before sending a request.",
      });
      virtualKeyInputRef.current?.focus();
      return;
    }

    const effectiveAlias = options.overrideAlias ?? selectedAlias;
    const effectiveTemperature = options.overrideTemperature ?? temperature;
    const effectiveStream = options.overrideStream ?? streamEnabled;
    const effectiveSimulate429 = options.overrideSimulate429 ?? simulatePrimary429;

    setErrorState(null);
    if (options.clearDraft) {
      setPromptInput("");
    }

    const userMessage: PlaygroundMessage = {
      id: createMessageId(),
      role: "user",
      content: trimmedPrompt,
      createdAt: new Date().toISOString(),
    };

    const conversationHistory = [...messages, userMessage].map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const assistantMessageId = createMessageId();
    const initialDebug: GatewayDebugMetadata = {
      modelAlias: effectiveAlias,
      provider: null,
      upstreamModel: null,
      fallbackCount: 0,
      cacheStatus: null,
      traceId: null,
      ttftMs: null,
      totalLatencyMs: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      estimatedCostUsd: null,
      stream: effectiveStream,
    };

    const placeholderAssistant: PlaygroundMessage = {
      id: assistantMessageId,
      role: "assistant",
      content: "",
      createdAt: new Date().toISOString(),
      isStreaming: effectiveStream,
      debug: initialDebug,
    };

    setMessages((prev) => [...prev, userMessage, placeholderAssistant]);
    setIsSending(true);

    const abortController = new AbortController();
    activeAbortRef.current = abortController;
    const startedAt = performance.now();

    const updateAssistant = (
      updater: (msg: PlaygroundMessage) => PlaygroundMessage,
    ) => {
      setMessages((prev) =>
        prev.map((msg) => (msg.id === assistantMessageId ? updater(msg) : msg)),
      );
    };

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${trimmedKey}`,
      };
      if (effectiveSimulate429) {
        headers["x-mock-status"] = "429";
        headers["x-mock-retry-after"] = "1";
      }

      const response = await fetch("/api/playground/chat", {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: effectiveAlias,
          messages: conversationHistory,
          temperature: effectiveTemperature,
          stream: effectiveStream,
        }),
        signal: abortController.signal,
      });

      const resolvedProvider = response.headers.get("x-gateway-provider");
      const fallbackCount = parseFallbackCount(
        response.headers.get("x-gateway-fallback-count"),
      );
      const cacheStatus = parseCacheHeader(response.headers.get("x-gateway-cache"));
      const traceId = response.headers.get("x-gateway-trace-id");
      const retryAfter = response.headers.get("retry-after");

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as {
          error?: { message?: string; code?: string };
        } | null;

        // Remove the empty assistant placeholder on error responses so the Alert stands out cleanly.
        setMessages((prev) => prev.filter((msg) => msg.id !== assistantMessageId));
        setErrorState({
          status: response.status,
          title: parseErrorTitle(response.status),
          message:
            errorBody?.error?.message ??
            `Gateway returned HTTP ${response.status} ${response.statusText}.`,
          code: errorBody?.error?.code ?? null,
          retryAfter,
          traceId,
        });
        return;
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      const isSse = effectiveStream && contentType.includes("text/event-stream") && response.body;

      if (isSse && response.body) {
        let recordedTtftMs: number | null = null;
        let streamedContent = "";
        let resolvedUpstreamModel: string | null = null;
        let finalUsage: {
          promptTokens: number;
          completionTokens: number;
          totalTokens: number;
        } | null = null;

        updateAssistant((msg) => ({
          ...msg,
          isStreaming: true,
          debug: {
            ...initialDebug,
            provider: resolvedProvider,
            fallbackCount,
            cacheStatus,
            traceId,
          },
        }));

        await consumeChatCompletionSseStream(response.body, {
          onModel: (model) => {
            resolvedUpstreamModel = model;
          },
          onDelta: (deltaContent, model) => {
            if (model) {
              resolvedUpstreamModel = model;
            }
            if (recordedTtftMs === null && deltaContent.length > 0) {
              recordedTtftMs = Math.max(0, performance.now() - startedAt);
            }
            streamedContent += deltaContent;
            updateAssistant((msg) => ({
              ...msg,
              content: streamedContent,
              isStreaming: true,
              debug: {
                ...(msg.debug ?? initialDebug),
                provider: resolvedProvider,
                upstreamModel: resolvedUpstreamModel,
                fallbackCount,
                cacheStatus,
                traceId,
                ttftMs: recordedTtftMs,
              },
            }));
          },
          onUsage: (usage, model) => {
            if (model) {
              resolvedUpstreamModel = model;
            }
            finalUsage = usage;
          },
        });

        const totalLatencyMs = Math.max(0, performance.now() - startedAt);
        const estimatedCostUsd = finalUsage
          ? calculateEstimatedCostUsd({
              provider: resolvedProvider,
              model: resolvedUpstreamModel,
              promptTokens: (finalUsage as { promptTokens: number }).promptTokens,
              completionTokens: (finalUsage as { completionTokens: number }).completionTokens,
            })
          : null;

        updateAssistant((msg) => ({
          ...msg,
          content: streamedContent || "(empty response)",
          isStreaming: false,
          debug: {
            modelAlias: effectiveAlias,
            provider: resolvedProvider,
            upstreamModel: resolvedUpstreamModel,
            fallbackCount,
            cacheStatus,
            traceId,
            ttftMs: recordedTtftMs,
            totalLatencyMs,
            promptTokens: finalUsage?.promptTokens ?? null,
            completionTokens: finalUsage?.completionTokens ?? null,
            totalTokens: finalUsage?.totalTokens ?? null,
            estimatedCostUsd,
            stream: true,
          },
        }));
      } else {
        const jsonBody = (await response.json()) as {
          model?: string;
          choices?: Array<{ message?: { content?: string | null } }>;
          usage?: unknown;
        };
        const totalLatencyMs = Math.max(0, performance.now() - startedAt);
        const content =
          jsonBody.choices?.[0]?.message?.content ?? "(empty response)";
        const upstreamModel =
          typeof jsonBody.model === "string" && jsonBody.model.trim().length > 0
            ? jsonBody.model.trim()
            : null;
        const usage = parseUsagePayload(jsonBody.usage);
        const estimatedCostUsd = usage
          ? calculateEstimatedCostUsd({
              provider: resolvedProvider,
              model: upstreamModel,
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
            })
          : null;

        updateAssistant((msg) => ({
          ...msg,
          content,
          isStreaming: false,
          debug: {
            modelAlias: effectiveAlias,
            provider: resolvedProvider,
            upstreamModel,
            fallbackCount,
            cacheStatus,
            traceId,
            ttftMs: null,
            totalLatencyMs,
            promptTokens: usage?.promptTokens ?? null,
            completionTokens: usage?.completionTokens ?? null,
            totalTokens: usage?.totalTokens ?? null,
            estimatedCostUsd,
            stream: false,
          },
        }));
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        const totalLatencyMs = Math.max(0, performance.now() - startedAt);
        updateAssistant((msg) => ({
          ...msg,
          content: msg.content || "(stream cancelled)",
          isStreaming: false,
          debug: {
            ...(msg.debug ?? initialDebug),
            totalLatencyMs,
          },
        }));
        return;
      }

      setMessages((prev) => prev.filter((msg) => msg.id !== assistantMessageId));
      setErrorState({
        status: 502,
        title: "Network / Proxy Error",
        message:
          err instanceof Error
            ? err.message
            : "Unexpected error communicating with the gateway proxy.",
      });
    } finally {
      if (activeAbortRef.current === abortController) {
        activeAbortRef.current = null;
      }
      setIsSending(false);
    }
  }

  function handlePresetCacheHit() {
    setTemperature(0);
    setSimulatePrimary429(false);
    void sendChatRequest({
      promptText: CACHE_PRESET_PROMPT,
      overrideTemperature: 0,
      overrideSimulate429: false,
    });
  }

  function handlePresetFailover() {
    setSimulatePrimary429(true);

    // If current alias has only 1 target, switch to a multi-target alias (preferring mock primary) if one exists.
    let targetAlias = selectedAlias;
    if (!selectedPolicy || selectedPolicy.targets.length < 2) {
      const multiTarget =
        activePolicies.find(
          (p) => p.targets.length >= 2 && p.targets[0]?.provider === "mock",
        ) ?? activePolicies.find((p) => p.targets.length >= 2);

      if (multiTarget) {
        targetAlias = multiTarget.alias;
        setSelectedAlias(multiTarget.alias);
        toast.info(`Switched model alias to '${multiTarget.alias}' for multi-provider failover.`);
      }
    }

    void sendChatRequest({
      promptText: FAILOVER_PRESET_PROMPT,
      overrideAlias: targetAlias,
      overrideSimulate429: true,
    });
  }

  function handlePromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendChatRequest({ promptText: promptInput, clearDraft: true });
    }
  }

  if (!authenticated) {
    return (
      <LoginGate
        onAuthenticated={() => {
          setAuthenticated(true);
        }}
      />
    );
  }

  const hasSingleTargetOnly =
    selectedPolicy !== null && selectedPolicy.targets.length < 2;

  return (
    <div className="min-h-svh bg-background text-foreground">
      <AdminHeader
        activeNav="playground"
        observabilityLinks={observabilityLinks}
        onSignOut={() => void handleSignOut()}
      />

      <main className="mx-auto flex max-w-7xl flex-col gap-4 px-6 py-6 lg:flex-row lg:items-start">
        {/* Left Config Panel (~300px, collapsible on mobile) */}
        <aside className="w-full shrink-0 lg:w-[310px]">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SlidersHorizontalIcon className="size-4 text-primary" />
                  <CardTitle className="text-sm">Configuration</CardTitle>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="lg:hidden"
                  onClick={() => setMobileConfigOpen((prev) => !prev)}
                  aria-expanded={mobileConfigOpen}
                >
                  {mobileConfigOpen ? (
                    <>
                      Hide
                      <ChevronUpIcon data-icon="inline-end" />
                    </>
                  ) : (
                    <>
                      Show
                      <ChevronDownIcon data-icon="inline-end" />
                    </>
                  )}
                </Button>
              </div>
              <CardDescription className="text-xs">
                Customer-POV request parameters &amp; fault injection.
              </CardDescription>
            </CardHeader>

            <CardContent
              className={
                mobileConfigOpen
                  ? "flex flex-col gap-5"
                  : "hidden flex-col gap-5 lg:flex"
              }
            >
              <FieldGroup className="gap-4">
                <Field>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel htmlFor="playground-virtual-key">
                      Virtual API Key
                    </FieldLabel>
                    <Link
                      href="/"
                      className="text-xs text-primary underline-offset-4 hover:underline"
                    >
                      Get a key ↗
                    </Link>
                  </div>
                  <InputGroup>
                    <InputGroupAddon align="inline-start">
                      <KeyRoundIcon />
                    </InputGroupAddon>
                    <InputGroupInput
                      ref={virtualKeyInputRef}
                      id="playground-virtual-key"
                      type={showVirtualKey ? "text" : "password"}
                      placeholder="sk-gw-..."
                      value={virtualKey}
                      onChange={(e) => handleVirtualKeyChange(e.target.value)}
                      autoComplete="off"
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        aria-label={
                          showVirtualKey ? "Hide virtual API key" : "Show virtual API key"
                        }
                        onClick={() => setShowVirtualKey((prev) => !prev)}
                      >
                        {showVirtualKey ? <EyeOffIcon /> : <EyeIcon />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                  <FieldDescription className="text-xs">
                    Stored in <code className="font-mono">sessionStorage</code>. Create keys on the{" "}
                    <Link href="/" className="text-primary underline-offset-4 hover:underline">
                      Virtual Keys page
                    </Link>
                    .
                  </FieldDescription>
                </Field>

                <Field>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel htmlFor="playground-model-alias">
                      Model Alias
                    </FieldLabel>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Reload model policies"
                      onClick={() => void fetchPolicies()}
                      disabled={loadingPolicies}
                    >
                      <RefreshCwIcon
                        className={loadingPolicies ? "animate-spin" : undefined}
                      />
                    </Button>
                  </div>
                  {loadingPolicies ? (
                    <Skeleton className="h-9 w-full" />
                  ) : (
                    <Select
                      value={selectedAlias}
                      onValueChange={setSelectedAlias}
                    >
                      <SelectTrigger id="playground-model-alias" className="w-full">
                        <SelectValue placeholder="Select model alias" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          {activePolicies.length > 0 ? (
                            activePolicies.map((policy) => (
                              <SelectItem key={policy.id} value={policy.alias}>
                                <span className="font-mono">{policy.alias}</span>
                              </SelectItem>
                            ))
                          ) : (
                            <>
                              <SelectItem value="fast">fast</SelectItem>
                              <SelectItem value="smart">smart</SelectItem>
                            </>
                          )}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  )}
                  {policiesError ? (
                    <FieldDescription className="text-xs text-destructive">
                      {policiesError}
                    </FieldDescription>
                  ) : selectedPolicy ? (
                    <div className="flex flex-wrap items-center gap-1 pt-1 text-[11px] text-muted-foreground">
                      <span>Chain:</span>
                      {selectedPolicy.targets.map((t, index) => (
                        <React.Fragment key={`${t.provider}-${t.model}-${index}`}>
                          {index > 0 ? (
                            <ArrowRightIcon className="size-3 text-muted-foreground/70" />
                          ) : null}
                          <Badge variant="outline" className="h-5 font-mono text-[10px]">
                            {t.provider}/{t.model}
                          </Badge>
                        </React.Fragment>
                      ))}
                    </div>
                  ) : null}
                </Field>

                <Field>
                  <div className="flex items-center justify-between">
                    <FieldLabel htmlFor="playground-temperature">
                      Temperature
                    </FieldLabel>
                    <Badge variant="secondary" className="font-mono text-xs">
                      {temperature.toFixed(1)}
                    </Badge>
                  </div>
                  <Slider
                    id="playground-temperature"
                    min={0}
                    max={1}
                    step={0.1}
                    value={[temperature]}
                    onValueChange={(vals) => {
                      const next = vals[0];
                      if (typeof next === "number") {
                        setTemperature(Math.round(next * 10) / 10);
                      }
                    }}
                    className="py-2"
                  />
                  <FieldDescription className="text-xs">
                    Set to <code className="font-mono">0.0</code> to test Redis exact-match caching.
                  </FieldDescription>
                </Field>

                <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
                  <div className="flex flex-col gap-0.5">
                    <label
                      htmlFor="playground-streaming-switch"
                      className="text-sm font-medium"
                    >
                      Streaming (SSE)
                    </label>
                    <span className="text-xs text-muted-foreground">
                      <code className="font-mono">stream: {String(streamEnabled)}</code>
                    </span>
                  </div>
                  <Switch
                    id="playground-streaming-switch"
                    checked={streamEnabled}
                    onCheckedChange={setStreamEnabled}
                  />
                </div>
              </FieldGroup>

              <Separator />

              {/* Chaos / Demo Controls */}
              <Card size="sm" className="border-amber-500/30 bg-amber-500/5">
                <CardHeader className="pb-2">
                  <div className="flex items-center gap-1.5">
                    <FlameIcon className="size-4 text-amber-600 dark:text-amber-400" />
                    <CardTitle className="text-xs uppercase tracking-wide">
                      Chaos / Demo Controls
                    </CardTitle>
                  </div>
                </CardHeader>
                <CardContent className="flex flex-col gap-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex flex-col gap-0.5">
                      <label
                        htmlFor="playground-simulate-429"
                        className="text-xs font-medium leading-snug"
                      >
                        Simulate Primary 429 Failure
                      </label>
                      <span className="text-[11px] leading-snug text-muted-foreground">
                        Injects <code className="font-mono">x-mock-status: 429</code> so the gateway fails over to the next provider.
                      </span>
                    </div>
                    <Switch
                      id="playground-simulate-429"
                      checked={simulatePrimary429}
                      onCheckedChange={setSimulatePrimary429}
                    />
                  </div>
                  {simulatePrimary429 && hasSingleTargetOnly ? (
                    <p className="text-[11px] leading-snug text-amber-700 dark:text-amber-300">
                      Alias <code className="font-mono">{selectedAlias}</code> has only 1 target. Add a fallback target on the{" "}
                      <Link href="/" className="underline underline-offset-2">
                        Routing Policies
                      </Link>{" "}
                      tab to see failover succeed.
                    </p>
                  ) : null}
                </CardContent>
              </Card>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleClearConversation}
                disabled={messages.length === 0 && !errorState && !isSending}
              >
                <Trash2Icon data-icon="inline-start" />
                Clear Conversation
              </Button>
            </CardContent>
          </Card>
        </aside>

        {/* Main Chat Panel */}
        <section className="flex min-w-0 flex-1 flex-col">
          <Card className="flex h-[calc(100svh-10.5rem)] min-h-[540px] flex-col overflow-hidden">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b pb-3">
              <div className="flex flex-col gap-0.5">
                <div className="flex items-center gap-2">
                  <SparklesIcon className="size-4 text-primary" />
                  <CardTitle className="text-sm">Live Gateway Playground</CardTitle>
                  <Badge variant="outline" className="font-mono text-[11px]">
                    {selectedAlias}
                  </Badge>
                </div>
                <CardDescription className="text-xs">
                  Inspect per-response routing, cache HIT/MISS, TTFT, cost, and Jaeger traces in real time.
                </CardDescription>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handlePresetCacheHit}
                  disabled={isSending}
                >
                  <ZapIcon data-icon="inline-start" className="text-emerald-600 dark:text-emerald-400" />
                  Test Cache Hit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handlePresetFailover}
                  disabled={isSending}
                >
                  <RefreshCwIcon data-icon="inline-start" className="text-amber-600 dark:text-amber-400" />
                  Test Live Failover
                </Button>
              </div>
            </CardHeader>

            {/* Message Stream Area */}
            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-4 p-4">
                {errorState ? (
                  <Alert variant="destructive" data-testid="playground-error-alert">
                    <AlertCircleIcon />
                    <AlertTitle className="flex flex-wrap items-center gap-2">
                      <span>{errorState.title}</span>
                      {errorState.retryAfter ? (
                        <Badge
                          variant="outline"
                          className="border-destructive/40 bg-destructive/10 font-mono text-xs text-destructive"
                        >
                          Retry-After: {errorState.retryAfter}s
                        </Badge>
                      ) : null}
                      {errorState.code ? (
                        <Badge variant="outline" className="font-mono text-[11px]">
                          {errorState.code}
                        </Badge>
                      ) : null}
                    </AlertTitle>
                    <AlertDescription className="flex flex-col gap-1.5">
                      <span>{errorState.message}</span>
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        {errorState.status === 401 ? (
                          <Link
                            href="/"
                            className="font-medium underline underline-offset-4"
                          >
                            Manage Virtual Keys →
                          </Link>
                        ) : null}
                        {errorState.traceId ? (
                          <a
                            href={`${observabilityLinks.jaegerUrl.replace(/\/+$/, "")}/trace/${encodeURIComponent(errorState.traceId)}`}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono underline underline-offset-4"
                          >
                            Trace: {errorState.traceId.slice(0, 8)}... ↗
                          </a>
                        ) : null}
                      </div>
                    </AlertDescription>
                  </Alert>
                ) : null}

                {messages.length === 0 ? (
                  <div className="flex min-h-[300px] flex-col items-center justify-center gap-4 rounded-lg border border-dashed p-8 text-center">
                    <div className="flex flex-col gap-1.5">
                      <h2 className="text-sm font-semibold">
                        Send a prompt through the LLM Gateway
                      </h2>
                      <p className="max-w-md text-xs text-muted-foreground">
                        Paste a virtual API key (<code className="font-mono">sk-gw-...</code>) on the left, then send a message or run a one-click demo scenario below.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={handlePresetCacheHit}
                        disabled={isSending}
                      >
                        ⚡ Test Cache Hit
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={handlePresetFailover}
                        disabled={isSending}
                      >
                        🔄 Test Live Failover
                      </Button>
                    </div>
                  </div>
                ) : (
                  messages.map((message) =>
                    message.role === "user" ? (
                      <div
                        key={message.id}
                        className="flex justify-end"
                      >
                        <div className="max-w-[82%] rounded-xl bg-primary px-4 py-2.5 text-sm text-primary-foreground shadow-xs">
                          <p className="whitespace-pre-wrap break-words">
                            {message.content}
                          </p>
                        </div>
                      </div>
                    ) : (
                      <div
                        key={message.id}
                        className="flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs"
                      >
                        <div className="px-4 py-3 text-sm leading-relaxed">
                          {message.content ? (
                            <p className="whitespace-pre-wrap break-words">
                              {message.content}
                              {message.isStreaming ? (
                                <span
                                  aria-label="Streaming token"
                                  className="ml-0.5 inline-block h-4 w-1.5 animate-pulse bg-primary align-text-bottom"
                                />
                              ) : null}
                            </p>
                          ) : (
                            <div className="flex items-center gap-2 text-xs text-muted-foreground">
                              <Spinner />
                              <span>Waiting for first token…</span>
                            </div>
                          )}
                        </div>
                        {message.debug ? (
                          <GatewayDebugBar
                            debug={message.debug}
                            jaegerUrl={observabilityLinks.jaegerUrl}
                            isStreaming={message.isStreaming}
                          />
                        ) : null}
                      </div>
                    ),
                  )
                )}
                <div ref={messagesEndRef} />
              </div>
            </ScrollArea>

            {/* Input Footer */}
            <div className="border-t bg-card p-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendChatRequest({
                    promptText: promptInput,
                    clearDraft: true,
                  });
                }}
                className="flex items-end gap-2"
              >
                <Textarea
                  value={promptInput}
                  onChange={(e) => setPromptInput(e.target.value)}
                  onKeyDown={handlePromptKeyDown}
                  placeholder="Ask anything… (Enter to send, Shift+Enter for newline)"
                  rows={2}
                  disabled={isSending}
                  className="min-h-[56px] max-h-36 resize-none"
                />
                {isSending ? (
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={handleStopStreaming}
                    className="h-10 shrink-0"
                  >
                    <SquareIcon data-icon="inline-start" />
                    Stop
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    disabled={promptInput.trim().length === 0}
                    className="h-10 shrink-0"
                  >
                    <SendIcon data-icon="inline-start" />
                    Send
                  </Button>
                )}
              </form>
            </div>
          </Card>
        </section>
      </main>
    </div>
  );
}
