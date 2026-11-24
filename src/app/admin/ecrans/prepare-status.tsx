// Suivi de la préparation (ou du retrait) d'un écran, pour l'équipe Tevee :
// état en clair, étapes, bouton « Réessayer » en cas d'échec, détail
// technique repliable. Une zone `role="status"` unique (pas de role="alert"
// au chargement : décision T05b).
import type { PrepareJobView } from "@/server/admin/prepare-status";
import { RetryButton, type ScreenExpectation } from "./formulaires";

const TONE: Record<PrepareJobView["state"], string> = {
  pending: "border-prune/20 bg-creme",
  retrying: "border-[#E9C68A] bg-creme",
  running: "border-prune/20 bg-creme",
  waiting: "border-[#E9C68A] bg-creme",
  succeeded: "border-[#9CD3AC] bg-[#E2F3E6]",
  failed: "border-[#F2B8B1] bg-[#FDE7E4]",
};

const STEP_MARK: Record<string, string> = {
  succeeded: "✓",
  running: "…",
  failed: "✗",
  skipped: "–",
  waiting: "…",
  pending: "·",
};

export function PrepareStatus({
  view,
  screenName,
  expected,
  canRetry,
}: {
  view: PrepareJobView;
  screenName: string;
  expected: ScreenExpectation;
  /** La tâche concerne bien le client actuel de l'écran (sinon, pas de relance). */
  canRetry: boolean;
}) {
  return (
    <div
      data-testid="suivi-preparation"
      data-etat={view.state}
      className={`flex flex-col gap-3 rounded-2xl border-2 p-4 text-prune-noir ${TONE[view.state]}`}
    >
      <div role="status" className="flex flex-col gap-1">
        <p className="text-lg font-bold">{view.title}</p>
        {view.message && <p className="break-words text-prune/90">{view.message}</p>}
      </div>
      {view.steps.length > 0 && (
        <ol aria-label="Étapes" className="flex flex-col gap-1 text-sm">
          {view.steps.map((s) => (
            <li key={s.key} data-etape={s.status} className="flex gap-2">
              <span aria-hidden="true" className="w-4 shrink-0 text-center font-bold">
                {STEP_MARK[s.status] ?? "·"}
              </span>
              <span className="min-w-0 break-words">
                {s.label} — <span className="font-semibold">{s.statusLabel}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
      {view.state === "failed" && canRetry && <RetryButton expected={expected} screenName={screenName} />}
      <details className="text-sm text-prune/90">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold">Détail technique</summary>
        <dl data-testid="detail-technique-tache" className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 break-words">
          <dt>Tâche</dt>
          <dd className="font-mono text-xs break-all">{view.jobId}</dd>
          <dt>Créée le</dt>
          <dd>
            <time dateTime={view.technical.createdAtIso}>{view.technical.createdAt}</time> (heure de Paris)
          </dd>
          {view.technical.finishedAt && (
            <>
              <dt>Terminée le</dt>
              <dd>
                <time dateTime={view.technical.finishedAtIso ?? undefined}>{view.technical.finishedAt}</time> (heure
                de Paris)
              </dd>
            </>
          )}
          <dt>Essais</dt>
          <dd>{view.technical.attempts}</dd>
          <dt>Résultat incertain</dt>
          <dd>
            {view.technical.resultUncertain
              ? "oui : vérifier dans Xibo (la prochaine tentative cherche d'abord les objets existants)"
              : "non"}
          </dd>
          <dt>Erreur</dt>
          <dd className="whitespace-pre-wrap">{view.technical.error ?? "aucune"}</dd>
        </dl>
      </details>
    </div>
  );
}
