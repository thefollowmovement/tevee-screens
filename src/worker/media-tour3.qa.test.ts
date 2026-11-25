// QA T07a, tour 3 : demande de suppression atomique (`requestDeletion`) en
// concurrence avec elle-même et avec une utilisation du média, droits des
// autres clients et de l'admin, et limite connue du DELETE retardé au-delà du
// délai du client Xibo. Tests uniquement.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDataAccess,
  MEDIA_BEING_DELETED,
  NotFoundError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { campaigns, jobs, media as mediaTable, screenItems } from "@/server/db/schema";
import { importMedia, MediaInUseError, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";
import { makeExpressReady } from "@/test-utils/express-ready";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(closeSharedDatabase);

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
});
const run = () => runNextJob(b.deps, handlers());
const runAll = async (max = 12) => {
  for (let i = 0; i < max && (await run()); i++) {
    // jusqu'à ce qu'il n'y ait plus rien à faire
  }
};
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const deleteJobs = async (mediaId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).filter((j) => j.payload.mediaId === mediaId);
const xiboCopies = (mediaId: string) => [...b.mock.state.media.values()].filter((m) => m.name === `tevee-media-${mediaId}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const acting = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });

async function uploaded() {
  const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, serviceDeps());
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

const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

// ─── Demandes simultanées ────────────────────────────────────────────────

describe("QA T07a tour 3 — requestDeletion : demandes simultanées", () => {
  it("5 appels directs simultanés : une seule tâche, les autres refusés sans rien écrire", async () => {
    const media = await uploaded();
    const results = await Promise.all(Array.from({ length: 5 }, () => settle(data.media.requestDeletion(b.ctx.a, media.id))));
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    expect(await deleteJobs(media.id)).toHaveLength(1);
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
  });

  it("5 demandes simultanées via deleteMedia (client, admin dans l'espace) : toutes renvoient la même tâche", async () => {
    const media = await uploaded();
    const ctxs = [b.ctx.a, acting(b.ids.A), b.ctx.a, acting(b.ids.A), b.ctx.a];
    const jobsReturned = await Promise.all(ctxs.map((ctx) => deleteMedia(ctx, media.id, serviceDeps())));
    expect(new Set(jobsReturned.map((j) => j.id)).size).toBe(1);
    expect(await deleteJobs(media.id)).toHaveLength(1);
    await runAll();
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(xiboCopies(media.id)).toHaveLength(0);
  });
});

// ─── Utilisation pendant la demande ──────────────────────────────────────

describe("QA T07a tour 3 — utilisation du média pendant la demande de suppression", () => {
  type Use = "écran" | "campagne" | "diffusion";
  const uses: Use[] = ["écran", "campagne", "diffusion"];

  async function employ(kind: Use, mediaId: string, campaignId: string) {
    if (kind === "écran") return data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId, position: 0 });
    if (kind === "campagne") return data.campaigns.setMedia(b.ctx.a, campaignId, [mediaId]);
    // T10b1 : par le service, seul chemin de création ouvert au client (écran préparé dans le test).
    return data.expressBroadcasts.createWithSyncJob(b.ctx.a, {
      mediaId,
      startsAt: new Date("2026-10-25T00:30:00Z"),
      endsAt: new Date("2026-10-25T02:30:00Z"),
      screenIds: [b.ids.screen1],
    });
  }

  for (const kind of uses) {
    for (const order of ["suppression d'abord", "utilisation d'abord"] as const) {
      it(`${kind}, lancés ensemble (${order}) : exactement l'un des deux gagne, état cohérent`, async () => {
        const media = await uploaded();
        const campaign = await newCampaign();
        if (kind === "diffusion") await makeExpressReady(b.handle.db, { screenIds: [b.ids.screen1] });
        // deleteMedia fait deux lectures avant sa transaction : lancé en même temps, l'utilisation
        // gagne toujours. « Suppression d'abord » appelle donc directement la transaction de la garde.
        const del = () =>
          order === "suppression d'abord"
            ? settle(
                data.media.requestDeletion(b.ctx.a, media.id).then((r) => {
                  if (!r.job) throw new MediaInUseError(r.usage.map(() => "usage"));
                  return r.job;
                }),
              )
            : settle(deleteMedia(b.ctx.a, media.id, serviceDeps()));
        const u = () => settle(employ(kind, media.id, campaign.id));
        const [d, x] =
          order === "suppression d'abord"
            ? await Promise.all([del(), u()])
            : await Promise.all([u(), del()]).then(([a, c]) => [c, a] as const);
        // Les deux issues doivent être réellement couvertes : la première lancée gagne.
        expect(d.ok, "la demande lancée en premier gagne").toBe(order === "suppression d'abord");
        expect(d.ok !== x.ok, `suppression ${d.ok ? "acceptée" : "refusée"}, utilisation ${x.ok ? "acceptée" : "refusée"}`).toBe(true);
        const row = (await mediaRow(media.id))!;
        const usage = await data.media.usage(b.ctx.a, media.id);
        if (d.ok) {
          expect((x as { error: Error }).error.message).toBe(MEDIA_BEING_DELETED);
          expect(row.deletingAt).not.toBeNull();
          expect(usage).toEqual([]);
          expect(await deleteJobs(media.id)).toHaveLength(1);
          await runAll();
          expect(await mediaRow(media.id)).toBeUndefined();
          expect(xiboCopies(media.id)).toHaveLength(0);
        } else {
          expect((d as { error: Error }).error).toBeInstanceOf(MediaInUseError);
          expect(row.deletingAt).toBeNull();
          expect(usage).toHaveLength(1);
          expect(await deleteJobs(media.id)).toHaveLength(0);
          expect(xiboCopies(media.id)).toHaveLength(1);
        }
      });
    }
  }
});

// ─── Autre client, admin ─────────────────────────────────────────────────

describe("QA T07a tour 3 — requestDeletion : autres clients et admin", () => {
  it("admin dans l'espace de B : introuvable, rien d'écrit ; dans l'espace de A ou global : tâche rattachée à A", async () => {
    const media = await uploaded();
    await expect(data.media.requestDeletion(acting(b.ids.B), media.id)).rejects.toThrow(NotFoundError);
    await expect(deleteMedia(acting(b.ids.B), media.id, serviceDeps())).rejects.toThrow(NotFoundError);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    expect(await deleteJobs(media.id)).toHaveLength(0);

    const { job } = await data.media.requestDeletion(b.ctx.admin, media.id);
    expect(job).toMatchObject({ type: "delete_media", clientId: b.ids.A, createdByRole: "admin", payload: { mediaId: media.id } });
    await runAll();
    expect(await mediaRow(media.id)).toBeUndefined();
  });

  it("B ne voit pas la tâche de suppression du média de A, et ne peut pas la réutiliser", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await expect(data.jobs.get(b.ctx.b, job.id)).rejects.toThrow(NotFoundError);
    expect((await data.jobs.list(b.ctx.b, { activeOnly: true })).map((j) => j.id)).not.toContain(job.id);
    await expect(deleteMedia(b.ctx.b, media.id, serviceDeps())).rejects.toThrow(NotFoundError);
  });

  it("média de B utilisé, média de A libre : la demande de A n'est pas bloquée par l'usage de B", async () => {
    const mediaA = await uploaded();
    const { media: mediaB } = await importMedia(b.ctx.b, { fileName: "b.png", buffer: MAGIC.png() }, serviceDeps());
    await runAll();
    await data.screenItems.add(b.ctx.b, b.ids.screen2, { mediaId: mediaB.id, position: 0 });
    const { usage, job } = await data.media.requestDeletion(b.ctx.a, mediaA.id);
    expect(usage).toEqual([]);
    expect(job).not.toBeNull();
    await expect(deleteMedia(b.ctx.b, mediaB.id, serviceDeps())).rejects.toBeInstanceOf(MediaInUseError);
    expect((await mediaRow(mediaB.id))!.deletingAt).toBeNull();
  });
});

// ─── Limite connue : DELETE exécuté par Xibo après le délai du client ───

describe("QA T07a tour 3 — DELETE retenu au-delà du délai du client Xibo (limite connue, documentée)", () => {
  it("la suppression aboutit quand personne n'utilise le média entre-temps", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", delayMs: 1500, times: 1 });
    await run(); // délai du client (1 s) dépassé, lecture « encore là » : état levé, nouvel essai
    expect((await jobRow(job.id)).status).toBe("pending");
    await sleep(800); // Xibo exécute enfin le DELETE retenu
    expect(xiboCopies(media.id)).toHaveLength(0);
    await runAll();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
  }, 30_000);

  it("conséquence si le média est réutilisé dans la fenêtre : tâche en échec VISIBLE, l'écran pointe vers un média absent de Xibo", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", delayMs: 1500, times: 1 });
    await run();
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();
    // Fenêtre de la limite connue : le média est de nouveau utilisable.
    await data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 });
    await sleep(800);
    expect(xiboCopies(media.id)).toHaveLength(0);
    await runAll();
    const done = await jobRow(job.id);
    // Jamais un faux « supprimé » : l'échec est visible et explique pourquoi.
    expect(done.status).toBe("failed");
    expect(done.error).toMatch(/encore utilisé/);
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.mediaId, media.id))).toHaveLength(1);
    // État incohérent laissé par la limite (à détecter par T13 / à vérifier par l'équipe) :
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(media.xiboMediaId);
  }, 30_000);
});
