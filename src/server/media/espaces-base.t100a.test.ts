// T100a, de bout en bout côté base (PGlite) : des tâches d'envoi et de
// suppression en échec, enregistrées avec l'ancien texte (espace ordinaire
// avant « : ») ou avec une espace insécable / fine insécable, lues par la
// médiathèque (`listLibrary`, `mediaStateById`) puis mises en mots comme sur
// la page (`stateLabel`). Anglais : bonne traduction ; français : texte
// reconnu, montré tel qu'enregistré. Un autre client ne voit rien.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, NotFoundError, type DataAccess, type Job } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { IN_USE_IN_XIBO } from "@/worker/jobs/media";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { spaceVariants } from "@/test-utils/espaces";
import { MOV_NEEDS_CONVERSION } from "./formats";
import { DELETE_NEEDS_TEVEE, listLibrary, mediaStateById } from "./library";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = () => ({ data, storageDir: b.deps.config.storageDir });
const CREATED = new Date("2026-10-25T00:00:00Z");

async function failedMedia(clientId: string, name: string, type: Job["type"], error: string, at: Date) {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({
      clientId,
      name,
      type: "video",
      sizeBytes: 10,
      mimeType: "video/mp4",
      createdAt: CREATED,
      ...(type === "delete_media" ? { xiboMediaId: 4200 + at.getUTCMinutes(), deletingAt: at } : {}),
    })
    .returning();
  await b.handle.db.insert(jobs).values({
    clientId,
    type,
    status: "failed",
    payload: { mediaId: row!.id },
    error,
    createdAt: at,
    finishedAt: at,
    createdByRole: "client",
  });
  return row!;
}

describe("médiathèque : tâche en échec enregistrée avec l'une ou l'autre espace", () => {
  it("envoi refusé (MOV) : anglais traduit, français tel qu'enregistré, sous les trois écritures", async () => {
    const variants = spaceVariants(MOV_NEEDS_CONVERSION).all;
    // Juste autour du changement d'heure d'octobre (heure de Paris), dates distinctes.
    const ids: string[] = [];
    for (const [i, error] of variants.entries()) {
      ids.push((await failedMedia(b.ids.A, `Clip ${i}`, "upload_media", error, new Date(Date.UTC(2026, 9, 25, 0, 30 + i)))).id);
    }
    const items = await listLibrary(b.ctx.a, {}, deps());
    for (const [i, id] of ids.entries()) {
      const item = items.find((m) => m.id === id)!;
      expect(item.state).toMatchObject({ kind: "upload_failed", message: variants[i], technical: variants[i] });
      expect(stateLabel(item.state, "fr")).toBe(translate("fr", "mediaState.uploadFailed", { message: variants[i]! }));
      expect(stateLabel(item.state, "en")).toBe(
        translate("en", "mediaState.uploadFailed", { message: translate("en", "mediaError.movNeedsConversion") }),
      );
      // Même lecture pour un seul média (dépôt de fichier).
      expect((await mediaStateById(b.ctx.a, id, deps())).state).toEqual(item.state);
    }
  });

  it("ancien texte MOV (T39) déjà en base : texte actuel en français, traduit en anglais", async () => {
    const former =
      "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.";
    for (const [i, error] of spaceVariants(former).all.entries()) {
      const m = await failedMedia(b.ids.A, `Ancien ${i}`, "upload_media", error, new Date(Date.UTC(2026, 2, 29, 0, 59 + i)));
      const { state } = await mediaStateById(b.ctx.a, m.id, deps());
      expect(state).toMatchObject({ kind: "upload_failed", message: MOV_NEEDS_CONVERSION, technical: error });
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.uploadFailed", { message: translate("en", "mediaError.movNeedsConversion") }),
      );
    }
  });

  it("suppression refusée par Xibo : « l'équipe Tevee doit vérifier » sous les trois écritures", async () => {
    for (const [i, error] of spaceVariants(IN_USE_IN_XIBO).all.entries()) {
      const m = await failedMedia(b.ids.A, `Affiche ${i}`, "delete_media", error, new Date(Date.UTC(2026, 9, 25, 1, i)));
      const { state } = await mediaStateById(b.ctx.a, m.id, deps());
      expect(state).toMatchObject({ kind: "delete_failed", message: DELETE_NEEDS_TEVEE, blocked: true });
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.deleteNeedsTevee") }),
      );
    }
  });

  it("texte inconnu en base : message générique, jamais le texte de la tâche", async () => {
    const near = MOV_NEEDS_CONVERSION.replace(/\s:/, ":");
    const m = await failedMedia(b.ids.A, "Voisin", "upload_media", near, new Date(Date.UTC(2026, 9, 25, 2, 0)));
    const { state } = await mediaStateById(b.ctx.a, m.id, deps());
    expect(state).toMatchObject({ kind: "upload_failed", message: translate("fr", "mediaError.uploadFailedGeneric"), technical: near });
    expect(stateLabel(state, "en")).toBe(
      translate("en", "mediaState.uploadFailed", { message: translate("en", "mediaError.uploadFailedGeneric") }),
    );
  });

  it("isolation : un autre client ne voit ni le média ni son message", async () => {
    const [error] = spaceVariants(MOV_NEEDS_CONVERSION).all;
    const m = await failedMedia(b.ids.A, "Clip de A", "upload_media", error, new Date(Date.UTC(2026, 9, 25, 3, 0)));
    expect((await listLibrary(b.ctx.b, {}, deps())).map((item) => item.id)).not.toContain(m.id);
    await expect(mediaStateById(b.ctx.b, m.id, deps())).rejects.toThrow(NotFoundError);
  });
});
