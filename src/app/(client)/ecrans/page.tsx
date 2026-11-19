import type { Metadata } from "next";
import { BientotDisponible, EspaceClient } from "@/components/espace-shell";
import { OTHER_TAB_ERROR, requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Mes écrans — Tevee Screens" };

export default async function EcransPage(props: Partial<PageProps<"/ecrans">> = {}) {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  const session = await requireClientSpace();
  const { erreur } = (await props.searchParams) ?? {};
  return (
    <EspaceClient session={session}>
      {erreur === "autre-onglet" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          {OTHER_TAB_ERROR}
        </p>
      )}
      <BientotDisponible title="Mes écrans">
        Vous verrez bientôt ici l&apos;état de chacun de vos écrans et ce qu&apos;il diffuse.
      </BientotDisponible>
    </EspaceClient>
  );
}
