// Jobs de la médiathèque, tour 3 : suppression quand Xibo répond de façon
// incertaine (5xx, coupure, délai sur un DELETE). L'état « en cours de
// suppression » n'est levé que si le média relié est sûrement encore dans
// Xibo ; un média disparu de Xibo termine sa suppression ; dans le doute,
// l'état est gardé. Levée manuelle (`unmarkDeleting`) réservée à l'admin
// global, et refusée tant qu'une tâche de suppression est active.
import { stat } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  createDataAccess,
  MEDIA_BEING_DELETED,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { auditLog, campaigns, jobs, media as mediaTable, screenItems } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await closeSharedDatabase();
});

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
});
const run = () => runNextJob(b.deps, handlers());
const runAll = async (max = 10) => {
  for (let i = 0; i < max && (await run()); i++) {
    // jusqu'à ce qu'il n'y ait plus rien à faire
  }
};
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const xiboMedia = () => [...b.mock.state.media.values()];
const storageFile = (mediaId: string) => path.join(b.deps.config.storageDir, `media/${mediaId}.png`);
const exists = (file: string) => stat(file).then(() => true, () => false);
const deleteRequests = (xiboMediaId: number) =>
  b.mock.requests().filter((r) => r.method === "DELETE" && r.path === `/api/library/${xiboMediaId}`).length;
const actingAsA = (): AccessContext => ({ userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A });

async function uploaded() {
  const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, serviceDeps());
  await runAll();
  const row = (await mediaRow(media.id))!;
  expect(row.xiboMediaId).not.toBeNull();
  return row;
}

async function newCampaign() {
  const [campaign] = await b.handle.db
    .insert(campaigns)
    .values({ clientId: b.ids.A, name: "Soldes", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "replace" })
    .returning();
  return campaign!;
}

/** Toute nouvelle utilisation du média est refusée (écran, campagne, diffusion express). */
async function expectNoUsePossible(mediaId: string, campaignId: string) {
  await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId, position: 0 })).rejects.toThrow(MEDIA_BEING_DELETED);
  await expect(data.campaigns.setMedia(b.ctx.a, campaignId, [mediaId])).rejects.toThrow(MEDIA_BEING_DELETED);
  // T10b1 : par le service, seul chemin de création ouvert au client.
  await expect(
    data.expressBroadcasts.createWithSyncJob(b.ctx.a, {
      mediaId,
      startsAt: new Date("2026-10-25T00:30:00Z"),
      endsAt: new Date("2026-10-25T02:30:00Z"),
      screenIds: [b.ids.screen1],
    }),
  ).rejects.toThrow(MEDIA_BEING_DELETED);
}

/** Rien d'incohérent : ni ligne, ni utilisation, ni fichier, ni média Xibo. */
async function expectFullyDeleted(mediaId: string, campaignId: string) {
  expect(await mediaRow(mediaId)).toBeUndefined();
  expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.mediaId, mediaId))).toEqual([]);
  expect(await data.campaigns.listMedia(b.ctx.a, campaignId)).toEqual([]);
  expect(await exists(storageFile(mediaId))).toBe(false);
  expect(xiboMedia()).toHaveLength(0);
}

describe("suppression : DELETE à la réponse incertaine", () => {
  it("DELETE exécuté par Xibo puis réponse en erreur : vérifié par une lecture, suppression terminée dans la même tentative", async () => {
    const media = await uploaded();
    const campaign = await newCampaign();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, afterHandler: true, times: 1 });
    await run();
    expect(await jobRow(job.id)).toMatchObject({ status: "succeeded", attempts: 0, resultUncertain: false });
    expect(deleteRequests(media.xiboMediaId!)).toBe(1);
    await expectFullyDeleted(media.id, campaign.id);
  });

  it("DELETE exécuté puis erreur, et lecture de contrôle en échec : état gardé entre les deux tentatives (aucune utilisation possible), puis suppression complète", async () => {
    const media = await uploaded();
    const campaign = await newCampaign();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, afterHandler: true, times: 1 });
    // 1re lecture (recherche des copies) normale, 2e (contrôle après le DELETE) en panne.
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1, times: 1 });
    await run();

    const between = await jobRow(job.id);
    expect(between).toMatchObject({ status: "pending", attempts: 1, resultUncertain: true });
    const row = (await mediaRow(media.id))!;
    expect(row.deletingAt).not.toBeNull();
    expect(xiboMedia()).toHaveLength(0); // Xibo l'a bien supprimé…
    await expectNoUsePossible(media.id, campaign.id); // … donc aucune utilisation ne doit être possible.
    // Le client ne peut pas lever l'état lui-même, l'admin non plus tant que la tâche est active.
    await expect(data.media.unmarkDeleting(b.ctx.a, media.id)).rejects.toThrow(AccessDeniedError);
    await expect(data.media.unmarkDeleting(b.ctx.admin, media.id)).rejects.toThrow(ValidationError);
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();

    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    await expectFullyDeleted(media.id, campaign.id);
  });

  it("DELETE en 500 sans effet (média encore présent) : état levé, nouvelle tentative qui aboutit", async () => {
    const media = await uploaded();
    const campaign = await newCampaign();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, times: 1 });
    await run();

    const between = await jobRow(job.id);
    expect(between).toMatchObject({ status: "pending", attempts: 1, resultUncertain: false });
    expect(between.error).toMatch(/toujours dans la médiathèque/);
    const row = (await mediaRow(media.id))!;
    expect(row).toMatchObject({ deletingAt: null, xiboMediaId: media.xiboMediaId });
    expect(xiboMedia().map((m) => m.mediaId)).toEqual([media.xiboMediaId]);

    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(deleteRequests(media.xiboMediaId!)).toBe(2);
    await expectFullyDeleted(media.id, campaign.id);
  });

  it("DELETE coupé (réseau) sans effet : même chose, état levé puis nouvelle tentative", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", network: true, times: 1 });
    await run();
    expect(await jobRow(job.id)).toMatchObject({ status: "pending", resultUncertain: false });
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
  });

  it("DELETE incertain et lecture de contrôle en échec : état gardé ; Xibo revenu, la tentative suivante termine", async () => {
    const media = await uploaded();
    const campaign = await newCampaign();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, times: 1 });
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1, times: 1 });
    await run();

    expect(await jobRow(job.id)).toMatchObject({ status: "pending", resultUncertain: true });
    const row = (await mediaRow(media.id))!;
    expect(row.deletingAt).not.toBeNull();
    expect(row.xiboMediaId).toBe(media.xiboMediaId);
    expect(xiboMedia()).toHaveLength(1);
    await expectNoUsePossible(media.id, campaign.id);

    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    await expectFullyDeleted(media.id, campaign.id);
  });

  it("DELETE incertain puis Xibo illisible jusqu'au bout : la tâche échoue, l'état reste ; l'admin global le lève ensuite", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500 });
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1 });
    await runAll();

    expect((await jobRow(job.id)).status).toBe("failed");
    const row = (await mediaRow(media.id))!;
    expect(row.deletingAt).not.toBeNull();
    expect(row.xiboMediaId).toBe(media.xiboMediaId);
    expect(await exists(storageFile(media.id))).toBe(true);
    expect(xiboMedia()).toHaveLength(1);
    // Ni le client ni l'admin « dans l'espace » ne peuvent lever l'état.
    await expect(data.media.unmarkDeleting(b.ctx.a, media.id)).rejects.toThrow(AccessDeniedError);
    await expect(data.media.unmarkDeleting(actingAsA(), media.id)).rejects.toThrow(AccessDeniedError);
    // L'admin global le peut (après vérification dans Xibo), plus aucune tâche n'est active.
    await data.media.unmarkDeleting(b.ctx.admin, media.id);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.delete_cancelled"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: b.ids.admin, clientId: b.ids.A, targetId: media.id });
    b.mock.clearFaults();
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).resolves.toBeDefined();
  });

  it("tentative indécise, puis Xibo refuse (média utilisé chez lui, donc présent) : état levé, échec lisible", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, times: 1 });
    b.mock.control({ type: "http", path: "/api/library", method: "GET", status: 500, skip: 1, times: 1 });
    await run();
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 422, times: 1 });
    await run();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/encore utilisé sur un écran/);
    expect((await mediaRow(media.id))!).toMatchObject({ deletingAt: null, xiboMediaId: media.xiboMediaId });
  });

  it("DELETE en 500 à chaque essai, média confirmé présent à chaque fois : échec final, média intact et utilisable", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500 });
    await runAll();
    expect((await jobRow(job.id)).status).toBe("failed");
    expect(deleteRequests(media.xiboMediaId!)).toBe(b.deps.config.jobMaxAttempts);
    const row = (await mediaRow(media.id))!;
    expect(row).toMatchObject({ deletingAt: null, xiboMediaId: media.xiboMediaId });
    expect(await exists(storageFile(media.id))).toBe(true);
    expect(xiboMedia().map((m) => m.mediaId)).toEqual([media.xiboMediaId]);
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).resolves.toBeDefined();
  });
});

describe("état « en cours de suppression » : qui peut le lever", () => {
  it("unmarkDeleting : refusé au client (le sien : refusé ; celui d'un autre : introuvable) et à l'admin dans l'espace du client", async () => {
    const media = await uploaded();
    await b.handle.db.update(mediaTable).set({ deletingAt: new Date() }).where(eq(mediaTable.id, media.id));
    await expect(data.media.unmarkDeleting(b.ctx.a, media.id)).rejects.toThrow(AccessDeniedError);
    await expect(data.media.unmarkDeleting(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    await expect(data.media.unmarkDeleting(actingAsA(), media.id)).rejects.toThrow(AccessDeniedError);
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    // Sans tâche active, l'admin global le peut.
    await data.media.unmarkDeleting(b.ctx.admin, media.id);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
  });

  it("unmarkDeleting : refusé à l'admin global tant qu'une tâche de suppression est active (en attente, en cours ou en attente de nouvel essai)", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    for (const status of ["pending", "running", "waiting"] as const) {
      await b.handle.db.update(jobs).set({ status }).where(eq(jobs.id, job.id));
      await expect(data.media.unmarkDeleting(b.ctx.admin, media.id)).rejects.toThrow(ValidationError);
      expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    }
  });

  it("la tâche de suppression d'un AUTRE client sur le même identifiant ne bloque pas (et ne débloque pas) ce média", async () => {
    const media = await uploaded();
    await b.handle.db.update(mediaTable).set({ deletingAt: new Date() }).where(eq(mediaTable.id, media.id));
    await b.handle.db
      .insert(jobs)
      .values({ type: "delete_media", clientId: b.ids.B, createdByRole: "client", payload: { mediaId: media.id } });
    await data.media.unmarkDeleting(b.ctx.admin, media.id);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
  });

  it("demande de suppression atomique : si la tâche ne peut pas être créée, le média n'est pas marqué", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, serviceDeps());
    // L'envoi est encore à faire : une tâche active existe déjà sur ce média.
    await expect(data.media.requestDeletion(b.ctx.a, media.id)).rejects.toThrow();
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media")))).toHaveLength(0);
  });

  it("demande de suppression : un autre client ne peut ni marquer ni créer de tâche sur ce média", async () => {
    const media = await uploaded();
    await expect(data.media.requestDeletion(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media")))).toHaveLength(0);
  });
});
