import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/auto-refresh";
import { loadAdminScreen } from "@/server/admin/overview";
import { NotFoundError } from "@/server/auth";
import { requireAdminSpace } from "@/server/auth/next";
import { card, notice } from "../../styles";
import { AssignForm, MoveScreenForm, RemoveButton } from "../formulaires";
import { PrepareStatus } from "../prepare-status";

export const metadata: Metadata = { title: "Écran — Tevee Screens" };

const REQUESTS: Record<string, string> = {
  attribution: "Préparation en cours : l'écran est attribué, sa mise en place dans Xibo est lancée. Suivez les étapes ci-dessous.",
  retrait: "Retrait en cours : l'écran n'est plus attribué, son nettoyage dans Xibo est lancé.",
  relance: "Nouvel essai lancé : suivez les étapes ci-dessous.",
};

/** Équipe Tevee : un écran, son client, le suivi de sa préparation et les actions possibles. */
export default async function AdminScreenPage({ params, searchParams }: PageProps<"/admin/ecrans/[id]">) {
  const session = await requireAdminSpace();
  const { id } = await params;
  const { demande } = await searchParams;
  let detail;
  try {
    detail = await loadAdminScreen(session.ctx, id, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { screen, activeClients } = detail;
  const expected = { screenId: screen.id, clientId: screen.clientId, latestJobId: screen.latestJobId };
  const job = screen.latestJob;
  // Bandeau « … lancé » seulement tant que la tâche est active : jamais à côté de « Écran prêt ».
  const request =
    job?.active && typeof demande === "string" && Object.hasOwn(REQUESTS, demande) ? REQUESTS[demande] : null;
  // « Réessayer » seulement pour une tâche qui correspond à l'état actuel de l'écran.
  const jobMatchesScreen = job !== null && (job.kind === "release") === (screen.clientId === null);
  const others = activeClients.filter((c) => c.id !== screen.clientId);
  // Restaurants du client actuel : affichés (et changeables) seulement s'il en a plusieurs.
  const ownRestaurants = activeClients.find((c) => c.id === screen.clientId)?.restaurants ?? [];
  const restaurantName = ownRestaurants.find((r) => r.id === screen.restaurantId)?.name ?? null;

  return (
    <>
      {job?.active && <AutoRefresh active />}
      <nav aria-label="Fil d'Ariane" className="text-sm">
        <Link href="/admin" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          ← Vue d&apos;ensemble
        </Link>
      </nav>
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight break-words text-prune">{screen.name}</h1>
        <p className="text-prune/80">
          Écran Xibo n° {screen.xiboDisplayId} · {screen.stateLabel} · dernier contact {screen.lastContact}
          {screen.lastSeenAt && (
            <>
              {" "}
              (<time dateTime={screen.lastSeenAtIso ?? undefined}>{screen.lastSeenAt}</time>, heure de Paris)
            </>
          )}
        </p>
        <p className="text-prune/80">
          {screen.clientId ? (
            <>
              Attribué à{" "}
              <Link
                href={`/admin/clients/${encodeURIComponent(screen.clientId)}`}
                className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline"
              >
                {screen.clientName ?? "client inconnu"}
              </Link>
              {ownRestaurants.length > 1 && restaurantName && <> · restaurant « {restaurantName} »</>}
            </>
          ) : (
            "Non attribué"
          )}
        </p>
      </header>

      {request && (
        <p role="status" className={notice}>
          {request}
        </p>
      )}

      <section aria-labelledby="suivi" className={`${card} flex flex-col gap-3`}>
        <h2 id="suivi" className="text-xl font-bold text-prune-noir">
          Préparation dans Xibo
        </h2>
        {job ? (
          <PrepareStatus view={job} screenName={screen.name} expected={expected} canRetry={jobMatchesScreen} />
        ) : (
          <p className="text-prune/80">Aucune préparation lancée pour cet écran.</p>
        )}
      </section>

      {screen.clientId === null ? (
        <section aria-labelledby="attribuer" className={`${card} flex flex-col gap-3`}>
          <h2 id="attribuer" className="text-xl font-bold text-prune-noir">
            Attribuer à un client
          </h2>
          <AssignForm
            expected={expected}
            screenName={screen.name}
            defaultName={screen.name}
            clients={activeClients}
            submitLabel="Attribuer et préparer l'écran"
            help="Crée automatiquement son groupe, sa playlist et son contenu par défaut dans Xibo."
          />
        </section>
      ) : (
        <section aria-labelledby="gerer" className={`${card} flex flex-col gap-5`}>
          <h2 id="gerer" className="text-xl font-bold text-prune-noir">
            {ownRestaurants.length > 1 ? "Changer de restaurant, de client ou retirer" : "Changer de client ou retirer"}
          </h2>
          {ownRestaurants.length > 1 && (
            <div className="flex flex-col gap-2">
              <h3 className="font-semibold text-prune-noir">Changer de restaurant</h3>
              <p className="text-sm text-prune/80">
                L&apos;écran reste chez {screen.clientName ?? "ce client"} : rien ne change sur l&apos;écran.
              </p>
              <MoveScreenForm
                screenId={screen.id}
                screenName={screen.name}
                restaurantId={screen.restaurantId}
                restaurants={ownRestaurants}
              />
            </div>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="font-semibold text-prune-noir">Changer de client</h3>
            <p className="text-sm text-prune/80">
              Le contenu de {screen.clientName ?? "l'ancien client"} est retiré de l&apos;écran, puis l&apos;écran est
              préparé pour le nouveau client. Refusé s&apos;il est encore utilisé dans une campagne ou une diffusion
              express.
            </p>
            <AssignForm
              expected={expected}
              screenName={screen.name}
              defaultName=""
              clients={others}
              submitLabel="Changer de client"
            />
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="font-semibold text-prune-noir">Retirer du client</h3>
            <RemoveButton expected={expected} screenName={screen.name} clientName={screen.clientName ?? "ce client"} />
          </div>
        </section>
      )}
    </>
  );
}
