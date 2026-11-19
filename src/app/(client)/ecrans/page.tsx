import type { Metadata } from "next";
import { BientotDisponible } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Mes écrans — Tevee Screens" };

export default async function EcransPage() {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  await requireClientSpace();
  return (
    <BientotDisponible title="Mes écrans">
      Vous verrez bientôt ici l&apos;état de chacun de vos écrans et ce qu&apos;il diffuse.
    </BientotDisponible>
  );
}
