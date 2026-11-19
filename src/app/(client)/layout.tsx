import type { ReactNode } from "react";
import { BandeauEspace, CLIENT_MENU, EspaceShell } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

/** Espace client : utilisateur client, ou admin qui a ouvert l'espace d'un client. */
export default async function ClientLayout({ children }: { children: ReactNode }) {
  const session = await requireClientSpace();
  return (
    <EspaceShell
      menu={CLIENT_MENU}
      userName={session.user.name}
      subtitle={session.client.name}
      banner={session.actingAs ? <BandeauEspace clientName={session.client.name} /> : undefined}
    >
      {children}
    </EspaceShell>
  );
}
