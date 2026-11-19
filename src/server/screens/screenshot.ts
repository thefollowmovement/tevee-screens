// Demande de capture d'écran, appelée par la page « Mes écrans » (T05b).
// Passe par la garde : un client ne peut demander une capture que pour ses
// propres écrans (sinon « Écran introuvable »). La capture elle-même est
// faite par le worker (job « screenshot »).
import "server-only";
import { getDataAccess, type AccessContext, type DataAccess, type Job } from "@/server/auth";

export async function requestScreenshot(
  context: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<Job> {
  const screen = await data.screens.get(context, screenId);
  // Une demande déjà en cours pour cet écran suffit : pas de doublon.
  const active = await data.jobs.list(context, { type: "screenshot", activeOnly: true });
  const existing = active.find(
    (job) => job.payload.screenId === screen.id && job.clientId === screen.clientId,
  );
  if (existing) return existing;
  return data.jobs.create(context, {
    type: "screenshot",
    clientId: screen.clientId,
    payload: { screenId: screen.id },
  });
}
