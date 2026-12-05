import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { GatewayDatabase } from "../db.js";
import { virtualKeys, type VirtualKey } from "../db/schema.js";

const KEY_PREFIX_TAG = "sk-gw-";

export interface GeneratedVirtualKey {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
}

export interface AuthenticatedVirtualKey {
  id: string;
  name: string;
  keyPrefix: string;
  status: VirtualKey["status"];
  rpmLimit: number | null;
  tpmLimit: number | null;
  usdBudgetLimit: string | null;
}

export type AuthFailureReason = "missing_or_malformed_header" | "invalid_key" | "revoked_key";

export type AuthenticateVirtualKeyResult =
  | { ok: true; virtualKey: AuthenticatedVirtualKey }
  | { ok: false; reason: AuthFailureReason };

export function hashVirtualKey(rawKey: string, saltHex?: string): string {
  const salt = saltHex ?? randomBytes(16).toString("hex");
  const digest = createHmac("sha256", salt).update(rawKey, "utf8").digest("hex");
  return `${salt}:${digest}`;
}

export function verifyVirtualKey(rawKey: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) {
    return false;
  }

  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length % 2 !== 0) {
    return false;
  }

  const actualBuf = createHmac("sha256", salt).update(rawKey, "utf8").digest();
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(actualBuf, expectedBuf);
}

export function generateVirtualKey(): GeneratedVirtualKey {
  const prefixId = randomBytes(4).toString("hex");
  const secret = randomBytes(24).toString("base64url");
  const keyPrefix = `${KEY_PREFIX_TAG}${prefixId}`;
  const rawKey = `${keyPrefix}_${secret}`;
  const keyHash = hashVirtualKey(rawKey);

  return {
    rawKey,
    keyPrefix,
    keyHash,
  };
}

export function extractKeyPrefix(rawKey: string): string | null {
  if (!rawKey || /\s/.test(rawKey)) {
    return null;
  }
  const sepIdx = rawKey.indexOf("_");
  if (sepIdx <= 0 || sepIdx >= rawKey.length - 1) {
    return null;
  }
  return rawKey.slice(0, sepIdx);
}

export function parseBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) {
    return null;
  }
  return match[1];
}

export async function authenticateVirtualKey(
  db: GatewayDatabase,
  authorizationHeader: string | undefined,
): Promise<AuthenticateVirtualKeyResult> {
  const rawKey = parseBearerToken(authorizationHeader);
  if (!rawKey) {
    return { ok: false, reason: "missing_or_malformed_header" };
  }

  const keyPrefix = extractKeyPrefix(rawKey);
  if (!keyPrefix) {
    return { ok: false, reason: "invalid_key" };
  }

  const [row] = await db
    .select({
      id: virtualKeys.id,
      name: virtualKeys.name,
      keyPrefix: virtualKeys.keyPrefix,
      keyHash: virtualKeys.keyHash,
      status: virtualKeys.status,
      rpmLimit: virtualKeys.rpmLimit,
      tpmLimit: virtualKeys.tpmLimit,
      usdBudgetLimit: virtualKeys.usdBudgetLimit,
    })
    .from(virtualKeys)
    .where(eq(virtualKeys.keyPrefix, keyPrefix))
    .limit(1);

  if (!row) {
    return { ok: false, reason: "invalid_key" };
  }

  if (!verifyVirtualKey(rawKey, row.keyHash)) {
    return { ok: false, reason: "invalid_key" };
  }

  if (row.status !== "active") {
    return { ok: false, reason: "revoked_key" };
  }

  return {
    ok: true,
    virtualKey: {
      id: row.id,
      name: row.name,
      keyPrefix: row.keyPrefix,
      status: row.status,
      rpmLimit: row.rpmLimit,
      tpmLimit: row.tpmLimit,
      usdBudgetLimit: row.usdBudgetLimit,
    },
  };
}

function normalizeUsdBudgetInput(value: string | number | null | undefined): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error("usdBudgetLimit must be a non-negative finite number");
    }
    return value.toFixed(6);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

export interface CreateVirtualKeyInput {
  name: string;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  usdBudgetLimit?: string | number | null;
}

export async function createVirtualKeyRecord(
  db: GatewayDatabase,
  input: CreateVirtualKeyInput,
): Promise<{ record: VirtualKey; rawKey: string }> {
  const generated = generateVirtualKey();
  const usdBudgetLimit = normalizeUsdBudgetInput(input.usdBudgetLimit) ?? null;

  const [record] = await db
    .insert(virtualKeys)
    .values({
      name: input.name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      status: "active",
      rpmLimit: input.rpmLimit ?? null,
      tpmLimit: input.tpmLimit ?? null,
      usdBudgetLimit,
    })
    .returning();

  if (!record) {
    throw new Error("Failed to insert virtual key record");
  }

  return { record, rawKey: generated.rawKey };
}

export interface UpdateVirtualKeyLimitsInput {
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  usdBudgetLimit?: string | number | null;
}

export async function updateVirtualKeyLimits(
  db: GatewayDatabase,
  id: string,
  limits: UpdateVirtualKeyLimitsInput,
): Promise<VirtualKey | null> {
  const patch: {
    rpmLimit?: number | null;
    tpmLimit?: number | null;
    usdBudgetLimit?: string | null;
    updatedAt: Date;
  } = {
    updatedAt: new Date(),
  };

  if (limits.rpmLimit !== undefined) {
    patch.rpmLimit = limits.rpmLimit;
  }
  if (limits.tpmLimit !== undefined) {
    patch.tpmLimit = limits.tpmLimit;
  }
  if (limits.usdBudgetLimit !== undefined) {
    patch.usdBudgetLimit = normalizeUsdBudgetInput(limits.usdBudgetLimit) ?? null;
  }

  const [updated] = await db
    .update(virtualKeys)
    .set(patch)
    .where(eq(virtualKeys.id, id))
    .returning();

  return updated ?? null;
}

export async function revokeVirtualKeyById(
  db: GatewayDatabase,
  id: string,
): Promise<VirtualKey | null> {
  const [updated] = await db
    .update(virtualKeys)
    .set({
      status: "revoked",
      revokedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(virtualKeys.id, id))
    .returning();

  return updated ?? null;
}
