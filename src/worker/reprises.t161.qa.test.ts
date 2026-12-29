// QA T161 (tour 1) : parcours de bout en bout contre le Xibo simulé (vrai
// worker). Un média sert à une diffusion express « en échec » (jamais lancée)
// dont le retrait après échec n'est pas fait : sa suppression est refusée et
// l'endroit est nommé « en échec, pas encore retirée des écrans » (fr) /
// “failed, not yet removed from screens” (en) ; Xibo en panne (500) pendant le
// retrait → toujours refusée ; Xibo revenu, nouvel essai automatique réussi →
// suppression acceptée, média parti de la base et du Xibo simulé. Un autre
// client ne voit ni ne supprime rien. Puis : version longue (vidéo répétée)
// envoyée à Xibo pendant la suppression du média → jamais oubliée dans Xibo.
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, type DataAccess, type Media } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, MEDIA_IN_USE_ENDING, MediaInUseError } from "@/server/media/delete";
import { xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { createSyncExpressHandler, EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const HOUR = 3_600_000;
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  state.handle = b.handle;
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b.shift(0);
  await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" }).catch(() => undefined);
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const handlers = () => ({
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
  sync_express: createSyncExpressHandler(),
});
async function run(max = 8) {
  for (let i = 0; i < max && (await runNextJob(b.deps, handlers())); i++);
}
async function fault(body: Record<string, unknown>) {
  const r = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(body) });
  expect(r.ok).toBe(true);
}

const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const inXibo = (name: string) => [...b.mock.state.media.values()].some((m) => m.name === name);

async function uploaded(who: "a" | "b" = "a", fileName = "Promo.png"): Promise<Media> {
  const { media } = await importMedia(b.ctx[who], { fileName, buffer: MAGIC.png() }, deps());
  await run();
  const row = await mediaRow(media.id);
  expect(row!.xiboMediaId).not.toBeNull();
  return row!;
}

async function refused(mediaId: string): Promise<MediaInUseError> {
  const error = await deleteMedia(b.ctx.a, mediaId, deps()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaInUseError);
  expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);
  expect((await mediaRow(mediaId))!.deletingAt).toBeNull();
  return error as MediaInUseError;
}

describe("QA T161 — parcours : diffusion express en échec, puis retirée, puis média supprimé", () => {
  it("refus nommé « en échec » (fr/en) tant que le retrait n'est pas fait, Xibo en panne compris ; accepté après le nouvel essai", async () => {
    const media = await uploaded();
    // Diffusion « en échec » (jamais lancée) : le lancement a peut-être créé un passage, la tâche a échoué.
    const start = new Date("2026-10-25T00:30:00Z"); // 02:30 heure d'été, heure répétée d'octobre
    const [broadcast] = await b.handle.db
      .insert(expressBroadcasts)
      .values({ clientId: b.ids.A, mediaId: media.id, startsAt: start, endsAt: new Date(start.getTime() + HOUR), status: "failed", xiboEventId: null })
      .returning();
    await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: broadcast!.id, screenId: b.ids.screen1 });
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      status: "failed",
      createdByRole: "client",
      payload: { broadcastId: broadcast!.id, syncRequests: 0, eventMaybe: true },
      error: "Xibo ne répond pas.",
      finishedAt: new Date(),
    });

    const first = await refused(media.id);
    expect(first.places.map(plain)).toEqual([
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) (en échec, pas encore retirée des écrans)",
    ]);
    expect(first.placesIn("en").map(plain)).toEqual([
      "express broadcast of Oct 25, 2026, 2:30 AM (summer time) (failed, not yet removed from screens)",
    ]);
    expect(first.message.endsWith(MEDIA_IN_USE_ENDING)).toBe(true);
    expect(first.message).not.toMatch(/terminée, pas encore/);

    // Un autre client : « introuvable », rien n'est écrit.
    await expect(deleteMedia(b.ctx.b, media.id, deps())).rejects.toBeInstanceOf(NotFoundError);
    expect((await mediaRow(media.id))!.deletingAt).toBeNull();

    // Retrait après échec lancé par le worker pendant une panne de Xibo (500 partout sauf le jeton) : il échoue.
    await fault({ type: "http", path: "/api/*", status: 500 });
    const before = b.mock.requests().length;
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await run();
    const tried = b.mock.requests().slice(before).filter((r) => r.path.startsWith("/api/") && !r.path.includes("access_token"));
    expect(tried.length, "le retrait a bien interrogé Xibo").toBeGreaterThan(0);
    const syncJobs = async () =>
      (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).sort((x, y) => +x.createdAt - +y.createdAt);
    expect((await syncJobs()).at(-1)!.status).toBe("failed");
    expect((await refused(media.id)).places.map(plain)).toEqual([
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) (en échec, pas encore retirée des écrans)",
    ]);
    expect(inXibo(xiboMediaName(media.id))).toBe(true);

    // Xibo revenu ; après le délai, nouvel essai automatique, réussi.
    await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
    b.shift(EXPRESS_RETRY_DELAY_MS + 60_000);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await run();
    const last = (await syncJobs()).at(-1)!;
    expect(last.status, last.error ?? "").toBe("succeeded");
    const [row] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast!.id));
    // Toujours « en échec » pour le commerçant (le retrait ne change pas ce qu'il voit).
    expect(row!.status).toBe("failed");

    const job = await deleteMedia(b.ctx.a, media.id, deps());
    await run();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status, done!.error ?? "").toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(inXibo(xiboMediaName(media.id))).toBe(false);
    const [kept] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast!.id));
    expect(kept, "la diffusion reste dans l'historique").toBeDefined();
    expect(kept!.mediaId).toBeNull();
  });

  it("diffusion en échec du client B sur son écran, avec le même nom de fichier : n'empêche pas A de supprimer le sien", async () => {
    const mine = await uploaded("a", "Promo.png");
    const theirs = await uploaded("b", "Promo.png");
    const start = new Date(Date.now() - 3 * HOUR);
    const [ofB] = await b.handle.db
      .insert(expressBroadcasts)
      .values({ clientId: b.ids.B, mediaId: theirs.id, startsAt: start, endsAt: new Date(start.getTime() + HOUR), status: "failed", xiboEventId: null })
      .returning();
    await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: ofB!.id, screenId: b.ids.screen3 });
    await b.handle.db.insert(jobs).values({
      type: "sync_express", clientId: b.ids.B, status: "failed", createdByRole: "client",
      payload: { broadcastId: ofB!.id, syncRequests: 0 }, finishedAt: new Date(),
    });
    const job = await deleteMedia(b.ctx.a, mine.id, deps());
    await run();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status, done!.error ?? "").toBe("succeeded");
    expect(await mediaRow(mine.id)).toBeUndefined();
    // Celui de B reste, bloqué par sa diffusion.
    expect(await mediaRow(theirs.id)).toBeDefined();
    const error = await deleteMedia(b.ctx.b, theirs.id, deps()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaInUseError);
    expect((error as MediaInUseError).places.map(plain)[0]).toMatch(/\(en échec, pas encore retirée des écrans\)$/);
  });
});

describe("QA T161 — suppression d'un média pendant la préparation de sa version longue (Xibo simulé)", () => {
  /** Vidéo du client A déjà envoyée au Xibo simulé. */
  async function video(): Promise<Media> {
    const [row] = await b.handle.db
      .insert(mediaTable)
      .values({ clientId: b.ids.A, name: "Clip", type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
      .returning();
    const xiboMediaId = addToXibo(xiboMediaName(row!.id));
    await b.handle.db.update(mediaTable).set({ xiboMediaId }).where(eq(mediaTable.id, row!.id));
    return { ...row!, xiboMediaId };
  }
  function addToXibo(name: string): number {
    const s = b.mock.state;
    const mediaId = nextId(s, "media");
    s.media.set(mediaId, {
      mediaId, name, mediaType: "video", storedAs: `${mediaId}.mp4`, fileName: `${name}.mp4`, fileSize: 12_000, duration: 2,
      retired: 0, folderId: 1, tags: null, contentType: "video/mp4", bytes: new Uint8Array([1]), released: 1,
    });
    return mediaId;
  }
  /** Ce que fait l'enregistrement de la version longue par une publication (`saveLoop`, condition comprise). */
  const saveLoop = async (mediaId: string, loop: number) =>
    (
      await b.handle.db
        .update(mediaTable)
        .set({ loopXiboMediaId: loop })
        // Même condition que src/worker/jobs/video-loop.ts : jamais sur un média en cours de suppression.
        .where(and(eq(mediaTable.id, mediaId), isNull(mediaTable.loopXiboMediaId), isNull(mediaTable.deletingAt)))
        .returning({ id: mediaTable.id })
    ).length === 1;

  it("version longue enregistrée juste avant la demande de suppression : retirée de Xibo avec l'original", async () => {
    const clip = await video();
    const loop = addToXibo(xiboLoopMediaName(clip.id));
    expect(await saveLoop(clip.id, loop)).toBe(true);
    const job = await deleteMedia(b.ctx.a, clip.id, deps());
    await run();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status, done!.error ?? "").toBe("succeeded");
    expect(await mediaRow(clip.id)).toBeUndefined();
    expect(inXibo(xiboMediaName(clip.id))).toBe(false);
    expect(inXibo(xiboLoopMediaName(clip.id))).toBe(false);
  });

  it("version longue envoyée à Xibo APRÈS la demande (enregistrement refusé) : retrouvée par son nom et retirée", async () => {
    const clip = await video();
    const job = await deleteMedia(b.ctx.a, clip.id, deps());
    const loop = addToXibo(xiboLoopMediaName(clip.id));
    expect(await saveLoop(clip.id, loop), "média en cours de suppression : jamais enregistrée").toBe(false);
    await run();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status, done!.error ?? "").toBe("succeeded");
    expect(await mediaRow(clip.id)).toBeUndefined();
    expect(inXibo(xiboLoopMediaName(clip.id))).toBe(false);
    expect(inXibo(xiboMediaName(clip.id))).toBe(false);
  });

  it("suppression de la ligne seule (`data.media.delete`) : refusée tant qu'une version longue est enregistrée, même concurrente", async () => {
    const clip = await video();
    await b.handle.db.update(mediaTable).set({ xiboMediaId: null }).where(eq(mediaTable.id, clip.id));
    const loop = addToXibo(xiboLoopMediaName(clip.id));
    // Les deux en même temps : selon l'ordre, ou la ligne part (et la version longue n'est jamais enregistrée),
    // ou la version longue est enregistrée (et la ligne reste). Jamais les deux.
    const [deleted, saved] = await Promise.all([
      data.media.delete(b.ctx.a, clip.id).then(
        () => true,
        (e: unknown) => {
          expect((e as Error).message).toBe("Ce média est encore dans Xibo\u00a0: il doit d'abord y être supprimé.");
          return false;
        },
      ),
      saveLoop(clip.id, loop),
    ]);
    expect(deleted && saved).toBe(false);
    expect(deleted || saved).toBe(true);
    expect((await mediaRow(clip.id)) === undefined).toBe(deleted);
  });
});
