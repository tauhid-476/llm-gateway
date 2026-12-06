import { NextResponse } from "next/server";
import { ADMIN_COOKIE_NAME, verifyAdminKeyWithGateway } from "@/lib/server-config";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { message: "Request body must be valid JSON." } },
      { status: 400 },
    );
  }

  const apiKey =
    body && typeof body === "object" && "apiKey" in body && typeof body.apiKey === "string"
      ? body.apiKey.trim()
      : "";

  if (!apiKey) {
    return NextResponse.json(
      { error: { message: "ADMIN_API_KEY is required." } },
      { status: 400 },
    );
  }

  const verification = await verifyAdminKeyWithGateway(apiKey);
  if (!verification.ok) {
    const res = NextResponse.json(
      { error: { message: verification.message } },
      { status: verification.status === 502 ? 502 : 401 },
    );
    res.cookies.delete(ADMIN_COOKIE_NAME);
    return res;
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set(ADMIN_COOKIE_NAME, apiKey, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: process.env.COOKIE_SECURE === "true",
    maxAge: 60 * 60 * 24 * 7,
  });
  return res;
}
