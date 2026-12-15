// Suivi de la préparation (ou du retrait) d'un écran, pour l'équipe Tevee :
// état en clair, étapes, bouton « Réessayer » en cas d'échec, détail
// technique repliable. Une zone `role="status"` unique (pas de role="alert"
// au chargement : décision T05b).
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { adminTranslator } from "@/i18n/admin";
import type { PrepareJobView } from "@/server/admin/prepare-status";
import { ParisTime } from "../paris-time";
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
  locale = DEFAULT_LOCALE,
}: {
  view: PrepareJobView;
  screenName: string;
  expected: ScreenExpectation;
  /** La tâche concerne bien le client actuel de l'écran (sinon, pas de relance). */
  canRetry: boolean;
  /** Langue de l'admin connecté (T16c1) ; `view` est déjà dans cette langue. */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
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
        <ol aria-label={t("admin.prepare.steps")} className="flex flex-col gap-1 text-sm">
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
      {view.state === "failed" && canRetry && <RetryButton expected={expected} screenName={screenName} locale={locale} />}
      <details className="text-sm text-prune/90">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold">{t("admin.technicalDetail")}</summary>
        <dl data-testid="detail-technique-tache" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 break-words">
          <dt>{t("admin.prepare.job")}</dt>
          <dd className="font-mono text-xs break-all">{view.jobId}</dd>
          <dt>{t("admin.prepare.createdAt")}</dt>
          <dd>
            <ParisTime
              locale={locale}
              text={view.technical.createdAt}
              iso={view.technical.createdAtIso}
              template="admin.parisTimeAfter"
              parentheses={false}
            />
          </dd>
          {view.technical.finishedAt && view.technical.finishedAtIso && (
            <>
              <dt>{t("admin.prepare.finishedAt")}</dt>
              <dd>
                <ParisTime
                  locale={locale}
                  text={view.technical.finishedAt}
                  iso={view.technical.finishedAtIso}
                  template="admin.parisTimeAfter"
                  parentheses={false}
                />
              </dd>
            </>
          )}
          <dt>{t("admin.prepare.attempts")}</dt>
          <dd>{view.technical.attempts}</dd>
          <dt>{t("admin.prepare.uncertain")}</dt>
          <dd>{view.technical.resultUncertain ? t("admin.prepare.uncertainYes") : t("admin.prepare.uncertainNo")}</dd>
          <dt>{t("admin.prepare.error")}</dt>
          <dd className="whitespace-pre-wrap">{view.technical.error ?? t("admin.prepare.noError")}</dd>
        </dl>
      </details>
    </div>
  );
}
