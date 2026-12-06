"use client";

import * as React from "react";
import {
  BanIcon,
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  TriangleAlertIcon,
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
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { VirtualKeyItem } from "@/lib/types";

interface VirtualKeysPanelProps {
  keys: VirtualKeyItem[];
  isLoading: boolean;
  onRefresh: () => Promise<void>;
  onUnauthorized: () => void;
}

function formatLimitPair(used: number | undefined, limit: number | null, suffix = ""): string {
  const usedLabel = used !== undefined ? String(used) : "0";
  if (limit === null) {
    return `${usedLabel} / ∞${suffix}`;
  }
  return `${usedLabel} / ${limit.toLocaleString()}${suffix}`;
}

function formatUsdPair(used: number | undefined, limit: string | null): string {
  const spent = used !== undefined ? used.toFixed(4) : "0.0000";
  if (limit === null) {
    return `$${spent} / ∞`;
  }
  const numericLimit = Number(limit);
  const limitStr = Number.isFinite(numericLimit) ? numericLimit.toFixed(2) : limit;
  return `$${spent} / $${limitStr}`;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function parseOptionalIntInput(raw: string): { ok: true; value: number | null } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: "Must be a positive whole number." };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return { ok: false, message: "Must be at least 1." };
  }
  return { ok: true, value: parsed };
}

function parseOptionalUsdInput(raw: string): { ok: true; value: string | null } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) {
    return { ok: false, message: "Must be a non-negative decimal (up to 6 decimal places)." };
  }
  return { ok: true, value: trimmed };
}

export function VirtualKeysPanel({
  keys,
  isLoading,
  onRefresh,
  onUnauthorized,
}: VirtualKeysPanelProps) {
  const [statusFilter, setStatusFilter] = React.useState<"all" | "active" | "revoked">("all");

  // Create key dialog state
  const [createOpen, setCreateOpen] = React.useState(false);
  const [createName, setCreateName] = React.useState("");
  const [createRpm, setCreateRpm] = React.useState("");
  const [createTpm, setCreateTpm] = React.useState("");
  const [createUsd, setCreateUsd] = React.useState("");
  const [createError, setCreateError] = React.useState<string | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [revealedRawKey, setRevealedRawKey] = React.useState<string | null>(null);
  const [copiedKey, setCopiedKey] = React.useState(false);

  // Edit key dialog state
  const [editingKey, setEditingKey] = React.useState<VirtualKeyItem | null>(null);
  const [editName, setEditName] = React.useState("");
  const [editRpm, setEditRpm] = React.useState("");
  const [editTpm, setEditTpm] = React.useState("");
  const [editUsd, setEditUsd] = React.useState("");
  const [editError, setEditError] = React.useState<string | null>(null);
  const [savingEdit, setSavingEdit] = React.useState(false);

  // Revoke confirmation state
  const [revokingKey, setRevokingKey] = React.useState<VirtualKeyItem | null>(null);
  const [revoking, setRevoking] = React.useState(false);

  const filteredKeys = React.useMemo(() => {
    if (statusFilter === "all") {
      return keys;
    }
    return keys.filter((item) => item.status === statusFilter);
  }, [keys, statusFilter]);

  function openCreateDialog() {
    setCreateName("");
    setCreateRpm("");
    setCreateTpm("");
    setCreateUsd("");
    setCreateError(null);
    setRevealedRawKey(null);
    setCopiedKey(false);
    setCreateOpen(true);
  }

  function openEditDialog(key: VirtualKeyItem) {
    setEditingKey(key);
    setEditName(key.name);
    setEditRpm(key.rpmLimit !== null ? String(key.rpmLimit) : "");
    setEditTpm(key.tpmLimit !== null ? String(key.tpmLimit) : "");
    setEditUsd(key.usdBudgetLimit !== null ? String(Number(key.usdBudgetLimit)) : "");
    setEditError(null);
  }

  async function handleCopyRawKey() {
    if (!revealedRawKey) {
      return;
    }
    try {
      await navigator.clipboard.writeText(revealedRawKey);
      setCopiedKey(true);
      toast.success("Copied virtual key to clipboard.");
      setTimeout(() => setCopiedKey(false), 2000);
    } catch {
      toast.error("Failed to copy to clipboard. Copy the key manually.");
    }
  }

  async function handleCreateSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = createName.trim();
    if (!trimmedName) {
      setCreateError("Key name is required.");
      return;
    }

    const rpm = parseOptionalIntInput(createRpm);
    if (!rpm.ok) {
      setCreateError(`RPM Limit: ${rpm.message}`);
      return;
    }
    const tpm = parseOptionalIntInput(createTpm);
    if (!tpm.ok) {
      setCreateError(`TPM Limit: ${tpm.message}`);
      return;
    }
    const usd = parseOptionalUsdInput(createUsd);
    if (!usd.ok) {
      setCreateError(`USD Budget: ${usd.message}`);
      return;
    }

    setCreateError(null);
    setCreating(true);

    try {
      const response = await fetch("/api/admin/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: trimmedName,
          rpmLimit: rpm.value,
          tpmLimit: tpm.value,
          usdBudgetLimit: usd.value,
        }),
      });

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const data = (await response.json().catch(() => null)) as {
        rawKey?: string;
        error?: { message?: string };
      } | null;

      if (!response.ok || !data?.rawKey) {
        setCreateError(data?.error?.message ?? "Failed to create virtual key.");
        return;
      }

      setRevealedRawKey(data.rawKey);
      toast.success(`Created virtual key "${trimmedName}".`);
      await onRefresh();
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Failed to create virtual key.");
    } finally {
      setCreating(false);
    }
  }

  async function handleEditSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editingKey) {
      return;
    }

    const trimmedName = editName.trim();
    if (!trimmedName) {
      setEditError("Key name cannot be empty.");
      return;
    }

    const rpm = parseOptionalIntInput(editRpm);
    if (!rpm.ok) {
      setEditError(`RPM Limit: ${rpm.message}`);
      return;
    }
    const tpm = parseOptionalIntInput(editTpm);
    if (!tpm.ok) {
      setEditError(`TPM Limit: ${tpm.message}`);
      return;
    }
    const usd = parseOptionalUsdInput(editUsd);
    if (!usd.ok) {
      setEditError(`USD Budget: ${usd.message}`);
      return;
    }

    setEditError(null);
    setSavingEdit(true);

    try {
      const response = await fetch(`/api/admin/keys/${editingKey.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: trimmedName,
          rpmLimit: rpm.value,
          tpmLimit: tpm.value,
          usdBudgetLimit: usd.value,
        }),
      });

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        setEditError(data?.error?.message ?? "Failed to update virtual key.");
        return;
      }

      toast.success(`Updated budgets for "${trimmedName}".`);
      setEditingKey(null);
      await onRefresh();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : "Failed to update virtual key.");
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleRevokeConfirm() {
    if (!revokingKey) {
      return;
    }

    setRevoking(true);
    try {
      const response = await fetch(`/api/admin/keys/${revokingKey.id}/revoke`, {
        method: "POST",
      });

      if (response.status === 401) {
        onUnauthorized();
        return;
      }

      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        toast.error(data?.error?.message ?? "Failed to revoke virtual key.");
        return;
      }

      toast.success(`Revoked virtual key "${revokingKey.name}".`);
      setRevokingKey(null);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke virtual key.");
    } finally {
      setRevoking(false);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-1">
            <CardTitle>Virtual API Keys</CardTitle>
            <CardDescription>
              Issue keys with per-key RPM, TPM, and cumulative USD budgets. Raw keys are only shown once on creation.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={statusFilter}
              onValueChange={(value) => setStatusFilter(value as "all" | "active" | "revoked")}
            >
              <SelectTrigger className="w-36" aria-label="Filter keys by status">
                <SelectValue placeholder="Filter status" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="active">Active only</SelectItem>
                  <SelectItem value="revoked">Revoked only</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>
            <Button onClick={openCreateDialog}>
              <PlusIcon data-icon="inline-start" />
              Create Key
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : filteredKeys.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <KeyRoundIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {keys.length === 0 ? "No virtual keys yet" : "No matching virtual keys"}
                </EmptyTitle>
                <EmptyDescription>
                  {keys.length === 0
                    ? "Create your first virtual key to authenticate /v1/chat/completions requests."
                    : "Try switching the status filter to view other keys."}
                </EmptyDescription>
              </EmptyHeader>
              {keys.length === 0 ? (
                <EmptyContent>
                  <Button onClick={openCreateDialog}>
                    <PlusIcon data-icon="inline-start" />
                    Create Virtual Key
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Key Prefix</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>RPM (Used / Limit)</TableHead>
                  <TableHead>TPM (Used / Limit)</TableHead>
                  <TableHead>USD Budget</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredKeys.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell className="font-medium max-w-44 truncate" title={item.name}>
                      {item.name}
                    </TableCell>
                    <TableCell>
                      <code className="font-mono text-xs text-muted-foreground">
                        {item.maskedKey}
                      </code>
                    </TableCell>
                    <TableCell>
                      <Badge variant={item.status === "active" ? "secondary" : "destructive"}>
                        {item.status}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {formatLimitPair(item.usage?.rpm, item.rpmLimit)}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {formatLimitPair(item.usage?.tpm, item.tpmLimit)}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {formatUsdPair(item.usage?.usdSpent, item.usdBudgetLimit)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatDate(item.createdAt)}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openEditDialog(item)}
                        >
                          <PencilIcon data-icon="inline-start" />
                          Limits
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={item.status === "revoked"}
                          onClick={() => setRevokingKey(item)}
                        >
                          <BanIcon data-icon="inline-start" />
                          Revoke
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

      {/* Create Key & One-time Raw Key Reveal Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          {revealedRawKey ? (
            <>
              <DialogHeader>
                <DialogTitle>Save Your New Virtual Key</DialogTitle>
                <DialogDescription>
                  Copy this secret key now. Only its salted HMAC hash and prefix are stored by the Gateway.
                </DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-4">
                <Alert>
                  <TriangleAlertIcon />
                  <AlertTitle>Shown only once</AlertTitle>
                  <AlertDescription>
                    After you close this dialog, you will no longer be able to retrieve the raw key.
                  </AlertDescription>
                </Alert>
                <Field>
                  <FieldLabel htmlFor="revealed-raw-key">Virtual API Key</FieldLabel>
                  <InputGroup>
                    <InputGroupInput
                      id="revealed-raw-key"
                      readOnly
                      value={revealedRawKey}
                      className="font-mono text-xs"
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="xs"
                        onClick={handleCopyRawKey}
                        aria-label="Copy virtual key"
                      >
                        {copiedKey ? <CheckIcon /> : <CopyIcon />}
                        {copiedKey ? "Copied" : "Copy"}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </Field>
              </div>
              <DialogFooter>
                <Button onClick={() => setCreateOpen(false)}>Done</Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={handleCreateSubmit}>
              <DialogHeader>
                <DialogTitle>Create Virtual Key</DialogTitle>
                <DialogDescription>
                  Configure optional rate limits and cumulative USD spend cap. Leave limits blank for unlimited.
                </DialogDescription>
              </DialogHeader>
              <div className="flex flex-col gap-4 py-4">
                {createError ? (
                  <Alert variant="destructive">
                    <AlertTitle>Invalid input</AlertTitle>
                    <AlertDescription>{createError}</AlertDescription>
                  </Alert>
                ) : null}
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor="create-key-name">Key Name</FieldLabel>
                    <Input
                      id="create-key-name"
                      placeholder="e.g. production-backend"
                      value={createName}
                      onChange={(e) => setCreateName(e.target.value)}
                      disabled={creating}
                      required
                    />
                  </Field>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <Field>
                      <FieldLabel htmlFor="create-key-rpm">RPM Limit</FieldLabel>
                      <Input
                        id="create-key-rpm"
                        type="number"
                        min={1}
                        step={1}
                        placeholder="Unlimited"
                        value={createRpm}
                        onChange={(e) => setCreateRpm(e.target.value)}
                        disabled={creating}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="create-key-tpm">TPM Limit</FieldLabel>
                      <Input
                        id="create-key-tpm"
                        type="number"
                        min={1}
                        step={1}
                        placeholder="Unlimited"
                        value={createTpm}
                        onChange={(e) => setCreateTpm(e.target.value)}
                        disabled={creating}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="create-key-usd">USD Budget</FieldLabel>
                      <Input
                        id="create-key-usd"
                        type="text"
                        inputMode="decimal"
                        placeholder="Unlimited"
                        value={createUsd}
                        onChange={(e) => setCreateUsd(e.target.value)}
                        disabled={creating}
                      />
                    </Field>
                  </div>
                </FieldGroup>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setCreateOpen(false)}
                  disabled={creating}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={creating}>
                  {creating ? <Spinner data-icon="inline-start" /> : null}
                  {creating ? "Creating..." : "Create Key"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Edit Budgets Dialog */}
      <Dialog
        open={editingKey !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditingKey(null);
          }
        }}
      >
        <DialogContent>
          <form onSubmit={handleEditSubmit}>
            <DialogHeader>
              <DialogTitle>Edit Virtual Key Limits</DialogTitle>
              <DialogDescription>
                Update key label and rate/budget limits for{" "}
                <code className="font-mono text-xs">{editingKey?.maskedKey}</code>.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-4 py-4">
              {editError ? (
                <Alert variant="destructive">
                  <AlertTitle>Update failed</AlertTitle>
                  <AlertDescription>{editError}</AlertDescription>
                </Alert>
              ) : null}
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="edit-key-name">Key Name</FieldLabel>
                  <Input
                    id="edit-key-name"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    disabled={savingEdit}
                    required
                  />
                </Field>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <Field>
                    <FieldLabel htmlFor="edit-key-rpm">RPM Limit</FieldLabel>
                    <Input
                      id="edit-key-rpm"
                      type="number"
                      min={1}
                      step={1}
                      placeholder="Unlimited"
                      value={editRpm}
                      onChange={(e) => setEditRpm(e.target.value)}
                      disabled={savingEdit}
                    />
                    <FieldDescription>Blank = ∞</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="edit-key-tpm">TPM Limit</FieldLabel>
                    <Input
                      id="edit-key-tpm"
                      type="number"
                      min={1}
                      step={1}
                      placeholder="Unlimited"
                      value={editTpm}
                      onChange={(e) => setEditTpm(e.target.value)}
                      disabled={savingEdit}
                    />
                    <FieldDescription>Blank = ∞</FieldDescription>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="edit-key-usd">USD Budget</FieldLabel>
                    <Input
                      id="edit-key-usd"
                      type="text"
                      inputMode="decimal"
                      placeholder="Unlimited"
                      value={editUsd}
                      onChange={(e) => setEditUsd(e.target.value)}
                      disabled={savingEdit}
                    />
                    <FieldDescription>Blank = ∞</FieldDescription>
                  </Field>
                </div>
              </FieldGroup>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setEditingKey(null)}
                disabled={savingEdit}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={savingEdit}>
                {savingEdit ? <Spinner data-icon="inline-start" /> : null}
                {savingEdit ? "Saving..." : "Save Changes"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Revoke Confirmation AlertDialog */}
      <AlertDialog
        open={revokingKey !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRevokingKey(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke Virtual Key?</AlertDialogTitle>
            <AlertDialogDescription>
              Revoking <strong>{revokingKey?.name}</strong> (
              <code className="font-mono text-xs">{revokingKey?.maskedKey}</code>) will
              immediately reject all subsequent <code className="font-mono text-xs">/v1/chat/completions</code>{" "}
              requests using this key with <code className="font-mono text-xs">401 Unauthorized</code>.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                void handleRevokeConfirm();
              }}
              disabled={revoking}
            >
              {revoking ? <Spinner data-icon="inline-start" /> : null}
              {revoking ? "Revoking..." : "Revoke Key"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
