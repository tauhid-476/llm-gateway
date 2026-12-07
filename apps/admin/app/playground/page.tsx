import { cookies } from "next/headers";
import { PlaygroundConsole } from "@/components/playground/playground-console";
import {
  ADMIN_COOKIE_NAME,
  getObservabilityLinks,
  verifyAdminKeyWithGateway,
} from "@/lib/server-config";

export const dynamic = "force-dynamic";

export default async function PlaygroundPage() {
  const cookieStore = await cookies();
  const apiKey = cookieStore.get(ADMIN_COOKIE_NAME)?.value;

  let initialAuthenticated = false;
  if (apiKey) {
    const verification = await verifyAdminKeyWithGateway(apiKey);
    initialAuthenticated = verification.ok;
  }

  return (
    <PlaygroundConsole
      initialAuthenticated={initialAuthenticated}
      observabilityLinks={getObservabilityLinks()}
    />
  );
}
