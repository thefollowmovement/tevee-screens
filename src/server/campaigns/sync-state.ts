// Où en est la mise à jour des écrans d'une campagne : UNE seule règle (T69),
// pour la page « Campagnes » et pour « Mes écrans ». Module pur : les tâches
// sont lues par la garde, chez l'appelant.
import { DEFAULT_LOCALE, sameText, translate, type Locale } from "@/i18n";
import type { Job } from "@/server/auth";
import { CAMPAIGN_MESSAGES, campaignSyncFailureMessage, campaignSyncWaitingMessage } from "./sync-messages";

/**
 * Mise à jour des écrans (dernière tâche `sync_campaign` de la campagne), null : faite ou jamais demandée.
 * `note` (T20) : message d'attente lisible (design en cours de préparation), à la place de « mise à jour en cours ».
 */
export type CampaignSync = { kind: "running"; note?: string } | { kind: "failed"; message: string } | null;

const ACTIVE_JOB = new Set(["pending", "running", "waiting"]);

/**
 * Tâches `sync_campaign` de chaque campagne, de la plus récente à la plus ancienne.
 * `jobs` : lues en une fois, dans l'ordre de `jobs.list` (la plus récente d'abord).
 * T84b : cet ordre vient de la base, qui connaît la microseconde ; il n'est pas
 * refait ici, où une `Date` s'arrête à la milliseconde.
 */
export function campaignJobHistory(jobs: readonly Job[]): Map<string, Job[]> {
  const result = new Map<string, Job[]>();
  for (const job of jobs) {
    const campaignId = job.payload.campaignId;
    if (typeof campaignId !== "string") continue;
    const list = result.get(campaignId);
    if (list) list.push(job);
    else result.set(campaignId, [job]);
  }
  return result;
}

/** Dernière tâche `sync_campaign` de chaque campagne (mêmes `jobs`, dans le même ordre). */
export function latestCampaignJobs(jobs: readonly Job[]): Map<string, Job> {
  return new Map([...campaignJobHistory(jobs)].map(([id, list]) => [id, list[0]!]));
}

/**
 * État lisible de la dernière tâche d'une campagne.
 * - `inactive` (en pause ou en suppression, T20) : la note « design en
 *   préparation » ne vaut plus, la tâche reprendra la demande à son prochain
 *   passage ; la page affiche alors le texte habituel.
 * - `elsewhere` (gérant, T69) : la campagne passe aussi dans d'autres
 *   restaurants ; « un écran n'est pas prêt » parlerait peut-être d'un écran
 *   qu'il ne voit pas → message général.
 */
export function campaignSync(
  job: Pick<Job, "status" | "error"> | undefined,
  options: { inactive?: boolean; elsewhere?: boolean } = {},
  locale: Locale = DEFAULT_LOCALE,
): CampaignSync {
  if (job === undefined) return null;
  if (ACTIVE_JOB.has(job.status)) {
    const note = options.inactive ? null : campaignSyncWaitingMessage(job, locale);
    return note === null ? { kind: "running" } : { kind: "running", note };
  }
  if (job.status !== "failed") return null;
  // T100a : texte reconnu quelle que soit l'espace (ordinaire ou insécable).
  const hidden = options.elsewhere === true && sameText(job.error?.trim(), CAMPAIGN_MESSAGES.screenNotReady);
  return { kind: "failed", message: campaignSyncFailureMessage(hidden ? null : job.error, locale) };
}

/** Texte affiché : message d'échec, d'attente, ou « Mise à jour des écrans en cours… ». */
export function campaignSyncText(sync: NonNullable<CampaignSync>, locale: Locale = DEFAULT_LOCALE): string {
  return sync.kind === "failed" ? sync.message : (sync.note ?? translate(locale, "campaigns.syncRunning"));
}
