import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { ADMIN_COOKIE_NAME, verifyAdminKeyWithGateway } from "@/lib/server-config";

export async function GET() {
  const cookieStore = await cookies();
  const apiKey = cookieStore.get(ADMIN_COOKIE_NAME)?.value;
  if (!apiKey) {
    return NextResponse.json({ authenticated: false });
  }

  const verification = await verifyAdminKeyWithGateway(apiKey);
  if (!verification.ok) {
    const res = NextResponse.json({ authenticated: false });
    if (verification.status === 401) {
      res.cookies.delete(ADMIN_COOKIE_NAME);
    }
    return res;
  }

  return NextResponse.json({ authenticated: true });
}
