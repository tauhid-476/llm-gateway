import { cookies } from "next/headers";
import { AdminConsole } from "@/components/admin/admin-console";
import {
  ADMIN_COOKIE_NAME,
  getObservabilityLinks,
  verifyAdminKeyWithGateway,
} from "@/lib/server-config";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const cookieStore = await cookies();
  const apiKey = cookieStore.get(ADMIN_COOKIE_NAME)?.value;

  let initialAuthenticated = false;
  if (apiKey) {
    const verification = await verifyAdminKeyWithGateway(apiKey);
    initialAuthenticated = verification.ok;
  }

  return (
    <AdminConsole
      initialAuthenticated={initialAuthenticated}
      observabilityLinks={getObservabilityLinks()}
    />
  );
}
