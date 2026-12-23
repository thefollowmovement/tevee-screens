// QA T100b : messages média écrits par le worker AVANT T100b (espace ordinaire
// avant « : ; ») ou avec une fine insécable, déjà en base, lus par la
// médiathèque puis mis en mots comme sur la page. Anglais : la bonne
// traduction (jamais le message vague) ; français : texte tel qu'enregistré ;
// un autre client ne voit rien. Le texte écrit maintenant a l'espace insécable.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, NotFoundError, type DataAccess, type Job } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { IN_USE_IN_XIBO, VIDEO_UNREADABLE } from "@/worker/jobs/media";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { spaceVariants } from "@/test-utils/espaces";
import { mediaInUseText } from "./delete";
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
const CREATED = new Date("2026-03-29T00:00:00Z");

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
      ...(type === "delete_media" ? { xiboMediaId: 5100 + at.getUTCMinutes(), deletingAt: at } : {}),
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

/** Clés sans paramètre : leur texte anglais est connu à l'avance. */
type UploadKey = "mediaError.videoBroken" | "mediaError.fileMissing" | "mediaError.videoTooLong";

const UPLOAD_CASES: [string, string, UploadKey][] = [
  ["vidéo abîmée", VIDEO_UNREADABLE, "mediaError.videoBroken"],
  ["fichier introuvable", translate("fr", "mediaError.fileMissing"), "mediaError.fileMissing"],
  [
    "vidéo trop longue",
    "La vidéo est trop longue à préparer (plus de 20 min)\u00a0: raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.",
    "mediaError.videoTooLong",
  ],
];

describe("QA T100b — envoi en échec, texte enregistré avec l'une des trois espaces", () => {
  it.each(UPLOAD_CASES)("%s : nouveau texte à l'insécable, anglais traduit, autre client exclu", async (_label, current, key) => {
    expect(current).toMatch(/\u00a0[;:]/);
    expect(current).not.toMatch(/ [;:?!]/);
    const variants = spaceVariants(current).all;
    const ids: string[] = [];
    // Autour du changement d'heure de mars (heure de Paris).
    for (const [i, error] of variants.entries()) {
      ids.push((await failedMedia(b.ids.A, `Clip ${i}`, "upload_media", error, new Date(Date.UTC(2026, 2, 29, 0, 59 + i)))).id);
    }
    const items = await listLibrary(b.ctx.a, {}, deps());
    for (const [i, id] of ids.entries()) {
      const item = items.find((m) => m.id === id)!;
      expect(item.state).toMatchObject({ kind: "upload_failed", message: variants[i] });
      expect(stateLabel(item.state, "fr")).toBe(translate("fr", "mediaState.uploadFailed", { message: variants[i]! }));
      const en = stateLabel(item.state, "en");
      expect(en).toBe(translate("en", "mediaState.uploadFailed", { message: translate("en", key) }));
      expect(en).not.toContain(translate("en", "mediaError.uploadFailedGeneric"));
      expect((await mediaStateById(b.ctx.a, id, deps())).state).toEqual(item.state);
    }
    const seenByB = (await listLibrary(b.ctx.b, {}, deps())).map((item) => item.id);
    for (const id of ids) {
      expect(seenByB).not.toContain(id);
      await expect(mediaStateById(b.ctx.b, id, deps())).rejects.toThrow(NotFoundError);
    }
  });
});

describe("QA T100b — suppression en échec, texte enregistré avec l'une des trois espaces", () => {
  it("média encore utilisé (notre base) : message précis dans les deux langues", async () => {
    const current = mediaInUseText([{ kind: "screen", id: "s1", name: "Vitrine" }]);
    expect(current).toMatch(/\u00a0:/);
    expect(current).toMatch(/\u00a0;/);
    const variants = spaceVariants(current).all;
    for (const [i, error] of variants.entries()) {
      const m = await failedMedia(b.ids.A, `Affiche ${i}`, "delete_media", error, new Date(Date.UTC(2026, 9, 25, 0, 59 + i)));
      const { state } = await mediaStateById(b.ctx.a, m.id, deps());
      expect(state).toMatchObject({ kind: "delete_failed", message: error });
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.stillUsed") }),
      );
      await expect(mediaStateById(b.ctx.b, m.id, deps())).rejects.toThrow(NotFoundError);
    }
  });

  it("refus de Xibo (encore utilisé chez lui) : « l'équipe Tevee doit vérifier », jamais le message vague", async () => {
    expect(IN_USE_IN_XIBO).toMatch(/\u00a0:/);
    for (const [i, error] of spaceVariants(IN_USE_IN_XIBO).all.entries()) {
      const m = await failedMedia(b.ids.A, `Logo ${i}`, "delete_media", error, new Date(Date.UTC(2026, 9, 25, 1, 10 + i)));
      const { state } = await mediaStateById(b.ctx.a, m.id, deps());
      expect(state).toMatchObject({ kind: "delete_failed", message: DELETE_NEEDS_TEVEE });
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.deleteNeedsTevee") }),
      );
    }
  });
});
