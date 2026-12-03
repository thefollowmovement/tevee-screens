// T32 : suivi, sur la fiche d'un client (équipe Tevee), de ce qui se passe sur
// ses écrans après sa désactivation ou sa réactivation : avancement groupé des
// tâches demandées (écrans, campagnes, diffusion express) et nombre de
// campagnes suspendues. Lecture par la garde, admin global seulement.
import "server-only";
import type { Locale } from "@/i18n";
import { translateAdmin, translateAdminPlural } from "@/i18n/admin";
import { getDataAccess, requireGlobalAdmin, type AccessContext, type DataAccess, type Job } from "@/server/auth";

/** Tâche pas encore commencée annulée par une nouvelle attribution de l'écran : l'écran n'est plus concerné. */
const REPLACED_BY_ASSIGNMENT = "Remplacée par une nouvelle attribution de l'écran.";

export type ClientScreensStateKind = "stopping" | "stopped" | "stopFailed" | "resuming" | "resumed" | "resumeFailed";

export interface ClientScreensStateView {
  /** Avancement du dernier changement d'état (null : aucun, ou plus d'actualité). */
  kind: ClientScreensStateKind | null;
  text: string | null;
  /** Des tâches ne sont pas terminées (la page se rafraîchit seule). */
  active: boolean;
  /** « 2 campagnes suspendues (client désactivé)… » ; null si actif ou aucune. */
  suspendedText: string | null;
}

/** Compte les tâches : terminées, en échec, encore en cours. */
export function summarizeClientStateJobs(jobs: readonly Pick<Job, "status" | "error">[]) {
  let done = 0;
  let failed = 0;
  for (const j of jobs) {
    if (j.status === "succeeded" || (j.status === "failed" && j.error === REPLACED_BY_ASSIGNMENT)) done++;
    else if (j.status === "failed") failed++;
  }
  return { total: jobs.length, done, failed, running: jobs.length - done - failed };
}

export async function loadClientScreensState(
  ctx: AccessContext,
  client: { id: string; active: boolean },
  now: Date,
  options: { data?: DataAccess; locale?: Locale } = {},
): Promise<ClientScreensStateView> {
  requireGlobalAdmin(ctx);
  const data = options.data ?? getDataAccess();
  const locale = options.locale ?? "fr";
  const { latest, suspendedCampaigns } = await data.clients.screensState(ctx, client.id, now);
  const suspendedText =
    !client.active && suspendedCampaigns > 0
      ? translateAdminPlural(locale, "admin.client.screensState.suspended", suspendedCampaigns)
      : null;
  // Seulement le changement qui correspond à l'état actuel du client.
  if (!latest || latest.marker !== (client.active ? "active" : "inactive") || latest.jobs.length === 0) {
    return { kind: null, text: null, active: false, suspendedText };
  }
  const { total, done, failed, running } = summarizeClientStateJobs(latest.jobs);
  const stopping = latest.marker === "inactive";
  const params = { done: String(done), total: String(total), failed: String(failed) };
  let kind: ClientScreensStateKind;
  let text: string;
  if (running > 0) {
    kind = stopping ? "stopping" : "resuming";
    text = translateAdmin(locale, stopping ? "admin.client.screensState.stopping" : "admin.client.screensState.resuming", {
      done: params.done,
      total: params.total,
    });
  } else if (failed > 0) {
    kind = stopping ? "stopFailed" : "resumeFailed";
    text = translateAdmin(
      locale,
      stopping ? "admin.client.screensState.stopFailed" : "admin.client.screensState.resumeFailed",
      { failed: params.failed, total: params.total },
    );
  } else {
    kind = stopping ? "stopped" : "resumed";
    text = translateAdmin(locale, stopping ? "admin.client.screensState.stopped" : "admin.client.screensState.resumed");
  }
  return { kind, text, active: running > 0, suspendedText };
}
