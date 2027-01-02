// Prépare des données de test pour la diffusion express par le service (T10b1).
//
// RÉSERVÉ AUX TESTS : depuis T10b1, `expressBroadcasts.create` / `update` bruts
// sont réservés à l'admin global ; un client passe par `createWithSyncJob`, qui
// exige un média déjà envoyé à Xibo et des écrans préparés. Cette fonction
// écrit ces deux conditions directement en base (accès système), sans Xibo.
import "server-only";
import { eq, inArray } from "drizzle-orm";
import type { Database } from "@/server/db";
import { jobs, media, screens } from "@/server/db/schema";

let next = 70_000;

/**
 * Médias marqués « envoyés » (numéro Xibo factice) et écrans marqués
 * « préparés » (playlist factice + tâche `prepare_screen` réussie du client de
 * l'écran). Les écrans doivent déjà être attribués à un client.
 */
export async function makeExpressReady(
  db: Database,
  input: { mediaIds?: readonly string[]; screenIds?: readonly string[] },
): Promise<void> {
  for (const id of input.mediaIds ?? []) {
    const [row] = await db.select().from(media).where(eq(media.id, id));
    if (row && row.xiboMediaId === null) await db.update(media).set({ xiboMediaId: next++ }).where(eq(media.id, id));
  }
  const ids = [...(input.screenIds ?? [])];
  if (ids.length === 0) return;
  for (const row of await db.select().from(screens).where(inArray(screens.id, ids))) {
    if (!row.clientId) throw new Error(`écran ${row.id} non attribué : impossible de le préparer`);
    await db
      .update(screens)
      .set({
        xiboPlaylistId: row.xiboPlaylistId ?? next++,
        xiboDisplayGroupId: row.xiboDisplayGroupId ?? next++,
      })
      .where(eq(screens.id, row.id));
    await db.insert(jobs).values({
      clientId: row.clientId,
      type: "prepare_screen",
      status: "succeeded",
      createdByRole: "admin",
      payload: { screenId: row.id },
    });
  }
}
