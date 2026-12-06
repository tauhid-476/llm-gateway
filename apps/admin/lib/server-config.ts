import type { ObservabilityLinks } from "./types";

export const ADMIN_COOKIE_NAME = "llm_gateway_admin_key";

export function getGatewayUrl(): string {
  const raw = process.env.GATEWAY_URL ?? "http://localhost:8080";
  return raw.replace(/\/+$/, "");
}

export function getObservabilityLinks(): ObservabilityLinks {
  const grafanaBase = (
    process.env.NEXT_PUBLIC_GRAFANA_URL ?? "http://localhost:3001"
  ).replace(/\/+$/, "");
  const grafanaDashboardPath = "/d/llm-gateway-overview/llm-gateway-observability";
  const grafanaDashboardUrl = `${grafanaBase}${grafanaDashboardPath}?orgId=1`;
  const grafanaEmbedUrl = `${grafanaBase}${grafanaDashboardPath}?orgId=1&kiosk`;

  return {
    grafanaDashboardUrl,
    grafanaEmbedUrl,
    jaegerUrl: (process.env.NEXT_PUBLIC_JAEGER_URL ?? "http://localhost:16686").replace(
      /\/+$/,
      "",
    ),
    prometheusUrl: (
      process.env.NEXT_PUBLIC_PROMETHEUS_URL ?? "http://localhost:9090"
    ).replace(/\/+$/, ""),
  };
}

export async function verifyAdminKeyWithGateway(apiKey: string): Promise<
  | { ok: true }
  | { ok: false; status: number; message: string }
> {
  const gatewayUrl = getGatewayUrl();
  try {
    const response = await fetch(`${gatewayUrl}/admin/session`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      cache: "no-store",
    });

    if (response.ok) {
      return { ok: true };
    }

    let message = "Invalid ADMIN_API_KEY.";
    try {
      const data = (await response.json()) as { error?: { message?: string } };
      if (data?.error?.message) {
        message = data.error.message;
      }
    } catch {
      // ignore non-JSON body
    }

    return { ok: false, status: response.status, message };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      message: `Unable to reach Gateway at ${gatewayUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}
