import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { BientotDisponible, EspaceClient } from "@/components/espace-shell";
import { getDataAccess, NotFoundError, type Screen } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Modifier un écran — Tevee Screens" };

/** Page provisoire « Modifier un écran » (T08). Garde : écran d'un autre client → 404. */
export default async function EcranPage(props: PageProps<"/ecrans/[id]">) {
  const session = await requireClientSpace();
  const { id } = await props.params;
  let screen: Screen;
  try {
    screen = await getDataAccess().screens.get(session.ctx, id);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  return (
    <EspaceClient session={session}>
      <Link
        href="/ecrans"
        className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
      >
        ← Mes écrans
      </Link>
      <BientotDisponible title={`Modifier l'écran « ${screen.name} »`}>
        Vous pourrez bientôt choisir ici ce que diffuse cet écran.
      </BientotDisponible>
    </EspaceClient>
  );
}
