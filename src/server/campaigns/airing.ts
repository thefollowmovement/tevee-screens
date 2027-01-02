// Horaires envoyés aux écrans par chaque tâche `sync_campaign` (T72).
//
// `campaign_xibo_events` dit OÙ une campagne a un passage, pas QUAND : après un
// changement raté, les heures d'avant ne sont plus dans la campagne. Le worker
// les note donc dans le payload de sa tâche, AVANT chaque écriture chez les
// écrans (réponse perdue ou arrêt du worker compris). Lecture pure, pour dire
// ce qui peut encore passer. Choix et limites : docs/decisions.md, T72.
import type { Job } from "@/server/auth";
import { occurrences, type Occurrence } from "./occurrences";
import { CAMPAIGN_FREQUENCIES, CAMPAIGN_MODES, type CampaignTiming } from "./rule";

/** Clé du payload. Absente : rien écrit par cette tâche, ou tâche d'avant T72. */
export const AIRING_KEY = "airing";

/** Un passage écrit (ou peut-être écrit) sur un groupe d'écrans. */
export interface Airing {
  group: number;
  timing: CampaignTiming;
}

/** Seulement ce qui sert aux calculs, toujours dans le même ordre (comparable en JSON). */
export function timingOf(rule: CampaignTiming): CampaignTiming {
  const { frequency, weekdays, allDay, startTime, endTime, startDate, endDate, mode } = rule;
  return { frequency, weekdays: [...weekdays], allDay, startTime, endTime, startDate, endDate, mode };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || isText(value);

function readAiring(value: unknown): Airing | null {
  const { group, timing } = (value ?? {}) as { group?: unknown; timing?: Partial<CampaignTiming> | null };
  if (!Number.isInteger(group) || typeof timing !== "object" || timing === null) return null;
  const valid =
    (CAMPAIGN_FREQUENCIES as readonly unknown[]).includes(timing.frequency) &&
    (CAMPAIGN_MODES as readonly unknown[]).includes(timing.mode) &&
    Array.isArray(timing.weekdays) &&
    typeof timing.allDay === "boolean" &&
    isTextOrNull(timing.startTime) &&
    isTextOrNull(timing.endTime) &&
    isText(timing.startDate) &&
    isTextOrNull(timing.endDate);
  return valid ? { group: group as number, timing: timingOf(timing as CampaignTiming) } : null;
}

/** Passages notés par une tâche ; `null` : rien de noté, ou liste illisible. */
export function readAirings(payload: Job["payload"]): Airing[] | null {
  const value = payload[AIRING_KEY];
  if (!Array.isArray(value)) return null;
  const list = value.map(readAiring);
  return list.some((a) => a === null) ? null : (list as Airing[]);
}

/** Créneaux d'un horaire noté ; `null` : impossible à calculer. */
function slots(timing: CampaignTiming, from: Date, to: Date): Occurrence[] | null {
  try {
    return occurrences(timing, from, to);
  } catch {
    return null;
  }
}

/**
 * La campagne peut-elle passer sur ce groupe d'écrans à `now`, alors que sa
 * dernière mise à jour n'a pas abouti ? Horaires possibles : ceux de la
 * dernière mise à jour réussie (si un passage est toujours enregistré,
 * `recorded`) et tous ceux que les tâches suivantes ont peut-être écrits.
 * Passage enregistré aux horaires inconnus (d'avant T72) : oui, toujours.
 * `jobs` : tâches de la campagne, de la plus récente à la plus ancienne.
 */
export function mayAirNow(jobs: readonly Job[], group: number, recorded: boolean, now: Date): boolean {
  const possible: CampaignTiming[] = [];
  for (const job of jobs) {
    const airings = readAirings(job.payload);
    const done = job.status === "succeeded";
    if (airings !== null && (!done || recorded)) possible.push(...airings.filter((a) => a.group === group).map((a) => a.timing));
    if (done && airings === null && recorded) return true;
    // Liste vide : cette tâche a retiré tous les passages ; ce qui précède ne compte plus.
    if (done || airings?.length === 0) break;
  }
  if (recorded && possible.length === 0) return true;
  const soon = new Date(now.getTime() + 1);
  return possible.some((timing) => slots(timing, now, soon)?.length !== 0);
}

/**
 * Le créneau fini `slot` est-il passé sur tous ces groupes d'écrans ? Vrai
 * seulement si on en est sûr : la dernière tâche demandée avant sa fin avait
 * réussi à temps, avec un horaire qui couvre ce créneau.
 */
export function hasAired(jobs: readonly Job[], groups: readonly (number | null)[], slot: Occurrence): boolean {
  const job = jobs.find((j) => j.createdAt < slot.end);
  if (job?.status !== "succeeded" || job.finishedAt === null || job.finishedAt >= slot.end) return false;
  const airings = readAirings(job.payload) ?? [];
  return (
    groups.length > 0 &&
    groups.every((group) =>
      airings.some(
        (a) => a.group === group && slots(a.timing, slot.start, slot.end)?.some((o) => o.start <= slot.start && o.end >= slot.end),
      ),
    )
  );
}
