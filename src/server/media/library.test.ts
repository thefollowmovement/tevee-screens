// Médiathèque vue par l'interface (T07b) : états des médias, messages sans
// jargon, « Réessayer » contre le Xibo simulé (pannes pilotées par
// /__control/fault), recherche, isolation, médias bloqués en suppression.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, NotFoundError, ValidationError, type AccessContext, type DataAccess, type Job, type Media } from "@/server/auth";
import { jobs, media as mediaTable, screenItems } from "@/server/db/schema";
import { createDeleteMediaHandler, createUploadMediaHandler, IN_USE_IN_XIBO } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia, mediaInUseText } from "./delete";
import { translate } from "@/i18n";
import { MOV_NEEDS_CONVERSION } from "./formats";
import { importMedia, type MediaServiceDeps } from "./import";
import {
  clientMessageForJob,
  DELETE_FAILED_GENERIC,
  DELETE_NEEDS_TEVEE,
  knownMediaMessageKey,
  listBlockedDeletions,
  listLibrary,
  localizeMediaMessage,
  mediaState,
  mediaStateById,
  retryUpload,
  unblockMedia,
  UPLOAD_FAILED_GENERIC,
} from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
});
const run = () => runNextJob(b.deps, handlers());
const runAll = async () => {
  while (await run()) {
    // toutes les tâches prêtes
  }
};
const importAs = (ctx: AccessContext, fileName = "Promo.png") =>
  importMedia(ctx, { fileName, buffer: MAGIC.png() }, deps);
const stateOf = async (ctx: AccessContext, id: string) =>
  (await listLibrary(ctx, {}, deps)).find((i) => i.id === id)?.state;
const actingAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });

/** Panne du Xibo simulé, pilotée par son API de contrôle HTTP. */
async function fault(command: Record<string, unknown>) {
  const response = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
  expect(response.ok).toBe(true);
}
const clearFaults = () => fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });

describe("messages des tâches pour le commerçant", () => {
  const job = (type: Job["type"], error: string | null) => ({ type, error });

  it("message technique (Xibo, code HTTP, chemin d'API) → message générique", () => {
    for (const error of [
      "Xibo est en erreur (code 500) sur POST /api/library.",
      "Erreur interne : l'équipe Tevee a été alertée.",
      "Erreur interne\u00a0: l'équipe Tevee a été alertée.",
      "fetch failed",
      null,
    ]) {
      const message = clientMessageForJob(job("upload_media", error));
      expect(message).toBe(UPLOAD_FAILED_GENERIC);
      expect(message).not.toMatch(/xibo|\/api|\b[45]\d\d\b|layout|widget/i);
    }
    expect(clientMessageForJob(job("delete_media", "Xibo n'a pas supprimé le média (code 503)"))).toBe(DELETE_FAILED_GENERIC);
    expect(clientMessageForJob(job("delete_media", IN_USE_IN_XIBO))).toBe(DELETE_NEEDS_TEVEE);
  });

  it("messages déjà lisibles : affichés tels quels", () => {
    expect(clientMessageForJob(job("upload_media", MOV_NEEDS_CONVERSION))).toBe(MOV_NEEDS_CONVERSION);
    const inUse = "Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord de ces endroits.";
    expect(clientMessageForJob(job("delete_media", inUse))).toBe(inUse);
  });

  it("tâche en échec avant T39 (ancien texte MOV en base) : toujours reconnue, texte actuel dans chaque langue", () => {
    // Écrit en toutes lettres : c'est le texte déjà enregistré dans des tâches.
    const former =
      "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.";
    expect(former).not.toBe(MOV_NEEDS_CONVERSION);
    const shown = clientMessageForJob(job("upload_media", former));
    expect(shown).toBe(MOV_NEEDS_CONVERSION);
    expect(localizeMediaMessage("en", shown)).toBe(translate("en", "mediaError.movNeedsConversion"));
    expect(knownMediaMessageKey(former)).toBe("mediaError.movNeedsConversion");
    expect(localizeMediaMessage("en", former)).toBe(translate("en", "mediaError.movNeedsConversion"));
  });

  it("durée ou liste d'endroits (texte variable du worker) : même sens en anglais, pas « réessayez plus tard » (T39)", () => {
    const tooLong =
      "La vidéo est trop longue à préparer (plus de 20 min) : raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.";
    const inUse = "Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord de ces endroits.";
    expect(localizeMediaMessage("fr", tooLong)).toBe(tooLong);
    expect(localizeMediaMessage("en", tooLong)).toBe(translate("en", "mediaError.videoTooLong"));
    expect(localizeMediaMessage("en", inUse, "mediaError.deleteFailedGeneric")).toBe(translate("en", "mediaError.stillUsed"));
  });

  it("campagne même terminée : dite dans les trois textes du refus ; les refus déjà en base restent reconnus (T40)", () => {
    for (const key of ["mediaActions.confirmText", "mediaActions.inUse", "mediaError.stillUsed"] as const) {
      expect(translate("fr", key), key).toMatch(/campagnes?, même terminées?/);
      expect(translate("en", key), key).toMatch(/in a campaign, even a finished one|campaigns first, even finished campaigns/);
    }
    // Écrit en toutes lettres : texte enregistré par le worker entre T39 et T40.
    const t39 =
      "Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
    const current = mediaInUseText([{ kind: "screen", id: "e1", name: "Vitrine" }]);
    // T161 : la fin de T39 (« … il ne peut pas être supprimé », faux depuis T112) est montrée avec la fin actuelle
    // (le début reste tel qu'il est en base, espace ordinaire avant « : » comprise).
    expect(clientMessageForJob(job("delete_media", t39))).toBe(
      "Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.",
    );
    expect(clientMessageForJob(job("delete_media", current))).toBe(current);
    for (const text of [t39, current]) {
      expect(localizeMediaMessage("en", text, "mediaError.deleteFailedGeneric")).toBe(translate("en", "mediaError.stillUsed"));
    }
  });

  it("aucun message générique ne contient de jargon", () => {
    for (const m of [UPLOAD_FAILED_GENERIC, DELETE_FAILED_GENERIC, DELETE_NEEDS_TEVEE]) {
      expect(m).not.toMatch(/xibo|\/api|code|layout|widget|display/i);
    }
  });
});

describe("état d'un média", () => {
  const base = { xiboMediaId: null, deletingAt: null } as unknown as Media;
  const j = (type: Job["type"], status: Job["status"], error: string | null = null) =>
    ({ type, status, error }) as Job;

  it("cas principaux", () => {
    expect(mediaState(base, j("upload_media", "pending"), j("upload_media", "pending")).kind).toBe("uploading");
    expect(mediaState({ ...base, xiboMediaId: 7 }, j("upload_media", "succeeded"), undefined).kind).toBe("ready");
    expect(mediaState(base, j("upload_media", "failed", "x"), undefined)).toMatchObject({ kind: "upload_failed", technical: "x" });
    expect(mediaState(base, undefined, undefined).kind).toBe("not_sent");
    expect(mediaState({ ...base, deletingAt: new Date() }, j("delete_media", "running"), j("delete_media", "running")).kind).toBe("deleting");
    expect(mediaState({ ...base, deletingAt: new Date() }, j("delete_media", "failed", "y"), undefined)).toMatchObject({
      kind: "delete_failed",
      blocked: true,
    });
    expect(mediaState({ ...base, xiboMediaId: 7 }, j("delete_media", "failed", "y"), undefined)).toMatchObject({
      kind: "delete_failed",
      blocked: false,
    });
  });
});

describe("envoi en échec visible, puis « Réessayer » (Xibo simulé)", () => {
  it("Xibo en panne : tâche en échec affichée sans jargon ; Réessayer après la panne → Prêt", async () => {
    const { media } = await importAs(b.ctx.a);
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("uploading");

    await fault({ type: "http", path: "/api/library", method: "POST", status: 500, times: 10 });
    await runAll();
    for (let i = 0; i < 3; i++) await run();
    const failed = await stateOf(b.ctx.a, media.id);
    expect(failed).toMatchObject({ kind: "upload_failed", message: UPLOAD_FAILED_GENERIC });
    // Le détail reste disponible pour l'équipe Tevee.
    expect(failed?.kind === "upload_failed" && failed.technical).toMatch(/500/);

    await clearFaults();
    const job = await retryUpload(b.ctx.a, media.id, deps);
    expect(job?.type).toBe("upload_media");
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("uploading");
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    expect([...b.mock.state.media.values()]).toHaveLength(1);
    // Déjà prêt : rien à refaire.
    expect(await retryUpload(b.ctx.a, media.id, deps)).toBeNull();
  });

  it("double clic sur Réessayer : une seule tâche", async () => {
    const { media, job } = await importAs(b.ctx.a);
    await b.handle.db.update(jobs).set({ status: "failed", error: "Xibo est en erreur (code 500)" }).where(eq(jobs.id, job.id));
    const [first, second] = await Promise.all([retryUpload(b.ctx.a, media.id, deps), retryUpload(b.ctx.a, media.id, deps)]);
    expect(first?.id).toBe(second?.id);
    const active = (await b.handle.db.select().from(jobs)).filter((j) => j.status === "pending");
    expect(active).toHaveLength(1);
  });

  it("Réessayer pendant une suppression : refusé", async () => {
    const { media, job } = await importAs(b.ctx.a);
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id));
    await b.handle.db.update(mediaTable).set({ deletingAt: new Date() }).where(eq(mediaTable.id, media.id));
    await expect(retryUpload(b.ctx.a, media.id, deps)).rejects.toThrow(ValidationError);
  });
});

describe("isolation", () => {
  it("B ne voit pas, ne réessaie pas, ne supprime pas le média de A ; l'admin dans l'espace de A ne voit que A", async () => {
    const { media, job } = await importAs(b.ctx.a, "Secret A.png");
    const { media: mediaB } = await importAs(b.ctx.b, "Pain B.png");
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id));

    const seenByB = await listLibrary(b.ctx.b, {}, deps);
    expect(seenByB.map((i) => i.id)).toEqual([mediaB.id]);
    expect(JSON.stringify(seenByB)).not.toContain("Secret A");

    const before = await b.handle.db.select().from(jobs);
    await expect(retryUpload(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(retryUpload(actingAs(b.ids.B), media.id, deps)).rejects.toThrow(NotFoundError);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(before.length);

    const seenByAdminInA = await listLibrary(actingAs(b.ids.A), {}, deps);
    expect(seenByAdminInA.map((i) => i.id)).toEqual([media.id]);
  });

  it("identifiants piégés : « introuvable », jamais une erreur SQL", async () => {
    for (const id of ["", "a\u0000b", "../media/x", "' OR 1=1 --", "x".repeat(5000)]) {
      await expect(retryUpload(b.ctx.a, id, deps)).rejects.toThrow(NotFoundError);
      await expect(unblockMedia(b.ctx.admin, id, deps)).rejects.toThrow(NotFoundError);
    }
  });
});

describe("recherche par nom", () => {
  it("partie du nom, sans tenir compte des majuscules ; %, _ et \\ pris au pied de la lettre", async () => {
    await importAs(b.ctx.a, "Menu du MIDI.png");
    await importAs(b.ctx.a, "Promo 50%.png");
    await importAs(b.ctx.a, "promo_ete.png");
    await importAs(b.ctx.a, "Autre.png");
    await importAs(b.ctx.b, "Menu de B.png");
    const names = async (search: string) => (await listLibrary(b.ctx.a, { search }, deps)).map((i) => i.name).sort();
    expect(await names("midi")).toEqual(["Menu du MIDI.png"]);
    expect(await names("menu")).toEqual(["Menu du MIDI.png"]);
    expect(await names("%")).toEqual(["Promo 50%.png"]);
    expect(await names("_")).toEqual(["promo_ete.png"]);
    expect(await names("\\")).toEqual([]);
    expect(await names("  ")).toHaveLength(4);
    expect(await names("rien du tout")).toEqual([]);
    // Caractères de contrôle retirés (pas d'erreur SQL).
    expect(await names("mi\u0000di")).toEqual(["Menu du MIDI.png"]);
  });
});

describe("suppression bloquée et « Débloquer » (admin global)", () => {
  /**
   * Média envoyé, dont la suppression a échoué en laissant l'état « en cours
   * de suppression » (cas du worker testé en T07a : réponse de Xibo
   * incertaine) : reproduit ici directement en base.
   */
  async function blockedMedia() {
    const { media } = await importAs(b.ctx.a, "Bloqué.png");
    await runAll();
    const job = await deleteMedia(b.ctx.a, media.id, deps);
    await b.handle.db
      .update(jobs)
      .set({ status: "failed", error: "Xibo ne répond pas (délai dépassé). On ne sait pas encore si Xibo a déjà supprimé le média." })
      .where(eq(jobs.id, job.id));
    return media;
  }

  it("visible côté client comme « Échec de la suppression » ; listé et débloquable par l'admin global seulement", async () => {
    const media = await blockedMedia();
    const row = (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id)))[0]!;
    expect(row.deletingAt).not.toBeNull();
    const state = await stateOf(b.ctx.a, media.id);
    expect(state).toMatchObject({ kind: "delete_failed", blocked: true });
    expect(state?.kind === "delete_failed" && state.message).not.toMatch(/xibo|code|\/api/i);

    await expect(listBlockedDeletions(b.ctx.a, deps)).rejects.toThrow(AccessDeniedError);
    await expect(listBlockedDeletions(actingAs(b.ids.A), deps)).rejects.toThrow(AccessDeniedError);
    expect((await listBlockedDeletions(b.ctx.admin, deps)).map((m) => m.id)).toEqual([media.id]);

    await expect(unblockMedia(b.ctx.a, media.id, deps)).rejects.toThrow(AccessDeniedError);
    await expect(unblockMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(unblockMedia(actingAs(b.ids.A), media.id, deps)).rejects.toThrow(AccessDeniedError);
    await unblockMedia(b.ctx.admin, media.id, deps);
    expect(await listBlockedDeletions(b.ctx.admin, deps)).toEqual([]);
    // De nouveau utilisable : la carte repasse à « Prêt » (T14h ; avant, elle
    // restait « Suppression en échec » à cause de l'ancienne tâche).
    expect(await stateOf(b.ctx.a, media.id)).toEqual({ kind: "ready" });
  });

  it("« Réessayer la suppression » après un échec : le média est supprimé", async () => {
    const media = await blockedMedia();
    await deleteMedia(b.ctx.a, media.id, deps);
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("deleting");
    await runAll();
    expect(await stateOf(b.ctx.a, media.id)).toBeUndefined();
    expect([...b.mock.state.media.values()]).toHaveLength(0);
  });

  it("suppression refusée quand le média est utilisé : liste des endroits, rien n'est marqué", async () => {
    const { media } = await importAs(b.ctx.a, "Utilisé.png");
    await runAll();
    await b.handle.db.insert(screenItems).values({ screenId: b.ids.screen1, mediaId: media.id, position: 0 });
    await expect(deleteMedia(b.ctx.a, media.id, deps)).rejects.toMatchObject({ places: ["l'écran « Vitrine »"] });
    const row = (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id)))[0]!;
    expect(row.deletingAt).toBeNull();
  });
});

describe("mediaStateById (dépôt de fichier, T08d)", () => {
  it("même état que la médiathèque : en envoi, échec, prêt ; ignore les tâches des autres médias", async () => {
    const { media } = await importAs(b.ctx.a, "Cible.png");
    const other = await importAs(b.ctx.a, "Autre.png");
    expect((await mediaStateById(b.ctx.a, media.id, deps)).state.kind).toBe("uploading");
    await b.handle.db
      .update(jobs)
      .set({ status: "failed", error: "Xibo est en erreur (code 500)" })
      .where(eq(jobs.id, other.job.id));
    expect((await mediaStateById(b.ctx.a, media.id, deps)).state.kind).toBe("uploading");
    await runAll();
    const ready = await mediaStateById(b.ctx.a, media.id, deps);
    expect(ready.state).toEqual(await stateOf(b.ctx.a, media.id));
    expect(ready.state.kind).toBe("ready");
    expect(ready.media.id).toBe(media.id);
  });

  it("échec d'envoi : message lisible, comme la médiathèque", async () => {
    const { media, job } = await importAs(b.ctx.a);
    await b.handle.db.update(jobs).set({ status: "failed", error: "Xibo est en erreur (code 500)" }).where(eq(jobs.id, job.id));
    const { state } = await mediaStateById(b.ctx.a, media.id, deps);
    expect(state).toMatchObject({ kind: "upload_failed", message: UPLOAD_FAILED_GENERIC });
    expect(state).toEqual(await stateOf(b.ctx.a, media.id));
  });

  it("isolation : le média de A est introuvable pour B ; identifiant invalide refusé", async () => {
    const { media } = await importAs(b.ctx.a);
    await expect(mediaStateById(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(mediaStateById(actingAs(b.ids.B), media.id, deps)).rejects.toThrow(NotFoundError);
    expect((await mediaStateById(actingAs(b.ids.A), media.id, deps)).state.kind).toBe("uploading");
    await expect(mediaStateById(b.ctx.a, "pas-un-id", deps)).rejects.toThrow();
  });
});

describe("screenItems.addOnce (dépôt de fichier, T08d)", () => {
  it("ajoute à la fin une seule fois, même en simultané ; un autre client ne peut rien ajouter", async () => {
    const { media } = await importAs(b.ctx.a);
    await runAll();
    const results = await Promise.all([
      data.screenItems.addOnce(b.ctx.a, b.ids.screen1, media.id),
      data.screenItems.addOnce(b.ctx.a, b.ids.screen1, media.id),
    ]);
    expect(results.filter((r) => r.added)).toHaveLength(1);
    expect(results[0]!.item.id).toBe(results[1]!.item.id);
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen1))).toHaveLength(1);
    // « Ajouter » (mini médiathèque) peut toujours l'ajouter volontairement une seconde fois.
    await data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 1 });
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen1))).toHaveLength(2);

    await expect(data.screenItems.addOnce(b.ctx.b, b.ids.screen1, media.id)).rejects.toThrow(NotFoundError);
    await expect(data.screenItems.addOnce(b.ctx.b, b.ids.screen2, media.id)).rejects.toThrow(NotFoundError);
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, b.ids.screen2))).toHaveLength(0);
  });
});
