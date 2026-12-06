export function normalizeBaseUrl(raw, fallback) {
  const value = (raw || fallback || "").trim();
  return value.replace(/\/+$/, "");
}

export const GATEWAY_URL = normalizeBaseUrl(__ENV.GATEWAY_URL, "http://localhost:8080");
export const MOCK_LLM_URL = normalizeBaseUrl(__ENV.MOCK_LLM_URL, "http://localhost:4000");
export const ADMIN_API_KEY = (__ENV.ADMIN_API_KEY || "gw-admin-dev-secret").trim();
export const K6_SUMMARY_OUT = (__ENV.K6_SUMMARY_OUT || "").trim();

export function getHeader(headers, targetName) {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  const needle = targetName.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === needle) {
      return headers[key];
    }
  }
  return undefined;
}
