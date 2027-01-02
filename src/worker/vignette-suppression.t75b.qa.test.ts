// QA T75b : supprimer un média pendant que sa vignette est refaite, cas limites :
// deux suppressions en même temps, worker tué au milieu, média encore utilisé,
// gérant d'un seul restaurant, Xibo en panne pendant que la vignette se termine.
import { access, chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, auditLog, jobs, media, restaurants, screenItems, screens } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, MediaInUseError } from "@/server/media/delete";
import { mediaStateById } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { createDeleteMediaHandler, createUploadMediaHandler, scheduleThumbnailRetries } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { ORPHAN_FILE_MAX_AGE_MS, removeOrphanStoredFiles } from "./orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let scratch: string;
const witness = (name: string) => path.join(scratch, name);
const exists = (file: string) => access(file).then(() => true, () => false);

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t75bqa-"));
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }) };
  // « plein » : disque plein. « lent » : note « parti », attend que « lent » disparaisse.
  await writeFile(
    witness("ffmpeg"),
    `#!/bin/sh\nfor last in "$@"; do :; done\nprintf x > "$last"\nif [ -e "${witness("plein")}" ]; then echo "No space left on device" >&2; exit 228; fi\nif [ -e "${witness("lent")}" ]; then : > "${witness("parti")}"; while [ -e "${witness("lent")}" ]; do sleep 0.02; done; fi\n`,
  );
  await chmod(witness("ffmpeg"), 0o755);
});
afterEach(async () => {
  await rm(witness("lent"), { force: true });
  await b.close();
  await rm(scratch, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

const handlers = {
  upload_media: createUploadMediaHandler({ tools: async () => ({ ffmpeg: witness("ffmpeg"), ffprobe: null, canEncodeH264: true }) }),
  delete_media: createDeleteMediaHandler(),
};
const run = () => runNextJob(b.deps, handlers);
const drain = async () => {
  for (let i = 0; i < 20; i++) if (!(await run())) return;
  throw new Error("boucle ?");
};
const row = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const tasks = (type?: "upload_media" | "delete_media") =>
  b.handle.db.select().from(jobs).where(type ? eq(jobs.type, type) : undefined).orderBy(jobs.createdAt, jobs.id);
const files = async () =>
  (await readdir(b.deps.config.storageDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.join(path.basename(e.parentPath), e.name));
const inXibo = (id: string) => [...b.mock.state.media.values()].filter((m) => m.name.includes(id)).length;

/** Média « prêt » sans vignette, dont la tâche de vignette vient d'être créée. */
async function readyWithRetry() {
  await writeFile(witness("plein"), "");
  const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
  await run();
  await rm(witness("plein"));
  await scheduleThumbnailRetries(b.deps);
  expect((await tasks()).at(-1)).toMatchObject({ type: "upload_media", status: "pending", payload: { mediaId: m.id, thumbnailRetry: true } });
  return m.id;
}
/** La tâche de vignette tourne, arrêtée au milieu de ffmpeg ; `finish` la laisse se terminer. */
async function thumbnailRunning() {
  await writeFile(witness("lent"), "");
  const done = run();
  await vi.waitFor(async () => expect(await exists(witness("parti"))).toBe(true), { timeout: 20_000 });
  return async () => {
    await rm(witness("lent"), { force: true });
    await done;
  };
}
async function expectNothingLeft(id: string) {
  expect(await row(id)).toBeUndefined();
  expect(await files()).toEqual([]);
  expect(inXibo(id)).toBe(0);
  expect(await b.handle.db.select().from(alerts)).toEqual([]);
  await scheduleThumbnailRetries(b.deps);
  expect(await run()).toBe(false);
}

it("deux suppressions en même temps pendant que la vignette est refaite : une seule tâche, une seule ligne au journal, rien ne reste", async () => {
  const id = await readyWithRetry();
  const finish = await thumbnailRunning();
  const [one, two] = await Promise.all([deleteMedia(b.ctx.a, id, deps), deleteMedia(b.ctx.a, id, deps), scheduleThumbnailRetries(b.deps)]);
  expect(one!.id).toBe(two!.id);
  expect(await tasks("delete_media")).toHaveLength(1);
  expect((await b.handle.db.select().from(auditLog)).filter((l) => l.action === "media.delete_requested")).toHaveLength(1);
  // Le worker regarde encore s'il y a des vignettes à refaire : jamais pour un média en suppression.
  await scheduleThumbnailRetries(b.deps);
  expect((await tasks("upload_media")).filter((j) => j.status !== "succeeded")).toEqual([]);
  await finish();
  await drain();
  await expectNothingLeft(id);
});

it("tâche de vignette créée juste entre le contrôle et la demande (refus de l'index unique) : la suppression passe au second essai", async () => {
  const id = await readyWithRetry();
  let calls = 0;
  const racing: DataAccess = {
    ...data,
    media: {
      ...data.media,
      requestDeletion: (...args) => {
        if (++calls === 1) return Promise.reject(Object.assign(new Error("enveloppe"), { cause: Object.assign(new Error("doublon"), { code: "23505" }) }));
        return data.media.requestDeletion(...args);
      },
    },
  };
  expect((await deleteMedia(b.ctx.a, id, { ...deps, data: racing })).type).toBe("delete_media");
  expect(calls).toBe(2);
  await drain();
  await expectNothingLeft(id);
});

it("worker tué pendant la vignette : la suppression marche quand même, la tâche n'est pas reprise, et le morceau de fichier est ramassé par le nettoyage", async () => {
  const id = await readyWithRetry();
  // Laissés par le worker tué : tâche « en cours » (bail d'une heure encore) et vignette à moitié écrite.
  const started = b.deps.now();
  await b.handle.db.update(jobs).set({ status: "running", startedAt: started, runAfter: new Date(started.getTime() + 3_600_000) }).where(eq(jobs.status, "pending"));
  const half = "thumbnails/0e2e0000-0000-4000-8000-0000000000b2.jpg";
  await writeFile(path.join(b.deps.config.storageDir, half), "x");
  // Un autre média garde la base non vide (garde-fou du nettoyage).
  const { media: kept } = await importMedia(b.ctx.a, { fileName: "autre.png", buffer: MAGIC.png() }, deps);
  await run();

  await deleteMedia(b.ctx.a, id, deps);
  await drain();
  expect(await row(id)).toBeUndefined();
  b.shift(2 * 3_600_000);
  expect(await run()).toBe(false);
  expect(await b.handle.db.select().from(alerts)).toEqual([]);

  expect(await files()).toContain(half);
  const old = new Date(Date.now() - ORPHAN_FILE_MAX_AGE_MS - 60_000);
  await utimes(path.join(b.deps.config.storageDir, half), old, old);
  expect(await removeOrphanStoredFiles(b.deps.config.storageDir, b.handle.db, new Date())).toMatchObject({ removed: 1, failed: 0 });
  const thumbnail = (await row(kept.id))!.thumbnailPath!;
  expect((await files()).sort()).toEqual([`media/${kept.id}.png`, thumbnail].sort());
});

it("média encore utilisé : suppression refusée, rien n'est retiré, la vignette est refaite quand même", async () => {
  const id = await readyWithRetry();
  const [item] = await b.handle.db.insert(screenItems).values({ screenId: b.ids.screen1, mediaId: id, position: 0 }).returning();
  await expect(deleteMedia(b.ctx.a, id, deps)).rejects.toThrow(MediaInUseError);
  expect((await row(id))!.deletingAt).toBeNull();
  expect((await tasks()).at(-1)).toMatchObject({ status: "pending", payload: { thumbnailRetry: true } });
  expect((await mediaStateById(b.ctx.a, id, deps)).state).toEqual({ kind: "ready" });
  await drain();
  const thumbnail = (await row(id))!.thumbnailPath;
  expect(thumbnail).not.toBeNull();
  expect(await files()).toContain(thumbnail);
  // Retiré de l'écran ensuite : la suppression emporte aussi la vignette.
  await b.handle.db.delete(screenItems).where(eq(screenItems.id, item!.id));
  await deleteMedia(b.ctx.a, id, deps);
  await drain();
  await expectNothingLeft(id);
});

it("gérant d'un seul restaurant : refus si un autre restaurant l'utilise (la vignette sera refaite), suppression normale sinon", async () => {
  const id = await readyWithRetry();
  const [annexe] = await b.handle.db.insert(restaurants).values({ clientId: b.ids.A, name: "Annexe" }).returning();
  await b.handle.db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen1));
  const manager: AccessContext = { ...b.ctx.a, restaurantIds: [annexe!.id] };
  await b.handle.db.insert(screenItems).values({ screenId: b.ids.screen1, mediaId: id, position: 0 });
  const refusal = await deleteMedia(manager, id, deps).catch((e: unknown) => e as Error);
  expect(refusal).toBeInstanceOf(Error);
  expect((refusal as Error).message).not.toContain("Vitrine");
  expect((await tasks()).at(-1)).toMatchObject({ status: "pending", payload: { thumbnailRetry: true } });
  await b.handle.db.delete(screenItems);
  expect((await deleteMedia(manager, id, deps)).type).toBe("delete_media");
  await drain();
  await expectNothingLeft(id);
});

it("Xibo en panne pendant la suppression, la vignette finit au même moment : elle n'est pas posée, et tout part quand Xibo revient", async () => {
  const id = await readyWithRetry();
  const finish = await thumbnailRunning();
  await deleteMedia(b.ctx.a, id, deps);
  b.mock.control({ type: "http", path: "/api/library*", status: 500, times: 100 });
  expect(await run()).toBe(true);
  await finish();
  const during = (await row(id))!;
  // Soit l'état est gardé et la vignette n'est pas posée, soit il est levé et elle est bien enregistrée : jamais de fichier inconnu.
  expect((await files()).filter((f) => f.startsWith("thumbnails"))).toEqual(during.thumbnailPath ? [during.thumbnailPath] : []);
  b.mock.clearFaults();
  await deleteMedia(b.ctx.a, id, deps);
  await drain();
  expect(await row(id)).toBeUndefined();
  expect(await files()).toEqual([]);
  expect(inXibo(id)).toBe(0);
});

it("envoi vraiment en cours : toujours refusé, que la tâche attende, tourne, ou soit relancée après l'envoi", async () => {
  const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
  const refused = () => expect(deleteMedia(b.ctx.a, m.id, deps)).rejects.toThrow("en cours d'envoi");
  await refused();
  const finish = await thumbnailRunning();
  await refused();
  // Envoyé, mais la tâche d'envoi n'est pas encore terminée.
  await b.handle.db.update(media).set({ xiboMediaId: 999_999 }).where(eq(media.id, m.id));
  await refused();
  await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m.id));
  // Un envoi à faire marqué à tort « vignette » n'est pas non plus retiré.
  await b.handle.db.update(jobs).set({ payload: { mediaId: m.id, thumbnailRetry: true } });
  await refused();
  expect((await row(m.id))!.deletingAt).toBeNull();
  expect(await tasks()).toHaveLength(1);
  await finish();
  expect((await row(m.id))!.xiboMediaId).not.toBeNull();
});
