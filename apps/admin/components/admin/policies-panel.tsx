"use client";

import * as React from "react";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  GitForkIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  AliasTargetItem,
  ModelAliasPolicyItem,
  ProviderStatusItem,
} from "@/lib/types";

interface PoliciesPanelProps {
  policies: ModelAliasPolicyItem[];
  providers: ProviderStatusItem[];
  isLoading: boolean;
  onRefresh: () => Promise<void>;
  onUnauthorized: () => void;
}

const DEFAULT_MODEL_SUGGESTIONS: Record<string, string> = {
  mock: "mock-fast",
  openai: "gpt-4o-mini",
  gemini: "gemini-2.0-flash",
};

function circuitStateBadgeVariant(
  state: "closed" | "open" | "half_open" | undefined,
): "secondary" | "destructive" | "outline" {
  if (state === "open") {
    return "destructive";
  }
  if (state === "half_open") {
    return "outline";
  }
  return "secondary";
}

export function PoliciesPanel({
  policies,
  providers,
  isLoading,
  onRefresh,
  onUnauthorized,
}: PoliciesPanelProps) {
  const availableProviders = React.useMemo(() => {
    const names = providers.map((p) => p.name);
    return names.length > 0 ? names : ["mock", "openai", "gemini"];
  }, [providers]);

  const [resettingProvider, setResettingProvider] = React.useState<string | null>(null);

  // Create / Edit Dialog state
  const [dialogMode, setDialogMode] = React.useState<"create" | "edit" | null>(null);
  const [editingAlias, setEditingAlias] = React.useState<string>("");
  const [formAlias, setFormAlias] = React.useState("");
  const [formDescription, setFormDescription] = React.useState("");
  const [formTtftTimeoutMs, setFormTtftTimeoutMs] = React.useState("5000");
  const [formIsActive, setFormIsActive] = React.useState(true);
  const [formTargets, setFormTargets] = React.useState<AliasTargetItem[]>([
    { provider: "mock", model: "mock-fast" },
  ]);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  // Delete confirmation state
  const [deletingPolicy, setDeletingPolicy] = React.useState<ModelAliasPolicyItem | null>(null);
  const [deleting, setDeleting] = React.useState(false);

  function openCreateDialog() {
    const defaultProvider = availableProviders[0] ?? "mock";
    setDialogMode("create");
    setEditingAlias("");
    setFormAlias("");
    setFormDescription("");
    setFormTtftTimeoutMs("5000");
    setFormIsActive(true);
    setFormTargets([
      {
        provider: defaultProvider,
        model: DEFAULT_MODEL_SUGGESTIONS[defaultProvider] ?? "",
      },
    ]);
    setFormError(null);
  }

  function openEditDialog(policy: ModelAliasPolicyItem) {
    setDialogMode("edit");
    setEditingAlias(policy.alias);
    setFormAlias(policy.alias);
    setFormDescription(policy.description ?? "");
    setFormTtftTimeoutMs(String(policy.ttftTimeoutMs));
    setFormIsActive(policy.isActive);
    setFormTargets(
      policy.targets.length > 0
        ? policy.targets.map((t) => ({ ...t }))
        : [{ provider: availableProviders[0] ?? "mock", model: "mock-fast" }],
    );
    setFormError(null);
  }

  function handleTargetChange(index: number, patch: Partial<AliasTargetItem>) {
    setFormTargets((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    );
  }

  function handleAddTarget() {
    const fallbackProvider =
      availableProviders[formTargets.length % availableProviders.length] ?? "mock";
    setFormTargets((prev) => [
      ...prev,
      {
        provider: fallbackProvider,
        model: DEFAULT_MODEL_SUGGESTIONS[fallbackProvider] ?? "",
      },
    ]);
  }

  function handleRemoveTarget(index: number) {
    setFormTargets((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== index)));
  }

  function handleMoveTarget(index: number, direction: -1 | 1) {
    const nextIndex = index + direction;
    setFormTargets((prev) => {
      if (nextIndex < 0 || nextIndex >= prev.length) {
        return prev;
      }
      const copy = [...prev];
      const current = copy[index];
      const swap = copy[nextIndex];
      if (!current || !swap) {
        return prev;
      }
      copy[index] = swap;
      copy[nextIndex] = current;
      return copy;
    });
  }

  async function handleSavePolicy(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const alias = formAlias.trim();
    if (dialogMode === "create" && (!alias || /\s/.test(alias))) {
      setFormError("Alias must be a non-empty identifier without spaces (e.g. 'fast').");
      return;
    }

    const ttft = Number.parseInt(formTtftTimeoutMs.trim(), 10);
    if (!Number.isInteger(ttft) || ttft < 1) {
      setFormError("TTFT Timeout must be a positive integer in milliseconds.");
      return;
    }

    const cleanedTargets = formTargets.map((t) => ({
      provider: t.provider.trim(),
      model: t.model.trim(),
    }));

    if (
      cleanedTargets.length === 0 ||
      cleanedTargets.some((t) => !t.provider || !t.model)
    ) {
      setFormError("Every routing target requires both a provider and a model name.");
      return;
    }

    setFormError(null);
    setSaving(true);

    try {
      const url =
        dialogMode === "create"
          ? "/api/admin/policies"
          : `/api/admin/policies/${encodeURIComponent(editingAlias)}`;
      const method = dialogMode === "create" ? "POST" : "PATCH";

      const payload =
        dialogMode === "create"
          ? {
              alias,
              targets: cleanedTargets,
              ttftTimeoutMs: ttft,
              isActive: formIsActive,
              description: formDescription.trim() || null,
            }
          : {
              targets: cleanedTargets,
              ttftTimeoutMs: ttft,
              isActive: formIsActive,
              description: formDescription.trim() || null,
            };

      const response = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        setFormError(data?.error?.message ?? "Failed to save routing policy.");
        return;
      }

      toast.success(
        dialogMode === "create"
          ? `Created policy "${alias}".`
          : `Updated policy "${editingAlias}".`,
      );
      setDialogMode(null);
      await onRefresh();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Failed to save routing policy.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteConfirm() {
    if (!deletingPolicy) {
      return;
    }
    setDeleting(true);
    try {
      const response = await fetch(
        `/api/admin/policies/${encodeURIComponent(deletingPolicy.alias)}`,
        { method: "DELETE" },
      );

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        toast.error(data?.error?.message ?? "Failed to delete policy.");
        return;
      }

      toast.success(`Deleted policy "${deletingPolicy.alias}".`);
      setDeletingPolicy(null);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete policy.");
    } finally {
      setDeleting(false);
    }
  }

  async function handleResetCircuitBreaker(provider: string) {
    setResettingProvider(provider);
    try {
      const response = await fetch(
        `/api/admin/providers/${encodeURIComponent(provider)}/reset`,
        { method: "POST" },
      );
      if (response.status === 401) {
        onUnauthorized();
        return;
      }
      if (!response.ok) {
        toast.error(`Failed to reset circuit breaker for ${provider}.`);
        return;
      }
      toast.success(`Reset circuit breaker for "${provider}".`);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to reset circuit breaker.");
    } finally {
      setResettingProvider(null);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {/* Provider Circuit Breaker & Configuration Strip */}
      <Card>
        <CardHeader>
          <CardTitle>Upstream Providers &amp; Circuit Breakers</CardTitle>
          <CardDescription>
            Live provider registration status and per-provider circuit breaker states.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              {providers.map((provider) => {
                const breaker = provider.circuitBreaker;
                const state = breaker?.state ?? "closed";
                return (
                  <div
                    key={provider.name}
                    className="flex flex-col justify-between gap-3 rounded-lg border p-4"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-medium">{provider.name}</span>
                      <div className="flex items-center gap-1.5">
                        <Badge variant={provider.configured ? "secondary" : "outline"}>
                          {provider.configured ? "configured" : "no API key"}
                        </Badge>
                        <Badge variant={circuitStateBadgeVariant(state)}>
                          {state}
                        </Badge>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>
                        Failures: {breaker?.failedRequests ?? 0}/{breaker?.totalRequests ?? 0}
                        {breaker && breaker.cooldownRemainingMs > 0
                          ? ` (${Math.ceil(breaker.cooldownRemainingMs / 1000)}s cooldown)`
                          : ""}
                      </span>
                      {state !== "closed" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={resettingProvider === provider.name}
                          onClick={() => void handleResetCircuitBreaker(provider.name)}
                        >
                          {resettingProvider === provider.name ? (
                            <Spinner data-icon="inline-start" />
                          ) : (
                            <RotateCcwIcon data-icon="inline-start" />
                          )}
                          Reset
                        </Button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Model Alias Routing & Fallback Policies */}
      <Card>
        <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <CardTitle>Model Alias Routing &amp; Fallback Policies</CardTitle>
            <CardDescription>
              Configure logical model aliases (<code className="font-mono text-xs">fast</code>,{" "}
              <code className="font-mono text-xs">smart</code>) and their ordered failover provider chains.
            </CardDescription>
          </div>
          <Button onClick={openCreateDialog}>
            <PlusIcon data-icon="inline-start" />
            New Policy
          </Button>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : policies.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <GitForkIcon />
                </EmptyMedia>
                <EmptyTitle>No routing policies configured</EmptyTitle>
                <EmptyDescription>
                  Create a logical model alias with an ordered list of upstream provider targets.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button onClick={openCreateDialog}>
                  <PlusIcon data-icon="inline-start" />
                  Create Policy
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Alias</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>TTFT Timeout</TableHead>
                  <TableHead>Ordered Fallback Chain</TableHead>
                  <TableHead>Description</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {policies.map((policy) => (
                  <TableRow key={policy.id}>
                    <TableCell className="font-mono font-medium">{policy.alias}</TableCell>
                    <TableCell>
                      <Badge variant={policy.isActive ? "secondary" : "outline"}>
                        {policy.isActive ? "active" : "inactive"}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {policy.ttftTimeoutMs.toLocaleString()} ms
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {policy.targets.map((target, idx) => (
                          <React.Fragment key={`${policy.id}-${idx}-${target.provider}-${target.model}`}>
                            {idx > 0 ? (
                              <ArrowRightIcon className="size-3.5 text-muted-foreground" />
                            ) : null}
                            <Badge variant={idx === 0 ? "default" : "outline"} className="font-mono">
                              {idx + 1}. {target.provider}/{target.model}
                            </Badge>
                          </React.Fragment>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-56 truncate text-xs text-muted-foreground" title={policy.description ?? undefined}>
                      {policy.description ?? "—"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openEditDialog(policy)}
                        >
                          <PencilIcon data-icon="inline-start" />
                          Edit
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setDeletingPolicy(policy)}
                          aria-label={`Delete policy ${policy.alias}`}
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* Create / Edit Routing Policy Dialog */}
      <Dialog
        open={dialogMode !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDialogMode(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-xl">
          <form onSubmit={handleSavePolicy}>
            <DialogHeader>
              <DialogTitle>
                {dialogMode === "create"
                  ? "Create Routing & Fallback Policy"
                  : `Edit Policy: ${editingAlias}`}
              </DialogTitle>
              <DialogDescription>
                Define the logical alias, TTFT failover threshold, and ordered upstream targets.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4 py-4">
              {formError ? (
                <Alert variant="destructive">
                  <AlertTitle>Invalid policy</AlertTitle>
                  <AlertDescription>{formError}</AlertDescription>
                </Alert>
              ) : null}

              <FieldGroup>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="policy-alias">Model Alias</FieldLabel>
                    <Input
                      id="policy-alias"
                      value={formAlias}
                      onChange={(e) => setFormAlias(e.target.value)}
                      placeholder="e.g. fast"
                      disabled={dialogMode === "edit" || saving}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="policy-ttft">TTFT Timeout (ms)</FieldLabel>
                    <Input
                      id="policy-ttft"
                      type="number"
                      min={1}
                      step={1}
                      value={formTtftTimeoutMs}
                      onChange={(e) => setFormTtftTimeoutMs(e.target.value)}
                      disabled={saving}
                      required
                    />
                  </Field>
                </div>

                <Field>
                  <FieldLabel htmlFor="policy-description">Description</FieldLabel>
                  <Input
                    id="policy-description"
                    value={formDescription}
                    onChange={(e) => setFormDescription(e.target.value)}
                    placeholder="Optional routing policy notes"
                    disabled={saving}
                  />
                </Field>

                <Field orientation="horizontal">
                  <Switch
                    id="policy-active"
                    checked={formIsActive}
                    onCheckedChange={setFormIsActive}
                    disabled={saving}
                  />
                  <FieldLabel htmlFor="policy-active">
                    Policy Active (serves /v1/chat/completions traffic)
                  </FieldLabel>
                </Field>

                <Field>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel>Ordered Fallback Chain</FieldLabel>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleAddTarget}
                      disabled={saving}
                    >
                      <PlusIcon data-icon="inline-start" />
                      Add Target
                    </Button>
                  </div>
                  <FieldDescription>
                    Target #1 is primary; subsequent targets are attempted in order on timeout, 5xx, 429, or open circuit.
                  </FieldDescription>
                  <div className="flex flex-col gap-2 pt-1">
                    {formTargets.map((target, index) => (
                      <div
                        key={`target-row-${index}`}
                        className="flex flex-wrap items-center gap-2 rounded-lg border p-2"
                      >
                        <Badge variant={index === 0 ? "default" : "outline"}>
                          #{index + 1}
                        </Badge>
                        <Select
                          value={target.provider}
                          onValueChange={(value) => handleTargetChange(index, { provider: value })}
                          disabled={saving}
                        >
                          <SelectTrigger className="w-32" aria-label={`Provider for target ${index + 1}`}>
                            <SelectValue placeholder="Provider" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectGroup>
                              {availableProviders.map((providerName) => (
                                <SelectItem key={providerName} value={providerName}>
                                  {providerName}
                                </SelectItem>
                              ))}
                            </SelectGroup>
                          </SelectContent>
                        </Select>
                        <Input
                          className="min-w-40 flex-1 font-mono text-xs"
                          value={target.model}
                          onChange={(e) => handleTargetChange(index, { model: e.target.value })}
                          placeholder="Model ID (e.g. gpt-4o-mini)"
                          aria-label={`Model for target ${index + 1}`}
                          disabled={saving}
                          required
                        />
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving || index === 0}
                            onClick={() => handleMoveTarget(index, -1)}
                            aria-label="Move target up"
                          >
                            <ArrowUpIcon />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving || index === formTargets.length - 1}
                            onClick={() => handleMoveTarget(index, 1)}
                            aria-label="Move target down"
                          >
                            <ArrowDownIcon />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            disabled={saving || formTargets.length <= 1}
                            onClick={() => handleRemoveTarget(index)}
                            aria-label="Remove target"
                          >
                            <Trash2Icon />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </Field>
              </FieldGroup>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setDialogMode(null)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? <Spinner data-icon="inline-start" /> : null}
                {saving
                  ? "Saving..."
                  : dialogMode === "create"
                    ? "Create Policy"
                    : "Save Policy"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Policy AlertDialog */}
      <AlertDialog
        open={deletingPolicy !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingPolicy(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Policy &ldquo;{deletingPolicy?.alias}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              Deleting this model alias removes its routing configuration. Requests specifying{" "}
              <code className="font-mono text-xs">model: &quot;{deletingPolicy?.alias}&quot;</code>{" "}
              will return <code className="font-mono text-xs">404 model_not_found</code>. You can
              deactivate a policy via Edit instead if you want to keep it for later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                void handleDeleteConfirm();
              }}
              disabled={deleting}
            >
              {deleting ? <Spinner data-icon="inline-start" /> : null}
              {deleting ? "Deleting..." : "Delete Policy"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
