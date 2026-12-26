// Tâche `reconcile` (T13b) : « Revérifier » UN écran à la demande de l'équipe
// Tevee. Mêmes règles que la vérification périodique (T13a), même lecture
// seule côté Xibo : c'est `reconcileScreens` limité à cet écran, qui ouvre et
// ferme les alertes « Écart avec Xibo » de la même façon.
//
// - Écran introuvable pour le client de la tâche (libéré ou réattribué
//   entre-temps) : rien n'est vérifié ni ouvert ; seules ses alertes d'écart
//   d'un ancien client sont fermées. Résultat « pas prêt ».
// - Publication, préparation, ou synchro de campagne / diffusion express du
//   client en cours ou à faire : rien n'est vérifié. Résultat « reportée ».
// - Lecture Xibo en échec : tâche en échec avec `RECONCILE_XIBO_FAILED`, aucune
//   alerte ouverte ni fermée. Pas d'alerte « tâche en échec » (voir
//   docs/decisions.md, T13b) ; pas de nouvel essai : l'équipe relance.
// - Une portée non comparée (dernière publication en échec, média sans
//   identifiant Xibo, groupe absent…) : résultat « vérification partielle »,
//   jamais « aucun écart ». Le nombre annoncé est celui des alertes d'écart
//   encore ouvertes pour l'écran après la vérification. T103 : une campagne en
//   pause, terminée ou retirée de l'écran dont la dernière mise à jour a échoué
//   rend aussi la vérification partielle, et son nom est écrit dans le
//   résultat (`campaigns`), jusqu'à une mise à jour réussie ou sa suppression.
// Le résultat est écrit dans le payload (`result`) juste avant la réussite.
import { and, count, eq, sql } from "drizzle-orm";
import { NotFoundError } from "@/server/auth";
import { RECONCILE_DRIFT_ALERT, safeId } from "@/server/alerts/types";
import {
  RECONCILE_RESULT_KEY,
  RECONCILE_XIBO_FAILED,
  type ReconcileCheckResult,
} from "@/server/admin/reconcile-check";
import { alerts, jobs } from "@/server/db/schema";
import { isScreenBusy, reconcileScreens, resolveAlertsOfReleasedScreens } from "../reconcile";
import { JobRefusedError, type JobHandler, type JobOutcome, type JobRun } from "./runner";

async function finish(run: JobRun, result: ReconcileCheckResult): Promise<JobOutcome> {
  await run.deps.db
    .update(jobs)
    .set({ payload: sql`${jobs.payload} || jsonb_build_object(${RECONCILE_RESULT_KEY}::text, ${JSON.stringify(result)}::jsonb)` })
    .where(and(eq(jobs.id, run.job.id), eq(jobs.status, "running")));
  return { status: "succeeded" };
}

export const reconcileHandler: JobHandler = {
  // Lecture seule : refaire la vérification ne change rien dans Xibo.
  verifyUncertain: async () => "retry",

  async run(run) {
    const { job, access, data, deps } = run;
    const screenId = safeId(job.payload.screenId);
    if (!screenId) throw new JobRefusedError("Écran de la vérification illisible.");

    // Relu via la garde avec le contexte du client de la tâche.
    let screen;
    try {
      screen = await data.screens.get(access, screenId);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      screen = null;
    }
    if (!screen || screen.clientId === null || screen.clientId !== job.clientId) {
      await resolveAlertsOfReleasedScreens(deps, [screenId]);
      return finish(run, { outcome: "not_ready" });
    }
    if (await isScreenBusy(deps.db, screen.id)) return finish(run, { outcome: "busy" });

    const result = await run.withLeaseHeartbeat(() => reconcileScreens(deps, { screenIds: [screen.id] }));
    // Liste des écrans illisible (base) : erreur interne, jamais un faux « pas prêt ».
    if (result.readFailed) throw new Error("Réconciliation\u00a0: lecture des écrans à vérifier en échec.");
    const outcome = result.outcomes.find((o) => o.screenId === screen.id);
    if (!outcome) return finish(run, { outcome: "not_ready" });
    if (outcome.status === "failed") return { status: "failed", message: RECONCILE_XIBO_FAILED };
    if (outcome.status === "skipped") {
      return finish(run, { outcome: outcome.reason === "changed" ? "busy" : "not_ready" });
    }
    // Nombre annoncé = alertes d'écart encore ouvertes pour l'écran (y compris
    // celles des portées non comparées cette fois), jamais seulement `drifts`.
    const [open] = await deps.db
      .select({ n: count() })
      .from(alerts)
      .where(
        and(
          eq(alerts.type, RECONCILE_DRIFT_ALERT),
          eq(alerts.resolved, false),
          eq(alerts.clientId, screen.clientId),
          sql`${alerts.details} ->> 'screenId' = ${screen.id}`,
        ),
      );
    const drifts = Math.max(Number(open?.n ?? 0), outcome.drifts);
    return finish(run, {
      outcome: "checked",
      drifts,
      ...(outcome.skipped.length > 0
        ? { partial: true, ...(outcome.stoppedCampaigns ? { campaigns: outcome.stoppedCampaigns } : {}) }
        : {}),
    });
  },
};
