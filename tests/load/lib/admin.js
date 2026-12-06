import http from "k6/http";
import { ADMIN_API_KEY, GATEWAY_URL } from "./config.js";

function adminHeaders() {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${ADMIN_API_KEY}`,
  };
}

export function createVirtualKey({
  name,
  rpmLimit = null,
  tpmLimit = null,
  usdBudgetLimit = null,
}) {
  const payload = JSON.stringify({
    name,
    rpmLimit,
    tpmLimit,
    usdBudgetLimit,
  });

  const res = http.post(`${GATEWAY_URL}/admin/keys`, payload, {
    headers: adminHeaders(),
    tags: { name: "admin_create_key" },
  });

  if (res.status !== 201) {
    throw new Error(
      `Failed to create virtual key '${name}' (${res.status}): ${res.body || "<empty>"}`,
    );
  }

  const parsed = res.json();
  if (!parsed || !parsed.rawKey || !parsed.key || !parsed.key.id) {
    throw new Error(`Unexpected /admin/keys response payload: ${res.body}`);
  }

  return {
    id: parsed.key.id,
    rawKey: parsed.rawKey,
    keyPrefix: parsed.key.keyPrefix,
  };
}

export function revokeVirtualKey(id) {
  if (!id) {
    return;
  }

  const res = http.del(`${GATEWAY_URL}/admin/keys/${id}`, null, {
    headers: adminHeaders(),
    tags: { name: "admin_revoke_key" },
  });

  if (res.status !== 200 && res.status !== 404) {
    console.warn(`Warning: failed to revoke virtual key '${id}' (${res.status}): ${res.body}`);
  }
}
