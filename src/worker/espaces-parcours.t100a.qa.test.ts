// QA T100a : parcours de bout en bout contre le Xibo simulé et PGlite. Les
// textes français sont écrits par le VRAI worker, relus par les pages en
// français et en anglais ; puis réécrits en base sous les trois écritures
// (espace ordinaire : tâches d'avant T100b ; insécable ou fine insécable) et
// relus de nouveau : même sens, même traduction. Un autre client ne voit rien.
// Depuis T100b, une partie de ces textes est écrite avec l'espace insécable.
import { rm } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate, translateRef } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { loadDriftsPage } from "@/server/admin/drifts";
import { loadAdminScreen } from "@/server/admin/overview";
import { RECONCILE_XIBO_FAILED } from "@/server/admin/reconcile-check";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable, screens, type JobStep } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { listLibrary, mediaStateById } from "@/server/media/library";
import { mediaFilePath } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { PUBLISH_MEDIA_NOT_READY } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { CAPTURE_GAVE_UP_OFFLINE } from "@/server/screens/capture-errors";
import { loadScreenCard } from "@/server/screens/overview";
import { requestScreenshot } from "@/server/screens/screenshot";
import { NBSP, NNBSP, spaceVariants, withSpaceBeforeSigns } from "@/test-utils/espaces";
import { recordHeartbeat } from "./heartbeat";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createDeleteMediaHandler, createUploadMediaHandler, IN_USE_IN_XIBO } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ screenshotGiveUpAfterMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const HANDLERS: JobHandlers = {
  ...JOB_HANDLERS,
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
};
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
async function runAll(max = 40) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(b.deps, HANDLERS))) return;
}
const setError = (id: string, error: string) => b.handle.db.update(jobs).set({ error }).where(eq(jobs.id, id));
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const libDeps = () => ({ data, storageDir: b.deps.config.storageDir });

/** Les deux réécritures « après T100b » d'un texte écrit aujourd'hui par le worker. */
function rewritten(text: string): string[] {
  const { nbsp, nnbsp } = spaceVariants(text);
  return [nbsp, nnbsp];
}

describe("médiathèque : échec écrit par le worker, relu en français et en anglais", () => {
  it("fichier introuvable au moment de l'envoi : texte du worker reconnu, puis réécrit avec l'insécable", async () => {
    const { media, job: upload } = await importMedia(b.ctx.a, { fileName: "Menu : midi.png", buffer: MAGIC.png() }, serviceDeps());
    await rm(path.join(b.deps.config.storageDir, mediaFilePath(media)!));
    await runAll();
    const failed = await job(upload.id);
    expect(failed.status).toBe("failed");
    const workerText = failed.error!;
    // Depuis T100b, le worker écrit le texte du dictionnaire (espace insécable) ; l'ancien texte (espace ordinaire) reste en base.
    expect(workerText).toBe(translate("fr", "mediaError.fileMissing"));

    for (const error of spaceVariants(workerText).all) {
      await setError(upload.id, error);
      const { state } = await mediaStateById(b.ctx.a, media.id, libDeps());
      expect(state, JSON.stringify(error)).toMatchObject({ kind: "upload_failed", message: error, technical: error });
      expect(stateLabel(state, "fr")).toBe(translate("fr", "mediaState.uploadFailed", { message: error }));
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.uploadFailed", { message: translate("en", "mediaError.fileMissing") }),
      );
      // Liste de la médiathèque : même état.
      expect((await listLibrary(b.ctx.a, {}, libDeps())).find((m) => m.id === media.id)!.state).toEqual(state);
      // Un autre client : ni le média, ni son message.
      expect((await listLibrary(b.ctx.b, {}, libDeps())).map((m) => m.id)).not.toContain(media.id);
      await expect(mediaStateById(b.ctx.b, media.id, libDeps())).rejects.toThrow(NotFoundError);
    }
  });

  it("suppression refusée par Xibo (422) : « l'équipe Tevee doit vérifier », sous les trois écritures", async () => {
    const { media, job: upload } = await importMedia(b.ctx.a, { fileName: "Affiche.png", buffer: MAGIC.png() }, serviceDeps());
    await runAll();
    expect((await job(upload.id)).status).toBe("succeeded");
    const del = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: "/api/library/*", method: "DELETE", status: 422, times: 1 });
    await runAll();
    const failed = await job(del.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(IN_USE_IN_XIBO);
    for (const error of spaceVariants(IN_USE_IN_XIBO).all) {
      await setError(del.id, error);
      const { state } = await mediaStateById(b.ctx.a, media.id, libDeps());
      expect(state, JSON.stringify(error)).toMatchObject({ kind: "delete_failed", message: translate("fr", "mediaError.deleteNeedsTevee") });
      expect(stateLabel(state, "en")).toBe(
        translate("en", "mediaState.deleteFailed", { message: translate("en", "mediaError.deleteNeedsTevee") }),
      );
    }
    // Reconnu par son début (« … encore utilisé ») : un début voisin (autre blanc que les trois espaces) n'est jamais pris pour ce refus.
    await setError(del.id, IN_USE_IN_XIBO.replace("encore utilisé", "encore\u2009utilisé"));
    expect((await mediaStateById(b.ctx.a, media.id, libDeps())).state).toMatchObject({
      kind: "delete_failed",
      message: translate("fr", "mediaError.deleteFailedGeneric"),
    });
  });
});

describe("publication refusée par le worker : nom de média avec « : » ou une espace insécable", () => {
  async function prepareScreen1() {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
  }

  async function makeMedia(name: string) {
    const s = b.mock.state;
    const xiboMediaId = nextId(s, "media");
    s.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: `tevee-media-${xiboMediaId}`,
      mediaType: "image",
      storedAs: `${xiboMediaId}.bin`,
      fileName: "x.png",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
    });
    const [row] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
      .returning();
    return row!;
  }

  for (const name of ["Menu : midi", `Carte${NBSP}: soir ; ${NNBSP}!`, " Promo ? "]) {
    it(`média « ${JSON.stringify(name)} » redevenu pas prêt : nom rendu tel quel, en français et en anglais`, async () => {
      await prepareScreen1();
      const m = await makeMedia(name);
      await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
      const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
      await b.handle.db.update(mediaTable).set({ xiboMediaId: null }).where(eq(mediaTable.id, m.id));
      await runAll();
      const failed = await job(j.id);
      expect(failed.status).toBe("failed");
      expect(failed.error).toBe(PUBLISH_MEDIA_NOT_READY(name));

      // Gabarit réécrit avec l'autre espace, nom du média intact (le nom n'est jamais retouché).
      const template = PUBLISH_MEDIA_NOT_READY("\u0000");
      const variants = ([" ", NBSP, NNBSP] as const).map((space) => withSpaceBeforeSigns(template, space).replace("\u0000", name));
      for (const error of variants) {
        await setError(j.id, error);
        const state = await getPublicationState(b.ctx.a, b.ids.screen1, data);
        expect(state.status).toBe("failed");
        expect(state.messageRef, JSON.stringify(error)).toEqual({ key: "publication.mediaNotReady", params: { name } });
        expect(state.message).toBe(translate("fr", "publication.mediaNotReady", { name }));
        expect(translateRef("en", state.messageRef)).toBe(translate("en", "publication.mediaNotReady", { name }));
        // Un autre client : l'écran de A n'existe pas pour lui.
        await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
      }
    });
  }
});

describe("capture : écran hors ligne au-delà du délai, échec écrit par le worker", () => {
  it("explication « hors ligne » pour le commerçant, sous les trois écritures ; autre client : introuvable", async () => {
    await syncScreens(b.deps);
    await recordHeartbeat(b.deps, true);
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    // Délai d'abandon à 0 : la demande est abandonnée dès que le temps a avancé.
    b.shift(5_000);
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(CAPTURE_GAVE_UP_OFFLINE);
    await recordHeartbeat(b.deps, true);
    const now = b.deps.now();
    for (const error of spaceVariants(CAPTURE_GAVE_UP_OFFLINE).all) {
      await setError(j.id, error);
      for (const locale of ["fr", "en"] as const) {
        const card = await loadScreenCard(b.ctx.b, b.ids.screen2, now, { data, locale });
        expect(card.capture, `${locale} ${JSON.stringify(error)}`).toEqual({ kind: "failed", note: translate(locale, "capture.failed.offline") });
      }
    }
    await expect(loadScreenCard(b.ctx.a, b.ids.screen2, now, { data })).rejects.toThrow(NotFoundError);
  });
});

describe("préparation d'écran : étape « sautée » écrite par le worker (écran hors ligne)", () => {
  it("anglais traduit, français tel qu'écrit, sous les trois écritures ; un commerçant n'y a pas accès", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen2));
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const done = await job(j.id);
    expect(done.status).toBe("succeeded");
    const collect = done.steps.find((s) => s.key === "collect")!;
    expect(collect.status).toBe("skipped");
    // T102a : texte du worker identique au dictionnaire, espace insécable comprise.
    expect(collect.label).toBe(translateAdmin("fr", "admin.prepare.skipped.collectOffline"));
    // Texte en dur du worker, identique au dictionnaire d'aujourd'hui à l'espace près.
    expect(withSpaceBeforeSigns(collect.label, " ")).toBe(
      withSpaceBeforeSigns(translateAdmin("fr", "admin.prepare.skipped.collectOffline"), " "),
    );
    const now = new Date(b.deps.now().getTime() + 1000);
    for (const label of [collect.label, ...rewritten(collect.label)]) {
      const steps: JobStep[] = done.steps.map((s) => (s.key === "collect" ? { ...s, label } : s));
      await b.handle.db.update(jobs).set({ steps }).where(eq(jobs.id, j.id));
      const en = (await loadAdminScreen(b.ctx.admin, b.ids.screen2, now, { data, locale: "en" })).screen.latestJob!;
      expect(en.steps.find((s) => s.key === "collect")!.label, JSON.stringify(label)).toBe(
        translateAdmin("en", "admin.prepare.skipped.collectOffline"),
      );
      const fr = (await loadAdminScreen(b.ctx.admin, b.ids.screen2, now, { data, locale: "fr" })).screen.latestJob!;
      expect(fr.steps.find((s) => s.key === "collect")!.label).toBe(label);
    }
    for (const ctx of [b.ctx.a, b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.B }]) {
      await expect(loadAdminScreen(ctx, b.ids.screen2, now, { data, locale: "en" })).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});

describe("revérification : Xibo en erreur 500, échec écrit par le worker", () => {
  it("page « Écarts avec Xibo » : « Xibo n'a pas répondu », jamais en double, sous les trois écritures", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    expect((await job(prep.id)).status).toBe("succeeded");
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(RECONCILE_XIBO_FAILED);
    const now = new Date(b.deps.now().getTime() + 1000);
    for (const error of [RECONCILE_XIBO_FAILED, ...rewritten(RECONCILE_XIBO_FAILED)]) {
      await setError(j.id, error);
      for (const locale of ["fr", "en"] as const) {
        const page = await loadDriftsPage(b.ctx.admin, now, { data, locale });
        const group = page.groups.find((g) => g.screenId === b.ids.screen1)!;
        expect(group.check, `${locale} ${JSON.stringify(error)}`).toMatchObject({
          state: "failed",
          text: translateAdmin(locale, "admin.check.xiboFailed"),
        });
      }
    }
    await expect(loadDriftsPage(b.ctx.a, now, { data })).rejects.toThrow();
    await expect(loadDriftsPage({ ...b.ctx.admin, actingAsClientId: b.ids.A }, now, { data })).rejects.toThrow();
  });
});
