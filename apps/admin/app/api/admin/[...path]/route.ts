import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ADMIN_COOKIE_NAME, getGatewayUrl } from "@/lib/server-config";

type RouteContext = {
  params: Promise<{ path: string[] }>;
};

async function forwardToGateway(request: Request, context: RouteContext) {
  const { path } = await context.params;
  const authHeader = request.headers.get("authorization");
  const cookieStore = await cookies();
  const cookieKey = cookieStore.get(ADMIN_COOKIE_NAME)?.value;

  const authorization = authHeader ?? (cookieKey ? `Bearer ${cookieKey}` : null);
  if (!authorization) {
    return NextResponse.json(
      { error: { message: "Authentication required." } },
      { status: 401 },
    );
  }

  const requestUrl = new URL(request.url);
  const encodedPath = path.map((segment) => encodeURIComponent(segment)).join("/");
  const targetUrl = `${getGatewayUrl()}/admin/${encodedPath}${requestUrl.search}`;

  const headers = new Headers();
  headers.set("Authorization", authorization);
  const contentType = request.headers.get("content-type");
  if (contentType) {
    headers.set("Content-Type", contentType);
  }

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.text() : undefined;

  try {
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      body,
      cache: "no-store",
    });

    const text = await upstream.text();
    const res = new NextResponse(text, {
      status: upstream.status,
      headers: {
        "Content-Type": upstream.headers.get("content-type") ?? "application/json",
      },
    });

    if (upstream.status === 401 && !authHeader && cookieKey) {
      res.cookies.delete(ADMIN_COOKIE_NAME);
    }

    return res;
  } catch (err) {
    return NextResponse.json(
      {
        error: {
          message: `Gateway request failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      },
      { status: 502 },
    );
  }
}

export async function GET(request: Request, context: RouteContext) {
  return forwardToGateway(request, context);
}

export async function POST(request: Request, context: RouteContext) {
  return forwardToGateway(request, context);
}

export async function PUT(request: Request, context: RouteContext) {
  return forwardToGateway(request, context);
}

export async function PATCH(request: Request, context: RouteContext) {
  return forwardToGateway(request, context);
}

export async function DELETE(request: Request, context: RouteContext) {
  return forwardToGateway(request, context);
}
