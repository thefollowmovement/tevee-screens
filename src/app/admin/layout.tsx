import type { ReactNode } from "react";
import { ADMIN_MENU, EspaceShell } from "@/components/espace-shell";
import { requireAdminSpace } from "@/server/auth/next";

/** Espace admin : équipe Tevee seulement (un client reçoit une 404). */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const session = await requireAdminSpace();
  return (
    <EspaceShell menu={ADMIN_MENU} userName={session.user.name} subtitle="Équipe Tevee">
      {children}
    </EspaceShell>
  );
}
