// Demande de capture d'écran, appelée par la page « Mes écrans » (T05b).
// Passe par la garde : un client ne peut demander une capture que pour ses
// propres écrans (sinon « Écran introuvable »). La capture elle-même est
// faite par le worker (job « screenshot »).
import "server-only";
import { getDataAccess, type AccessContext, type DataAccess, type Job, type Screen } from "@/server/auth";
import { CAPTURE_ACTIVE_MAX_AGE_MS } from "./capture-errors";

/** Violation d'un index unique (code PostgreSQL 23505), y compris enveloppée par Drizzle. */
function isUniqueViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && error.code === "23505") return true;
  return "cause" in error && isUniqueViolation(error.cause, depth + 1);
}

async function findActive(context: AccessContext, data: DataAccess, screenId: string, clientId: string | null) {
  const active = await data.jobs.list(context, { type: "screenshot", activeOnly: true });
  return active.find((job) => job.payload.screenId === screenId && job.clientId === clientId);
}

/**
 * Crée (ou réutilise) la demande de capture d'un écran. Une seule demande
 * active par écran : garanti en base par l'index unique partiel
 * `jobs_screenshot_active_idx`, même en cas de double clic simultané.
 */
export async function requestScreenshot(
  context: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<Job> {
  return (await requestScreenshotOnce(context, screenId, data)).job;
}

/**
 * Comme `requestScreenshot`, en disant si la demande vient d'être créée
 * (`created`) ou si une demande était déjà en attente ou en cours pour cet
 * écran (anti-rebond du bouton « Rafraîchir la capture »). Renvoie aussi
 * l'écran lu via la garde.
 *
 * Demande active de plus de 7 jours (worker arrêté longtemps, T14k) : elle est
 * d'abord abandonnée (passée en échec par la garde), puis une nouvelle demande
 * est créée. `now` : horloge du serveur (injectée par les tests), jamais une
 * valeur reçue du navigateur.
 */
export async function requestScreenshotOnce(
  context: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
  now: Date = new Date(),
): Promise<{ job: Job; created: boolean; screen: Screen }> {
  const screen = await data.screens.get(context, screenId);
  let existing = await findActive(context, data, screen.id, screen.clientId);
  if (existing && existing.createdAt.getTime() < now.getTime() - CAPTURE_ACTIVE_MAX_AGE_MS) {
    await data.jobs.abandonStaleScreenshot(context, screen.id, now);
    existing = await findActive(context, data, screen.id, screen.clientId);
  }
  if (existing) return { job: existing, created: false, screen };
  try {
    const job = await data.jobs.create(context, {
      type: "screenshot",
      clientId: screen.clientId,
      payload: { screenId: screen.id },
    });
    return { job, created: true, screen };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Une autre demande vient d'être créée en même temps : on la renvoie.
    const concurrent = await findActive(context, data, screen.id, screen.clientId);
    if (concurrent) return { job: concurrent, created: false, screen };
    throw error;
  }
}
