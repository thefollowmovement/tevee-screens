import type { ReactNode } from "react";
import { requireClientSpace } from "@/server/auth/next";

/**
 * Espace client : utilisateur client, ou admin qui a ouvert l'espace d'un
 * client. Ce layout ne fait que la garde : le menu et le bandeau sont rendus
 * par chaque page (voir EspaceClient), pour être recalculés à chaque navigation.
 */
export default async function ClientLayout({ children }: { children: ReactNode }) {
  await requireClientSpace();
  return children;
}
