// T58c / T68 : reconnaître, dans la playlist Xibo d'un écran, les éléments de
// sa liste PUBLIÉE (`screens.published_items`). Une seule règle pour la
// préparation, l'arrêt (prepare-screen.ts) et le suivi d'une publication dont
// le client est désactivé (publish.ts). Lecture de notre base seulement.
import { and, eq, inArray } from "drizzle-orm";
import type { Screen } from "@/server/auth";
import { media } from "@/server/db/schema";
import type { XiboWidget } from "@/server/xibo";
import type { JobRun } from "./runner";

/**
 * T58c : médias Xibo de chaque élément de la liste PUBLIÉE (l'original et sa
 * version longue). L'instantané ne garde pas le numéro du widget : on reconnaît
 * un élément à son média. Le média est relu dans la médiathèque du client
 * ACTUEL : celui d'un autre client n'est jamais reconnu, même si l'instantané
 * n'avait pas été vidé. Média disparu : aucun numéro, rien ne lui correspond.
 */
export async function publishedXiboMedia(
  run: Pick<JobRun, "job" | "deps">,
  { clientId, publishedItems }: Pick<Screen, "clientId" | "publishedItems">,
): Promise<Set<number>[]> {
  if (clientId === null || clientId !== run.job.clientId || !publishedItems?.length) return [];
  const rows = await run.deps.db
    .select({ id: media.id, original: media.xiboMediaId, loop: media.loopXiboMediaId })
    .from(media)
    .where(and(inArray(media.id, publishedItems.map((p) => p.mediaId)), eq(media.clientId, clientId)));
  return publishedItems.map((p) => {
    const row = rows.find((r) => r.id === p.mediaId);
    return new Set([row?.original, row?.loop].filter((id): id is number => typeof id === "number"));
  });
}

/**
 * Ce widget montre-t-il un élément publié pas encore retrouvé ? Si oui, cet
 * élément est retiré de `missing` (un widget au plus par élément).
 */
export function takePublished(missing: Set<number>[], widget: XiboWidget): boolean {
  const ids = Array.isArray(widget.mediaIds) ? widget.mediaIds.map(Number) : [];
  const found = missing.findIndex((wanted) => ids.length > 0 && ids.every((id) => wanted.has(id)));
  if (found >= 0) missing.splice(found, 1);
  return found >= 0;
}
