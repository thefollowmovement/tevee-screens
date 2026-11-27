import type { ReactNode } from "react";
import { adminMenu, EspaceShell } from "@/components/espace-shell";
import { DEFAULT_LOCALE, translate } from "@/i18n";
import { requireAdminSpace } from "@/server/auth/next";

/** Espace admin : équipe Tevee seulement (un client reçoit une 404). */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  return (
    <EspaceShell
      menu={adminMenu(locale)}
      userName={session.user.name}
      subtitle={translate(locale, "shell.teveeTeam")}
      locale={locale}
    >
      {children}
    </EspaceShell>
  );
}
