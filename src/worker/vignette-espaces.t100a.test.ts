// T100a : reprise des vignettes manquées faute de place (T73). La tâche
// d'envoi enregistre l'étape « Vignette : non créée (plus assez de place sur
// le serveur) » ; `scheduleThumbnailRetries` la cherche dans le JSON des
// étapes. L'étape doit être trouvée quelle que soit l'espace avant « : »
// (tâche déjà en base avec une espace ordinaire, ou écrite avec une espace
// insécable / fine insécable), une seule tâche de reprise par média, jamais
// pour un libellé voisin, et toujours pour le client du média.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { jobs, media } from "@/server/db/schema";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { scheduleThumbnailRetries } from "./jobs/media";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const REST = "non créée (plus assez de place sur le serveur)";
// Changement d'heure de mars (heure de Paris) : dates distinctes, sans ambiguïté.
const AT = Date.UTC(2026, 2, 29, 0, 50);
let n = 0;

/** Média envoyé à Xibo sans vignette, dont la tâche d'envoi réussie porte l'étape `label`. */
async function sentWithoutThumbnail(clientId: string, label: string) {
  n += 1;
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name: `Média ${n}`, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 9000 + n })
    .returning();
  await b.handle.db.insert(jobs).values({
    clientId,
    type: "upload_media",
    status: "succeeded",
    payload: { mediaId: row!.id },
    steps: [
      { key: "thumbnail", label, status: "skipped" },
      { key: "upload", label: "Envoi", status: "succeeded" },
    ],
    createdAt: new Date(AT + n * 60_000),
    finishedAt: new Date(AT + n * 60_000),
    createdByRole: "client",
  });
  return row!.id;
}

const retries = async (mediaId: string) =>
  (
    await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "upload_media"), eq(jobs.status, "pending")))
  ).filter((j) => j.payload.mediaId === mediaId && j.payload.thumbnailRetry === true);

describe("reprise des vignettes : libellé trouvé quelle que soit l'espace avant « : »", () => {
  it("espace ordinaire (ancien), insécable, fine insécable : une tâche de reprise chacun, sans doublon", async () => {
    const ids = [
      await sentWithoutThumbnail(b.ids.A, `Vignette : ${REST}`),
      await sentWithoutThumbnail(b.ids.A, `Vignette${NBSP}: ${REST}`),
      await sentWithoutThumbnail(b.ids.B, `Vignette${NNBSP}: ${REST}`),
    ];
    await scheduleThumbnailRetries(b.deps);
    await scheduleThumbnailRetries(b.deps);
    for (const [i, id] of ids.entries()) {
      const found = await retries(id);
      expect(found, `écriture ${i}`).toHaveLength(1);
      // Pour le client du média, jamais un autre.
      expect(found[0]!.clientId).toBe(i === 2 ? b.ids.B : b.ids.A);
      expect(found[0]!.createdByRole).toBe("system");
    }
  });

  it("libellé voisin ou autre raison : pas de reprise", async () => {
    const ids = [
      await sentWithoutThumbnail(b.ids.A, `Vignette: ${REST}`),
      await sentWithoutThumbnail(b.ids.A, `Vignette\t: ${REST}`),
      await sentWithoutThumbnail(b.ids.A, `Vignette\u2009: ${REST}`),
      await sentWithoutThumbnail(b.ids.A, `Vignette  : ${REST}`),
      await sentWithoutThumbnail(b.ids.A, "Vignette : non créée (fichier illisible)"),
      await sentWithoutThumbnail(b.ids.A, `vignette : ${REST}`),
    ];
    await scheduleThumbnailRetries(b.deps);
    for (const id of ids) expect(await retries(id)).toEqual([]);
  });

  it("média en cours de suppression : pas de reprise, même avec l'espace insécable", async () => {
    const deleting = await sentWithoutThumbnail(b.ids.A, `Vignette${NBSP}: ${REST}`);
    await b.handle.db.update(media).set({ deletingAt: new Date(AT) }).where(eq(media.id, deleting));
    await scheduleThumbnailRetries(b.deps);
    expect(await retries(deleting)).toEqual([]);
  });
});
