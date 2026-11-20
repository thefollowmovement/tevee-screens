import type { Metadata } from "next";
import { BientotDisponible, EspaceClient } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Médiathèque — Tevee Screens" };

export default async function MediathequePage() {
  const session = await requireClientSpace();
  return (
    <EspaceClient session={session}>
      <BientotDisponible title="Médiathèque" />
    </EspaceClient>
  );
}
