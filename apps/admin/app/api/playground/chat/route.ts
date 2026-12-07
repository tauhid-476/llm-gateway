import { NextResponse } from "next/server";
import { getGatewayUrl } from "@/lib/server-config";

export const dynamic = "force-dynamic";

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "x-accel-buffering",
  "retry-after",
  "www-authenticate",
] as const;

export async function POST(request: Request): Promise<Response> {
  const gatewayUrl = getGatewayUrl();
  const targetUrl = `${gatewayUrl}/v1/chat/completions`;

  const upstreamHeaders = new Headers();
  const authorization = request.headers.get("authorization");
  if (authorization) {
    upstreamHeaders.set("Authorization", authorization);
  }

  const contentType = request.headers.get("content-type") ?? "application/json";
  upstreamHeaders.set("Content-Type", contentType);

  const requestId = request.headers.get("x-request-id");
  if (requestId) {
    upstreamHeaders.set("X-Request-Id", requestId);
  }

  for (const [key, value] of request.headers.entries()) {
    if (key.toLowerCase().startsWith("x-mock-")) {
      upstreamHeaders.set(key, value);
    }
  }

  let bodyText: string;
  try {
    bodyText = await request.text();
  } catch {
    return NextResponse.json(
      {
        error: {
          message: "Failed to read request body.",
          type: "invalid_request_error",
          code: "invalid_body",
        },
      },
      { status: 400 },
    );
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: upstreamHeaders,
      body: bodyText,
      cache: "no-store",
      signal: request.signal,
    });

    const responseHeaders = new Headers();
    for (const headerName of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(headerName);
      if (value !== null) {
        responseHeaders.set(headerName, value);
      }
    }

    for (const [key, value] of upstream.headers.entries()) {
      if (key.toLowerCase().startsWith("x-gateway-")) {
        responseHeaders.set(key, value);
      }
    }

    if (!responseHeaders.has("content-type")) {
      responseHeaders.set("content-type", "application/json");
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }

    return NextResponse.json(
      {
        error: {
          message: `Unable to reach Gateway at ${gatewayUrl}: ${
            err instanceof Error ? err.message : String(err)
          }`,
          type: "server_error",
          code: "gateway_unreachable",
        },
      },
      { status: 502 },
    );
  }
}
