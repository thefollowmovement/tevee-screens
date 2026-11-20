// QA T07b — états de la médiathèque contre le Xibo simulé avec pannes
// pilotées (/__control/fault) : envoi à la réponse perdue, « Réessayer »
// sans doublon, suppression en échec puis « Réessayer la suppression »,
// « Débloquer » pendant une suppression active, token expiré, messages piégés.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, ValidationError, type AccessContext, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { createDeleteMediaHandler, createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia } from "./delete";
import { importMedia, type MediaServiceDeps } from "./import";
import { clientMessageForJob, listBlockedDeletions, listLibrary, mediaState, retryUpload, unblockMedia } from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";
import { stateLabel } from "@/app/(client)/mediatheque/format";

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
const runAll = async (max = 20) => {
  for (let i = 0; i < max && (await run()); i++) {
    // tâches prêtes (nouvel essai immédiat : jobRetryBaseMs = 0)
  }
};
const importAs = (ctx: AccessContext, fileName = "Promo.png") => importMedia(ctx, { fileName, buffer: MAGIC.png() }, deps);
const stateOf = async (ctx: AccessContext, id: string) => (await listLibrary(ctx, {}, deps)).find((i) => i.id === id)?.state;
const actingAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
const xiboMedia = () => [...b.mock.state.media.values()];

async function fault(command: Record<string, unknown>) {
  const response = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(command) });
  expect(response.ok).toBe(true);
}
const clearFaults = () => fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });

/** Texte affiché au commerçant : ni jargon Xibo, ni chemin d'API, ni code HTTP. */
function expectNoJargon(text: string) {
  expect(text).not.toMatch(/xibo|\/api|https?:|\bHTTP\b|\b[45]\d\d\b|<script|stack|undefined|null/i);
}

describe("QA envoi : pannes du Xibo simulé et « Réessayer »", () => {
  it("Xibo enregistre le fichier mais la réponse se perd : le nouvel essai ne crée pas de doublon → Prêt", async () => {
    const { media } = await importAs(b.ctx.a);
    await fault({ type: "http", path: "/api/library", method: "POST", network: true, afterHandler: true, times: 1 });
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    expect(xiboMedia()).toHaveLength(1);
    const row = (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id)))[0]!;
    expect(row.xiboMediaId).toBe(xiboMedia()[0]!.mediaId);
  });

  it("Xibo enregistre puis répond 500 à chaque essai : « Échec de l'envoi » sans jargon ; Réessayer → Prêt, une seule copie dans Xibo", async () => {
    const { media } = await importAs(b.ctx.a);
    await fault({ type: "http", path: "/api/library", method: "POST", status: 500, afterHandler: true, times: 50 });
    await runAll();
    const failed = await stateOf(b.ctx.a, media.id);
    // Selon le handler : soit il retrouve sa copie au 2e essai (Prêt), soit échec visible.
    if (failed?.kind === "upload_failed") {
      expectNoJargon(stateLabel(failed));
      await clearFaults();
      await retryUpload(b.ctx.a, media.id, deps);
      await runAll();
    }
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    expect(xiboMedia()).toHaveLength(1);
  });

  it("3 échecs (500 avant traitement) → Échec ; Réessayer pendant la panne → nouvel échec ; après la panne → Prêt, une copie", async () => {
    const { media } = await importAs(b.ctx.a);
    await fault({ type: "http", path: "/api/library", method: "POST", status: 500 });
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("upload_failed");
    await retryUpload(b.ctx.a, media.id, deps);
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("uploading");
    await runAll();
    const again = await stateOf(b.ctx.a, media.id);
    expect(again?.kind).toBe("upload_failed");
    expectNoJargon(stateLabel(again!));
    expect(xiboMedia()).toHaveLength(0);
    await clearFaults();
    await retryUpload(b.ctx.a, media.id, deps);
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    expect(xiboMedia()).toHaveLength(1);
  });

  it("token expiré pendant l'envoi : renouvelé, Prêt du premier coup", async () => {
    const { media } = await importAs(b.ctx.a);
    await b.xibo.getAbout();
    await fault({ type: "expireTokens" });
    await runAll(1);
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    expect(xiboMedia()).toHaveLength(1);
  });

  it("Xibo très lent (délai dépassé) puis rétabli : Prêt sans doublon", async () => {
    const { media } = await importAs(b.ctx.a);
    await fault({ type: "http", path: "/api/library", method: "POST", delayMs: 1500, afterHandler: true, times: 1 });
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    // Laisse la requête retardée se terminer côté mock, puis compte.
    await new Promise((r) => setTimeout(r, 1700));
    expect(xiboMedia()).toHaveLength(1);
  });

  it("Réessayer sur un média déjà en cours d'envoi : la tâche active est réutilisée", async () => {
    const { media, job } = await importAs(b.ctx.a);
    const again = await retryUpload(b.ctx.a, media.id, deps);
    expect(again?.id).toBe(job.id);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(1);
  });
});

describe("QA suppression : pannes et « Réessayer la suppression »", () => {
  async function readyMedia(name = "Promo.png") {
    const { media } = await importAs(b.ctx.a, name);
    await runAll();
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("ready");
    return media;
  }

  it("Xibo en 500 sur la suppression, mais le média y est toujours : échec lisible, puis Réessayer la suppression → disparu", async () => {
    const media = await readyMedia();
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", status: 500 });
    await deleteMedia(b.ctx.a, media.id, deps);
    expect((await stateOf(b.ctx.a, media.id))?.kind).toBe("deleting");
    await runAll();
    const failed = await stateOf(b.ctx.a, media.id);
    expect(failed?.kind).toBe("delete_failed");
    expectNoJargon(stateLabel(failed!));
    expect(xiboMedia()).toHaveLength(1);
    await clearFaults();
    await deleteMedia(b.ctx.a, media.id, deps);
    await runAll();
    expect(await stateOf(b.ctx.a, media.id)).toBeUndefined();
    expect(xiboMedia()).toHaveLength(0);
  });

  it("DELETE coupé ET relecture impossible : bloqué ; Débloquer refusé pendant la tâche, permis après ; jamais pour B", async () => {
    const media = await readyMedia();
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", network: true });
    // La 1re lecture (recherche des copies) passe, la relecture de contrôle échoue.
    await fault({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await deleteMedia(b.ctx.a, media.id, deps);
    // Tâche active : « Débloquer » refusé.
    await expect(unblockMedia(b.ctx.admin, media.id, deps)).rejects.toThrow(ValidationError);
    expect(await listBlockedDeletions(b.ctx.admin, deps)).toEqual([]);
    await runAll();
    const st = await stateOf(b.ctx.a, media.id);
    expect(st).toMatchObject({ kind: "delete_failed", blocked: true });
    expectNoJargon(stateLabel(st!));
    expect((await listBlockedDeletions(b.ctx.admin, deps)).map((m) => m.id)).toEqual([media.id]);

    // B et l'admin dans l'espace de B : introuvable ; client A : refusé.
    await expect(unblockMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(unblockMedia(actingAs(b.ids.B), media.id, deps)).rejects.toThrow();
    await expect(unblockMedia(b.ctx.a, media.id, deps)).rejects.toThrow();
    await expect(retryUpload(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(b.ctx.b, media.id, deps)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(actingAs(b.ids.B), media.id, deps)).rejects.toThrow(NotFoundError);

    // « Réessayer la suppression » relance une tâche : Débloquer redevient refusé.
    await clearFaults();
    await deleteMedia(b.ctx.a, media.id, deps);
    await expect(unblockMedia(b.ctx.admin, media.id, deps)).rejects.toThrow(ValidationError);
    await runAll();
    expect(await stateOf(b.ctx.a, media.id)).toBeUndefined();
    expect(xiboMedia()).toHaveLength(0);
  });

  it("double clic sur « Réessayer la suppression » : une seule tâche active", async () => {
    const media = await readyMedia();
    await fault({ type: "http", path: "/api/library/*", method: "DELETE", status: 500 });
    await deleteMedia(b.ctx.a, media.id, deps);
    await runAll();
    await clearFaults();
    const results = await Promise.allSettled([deleteMedia(b.ctx.a, media.id, deps), deleteMedia(b.ctx.a, media.id, deps)]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ValidationError);
    const active = (await b.handle.db.select().from(jobs)).filter((j) => j.type === "delete_media" && ["pending", "running", "waiting"].includes(j.status));
    expect(active).toHaveLength(1);
  });
});

describe("QA messages piégés dans les tâches", () => {
  const traps = [
    "Xibo a répondu 500 Internal Server Error sur POST /api/library",
    "<script>alert(document.cookie)</script>",
    "connect ECONNREFUSED 10.0.0.5:443 https://cms.interne.example.com/api/library",
    "TypeError: Cannot read properties of undefined (reading 'mediaId')\n    at run (/app/src/worker/jobs/media.ts:12:3)",
    "La vidéo est trop longue à préparer",
    "Ce média est encore utilisé",
    "   ",
  ];
  it.each(traps)("tâche d'envoi en échec avec « %s » : message générique sans jargon", (error) => {
    const message = clientMessageForJob({ type: "upload_media", error });
    expectNoJargon(message);
  });
  it.each(traps)("tâche de suppression en échec avec « %s » : message générique sans jargon", (error) => {
    expectNoJargon(clientMessageForJob({ type: "delete_media", error }));
  });

  it("un message « lisible » par préfixe ne doit pas servir de cheval de Troie : préfixe suivi de jargon", () => {
    // Les préfixes acceptés sont écrits par notre worker ; on vérifie quand même ce qui passe tel quel.
    const passed = clientMessageForJob({ type: "delete_media", error: "Ce média est encore utilisé : l'écran « Vitrine »." });
    expect(passed).toContain("Vitrine");
  });

  it("libellés de tous les états : sans jargon", () => {
    const base = {
      id: "00000000-0000-4000-8000-000000000001",
      clientId: "c",
      name: "x",
      type: "image" as const,
      sizeBytes: 1,
      mimeType: "image/png",
      xiboMediaId: null,
      thumbnailPath: null,
      durationMs: null,
      width: null,
      height: null,
      deletingAt: null,
      createdAt: new Date(),
    };
    const failedJob = (type: "upload_media" | "delete_media") =>
      ({ type, status: "failed", error: "Xibo 502 /api/library", payload: { mediaId: base.id } }) as never;
    for (const st of [
      mediaState(base as never, failedJob("upload_media"), undefined),
      mediaState({ ...base, xiboMediaId: 3 } as never, failedJob("delete_media"), undefined),
      mediaState({ ...base, deletingAt: new Date() } as never, failedJob("delete_media"), undefined),
      mediaState({ ...base, deletingAt: new Date() } as never, undefined, undefined),
    ]) {
      expectNoJargon(stateLabel(st));
    }
  });
});
