import type { Metadata } from "next";
import Link from "next/link";
import { AutoRefresh } from "@/components/auto-refresh";
import { DRIFTS_PAGE_LIMIT, loadDriftsPage, type DriftScreenGroup } from "@/server/admin/drifts";
import { requireAdminSpace } from "@/server/auth/next";
import { card } from "../styles";
import { ReverifierButton } from "./reverifier";

export const metadata: Metadata = { title: "Écarts avec Xibo — Tevee Screens" };

const LEVEL_BADGE: Record<string, string> = {
  critical: "border-[#F2B8B1] bg-[#FDE7E4]",
  warning: "border-[#E9C68A] bg-creme",
};

const CHECK_TONE: Record<string, string> = {
  clean: "bg-[#E2F3E6]",
  failed: "bg-[#FDE7E4]",
};

/**
 * Équipe Tevee : écarts ouverts entre ce que Tevee a publié et ce que Xibo
 * contient (vérification automatique toutes les 15 min par défaut), regroupés
 * par écran, avec « Revérifier » par écran.
 */
export default async function AdminDriftsPage() {
  const session = await requireAdminSpace();
  const now = new Date();
  const { groups, openCount, checking, truncated } = await loadDriftsPage(session.ctx, now);

  return (
    <>
      {checking && <AutoRefresh active />}
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight text-prune">Écarts avec Xibo</h1>
        <p className="text-prune/80">
          Ce que Xibo affiche et ce que Tevee a publié sont comparés automatiquement. Rien n&apos;est corrigé tout seul :
          chaque écart est à traiter dans Xibo ou en republiant l&apos;écran.
        </p>
      </header>
      {openCount === 0 && (
        <p data-testid="aucun-ecart" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Aucun écart : Xibo correspond à ce que Tevee a publié.
        </p>
      )}
      {truncated && (
        <p role="status" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Trop d&apos;écarts ouverts : seuls les {DRIFTS_PAGE_LIMIT} plus anciens sont affichés.
        </p>
      )}
      {groups.length > 0 && (
        <ul className="flex flex-col gap-4" aria-label="Écarts par écran">
          {groups.map((g) => (
            <ScreenCard key={g.screenId} group={g} />
          ))}
        </ul>
      )}
    </>
  );
}

function ScreenCard({ group: g }: { group: DriftScreenGroup }) {
  const titleId = `ecran-${g.screenId}`;
  return (
    <li data-testid="ecart-ecran" data-ecran={g.screenId} className={`${card} flex min-w-0 flex-col gap-3`}>
      <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
        <header className="flex min-w-0 flex-col gap-1">
          <h2 id={titleId} className="text-xl font-bold break-words text-prune-noir">
            {g.href ? (
              <Link href={g.href} className="inline-flex min-h-11 items-center underline">
                {g.screenName}
              </Link>
            ) : (
              g.screenName
            )}
          </h2>
          <p className="break-words text-sm text-prune/80">
            Client : <span className="font-semibold">{g.clientName}</span>
            {g.restaurantName && (
              <>
                {" "}
                · restaurant « {g.restaurantName} »
              </>
            )}
          </p>
        </header>
        {g.drifts.length === 0 ? (
          <p className="text-prune/80">Aucun écart ouvert sur cet écran.</p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label={`Écarts de l'écran ${g.screenName}`}>
            {g.drifts.map((d) => (
              <li
                key={d.id}
                data-testid="ecart"
                data-niveau={d.level}
                className={`flex min-w-0 flex-col gap-1 rounded-xl border-2 p-3 text-prune-noir ${LEVEL_BADGE[d.level] ?? "border-prune/20"}`}
              >
                <p className="text-sm font-bold uppercase tracking-wide">{d.levelLabel}</p>
                <p className="break-words font-medium">{d.text}</p>
                <p className="text-sm text-prune/90">
                  Depuis le <time dateTime={d.openedAtIso}>{d.openedAt}</time> (heure de Paris) · depuis {d.since}
                </p>
                <details className="text-sm text-prune/90">
                  <summary className="flex min-h-11 cursor-pointer items-center font-semibold">Détail technique</summary>
                  <p className="whitespace-pre-wrap break-words">{d.technical}</p>
                </details>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {/* Écran introuvable (supprimé) : rien à revérifier. */}
          {g.href && (
            <ReverifierButton screenId={g.screenId} screenName={g.screenName} disabled={g.check?.active === true} />
          )}
          {g.check && (
            <p
              role="status"
              data-testid="resultat-verification"
              data-etat={g.check.state}
              className={`rounded-lg px-3 py-2 text-sm font-medium text-prune-noir ${CHECK_TONE[g.check.state] ?? "bg-creme"}`}
            >
              {g.check.text}
            </p>
          )}
        </div>
      </section>
    </li>
  );
}
