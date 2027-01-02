// T75b : supprimer un média pendant que sa vignette est refaite (T73), même si
// la tâche est en train de tourner ; et une suppression ratée reste visible
// quand la vignette est refaite ensuite. Le faux ffmpeg attend un fichier
// témoin : l'ordre des étapes est imposé, aucune durée n'est supposée.
import { access, chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { alerts, jobs, media } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { DELETE_NEEDS_TEVEE, listLibrary, mediaStateById } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { createDeleteMediaHandler, createUploadMediaHandler, IN_USE_IN_XIBO, scheduleThumbnailRetries } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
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
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t75b-"));
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }) };
  // « plein » : disque plein. « lent » : note « parti », puis attend que « lent » disparaisse.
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
const row = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0];
const tasks = () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
/** Fichiers restants dans tout le stockage. */
const files = async () =>
  (await readdir(b.deps.config.storageDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
const inXibo = (id: string) => [...b.mock.state.media.values()].filter((m) => m.name.includes(id)).length;

/** Média « prêt », sans vignette (disque plein), dont la tâche de vignette vient d'être créée. */
async function readyWithRetry() {
  await writeFile(witness("plein"), "");
  const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
  await run();
  await rm(witness("plein"));
  expect(await row(m.id)).toMatchObject({ thumbnailPath: null });
  await scheduleThumbnailRetries(b.deps);
  expect((await tasks()).at(-1)).toMatchObject({ type: "upload_media", status: "pending", payload: { mediaId: m.id, thumbnailRetry: true } });
  expect((await mediaStateById(b.ctx.a, m.id, deps)).state).toEqual({ kind: "ready" });
  return m.id;
}
async function expectNothingLeft(id: string) {
  expect(await row(id)).toBeUndefined();
  expect(await files()).toEqual([]);
  expect(inXibo(id)).toBe(0);
  expect(await b.handle.db.select().from(alerts)).toEqual([]);
  expect((await tasks()).filter((j) => j.status !== "succeeded")).toEqual([]);
  // Rien ne la redemande ensuite.
  await scheduleThumbnailRetries(b.deps);
  expect(await run()).toBe(false);
}

it("vignette à refaire, pas encore prise par le worker : la suppression marche, rien ne reste", async () => {
  const id = await readyWithRetry();
  expect((await deleteMedia(b.ctx.a, id, deps)).type).toBe("delete_media");
  expect((await mediaStateById(b.ctx.a, id, deps)).state).toEqual({ kind: "deleting" });
  while (await run());
  await expectNothingLeft(id);
});

it.each(["après la suppression", "entre la demande et la suppression"])("vignette en train d'être refaite, finie %s : aucun fichier orphelin, elle ne revient pas", async (when) => {
  const id = await readyWithRetry();
  await writeFile(witness("lent"), "");
  const thumbnail = run();
  await vi.waitFor(async () => expect(await exists(witness("parti"))).toBe(true), { timeout: 20_000 });
  await deleteMedia(b.ctx.a, id, deps);
  if (when === "après la suppression") {
    expect(await run()).toBe(true);
    expect(await row(id)).toBeUndefined();
  }
  await rm(witness("lent"));
  await thumbnail;
  while (await run());
  await expectNothingLeft(id);
});

it("vignette enregistrée pendant que la suppression tourne (état levé entre deux essais) : son fichier part aussi", async () => {
  const id = await readyWithRetry();
  await deleteMedia(b.ctx.a, id, deps);
  // Enregistrée après la lecture du média par la tâche : au premier appel à Xibo.
  const late = "thumbnails/0e2e0000-0000-4000-8000-0000000000b1.jpg";
  const xibo = new Proxy(b.deps.xibo, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      if (prop !== "deleteMedia") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<typeof target.deleteMedia>) => {
        await b.handle.db.update(media).set({ thumbnailPath: late }).where(eq(media.id, id));
        await writeFile(path.join(b.deps.config.storageDir, late), "x");
        return target.deleteMedia(...args);
      };
    },
  });
  await runNextJob({ ...b.deps, xibo }, handlers);
  await expectNothingLeft(id);
});

it("suppression refusée par Xibo : le média reste, et sa vignette sera redemandée", async () => {
  const id = await readyWithRetry();
  await deleteMedia(b.ctx.a, id, deps);
  b.mock.control({ type: "http", path: "/api/library/*", method: "DELETE", status: 422, times: 1 });
  await run();
  expect((await mediaStateById(b.ctx.a, id, deps)).state).toMatchObject({ kind: "delete_failed", message: DELETE_NEEDS_TEVEE });
  await scheduleThumbnailRetries(b.deps);
  expect(await run()).toBe(true);
  expect((await row(id))!.thumbnailPath).not.toBeNull();
});

it("un autre client ne peut rien y faire : « introuvable », la tâche de vignette reste ; un envoi normal en cours refuse toujours", async () => {
  const id = await readyWithRetry();
  await expect(deleteMedia(b.ctx.b, id, deps)).rejects.toThrow(NotFoundError);
  await expect(data.media.requestDeletion(b.ctx.b, id)).rejects.toThrow(NotFoundError);
  expect((await tasks()).at(-1)).toMatchObject({ status: "pending", payload: { thumbnailRetry: true } });
  const { media: sending } = await importMedia(b.ctx.a, { fileName: "autre.png", buffer: MAGIC.png() }, deps);
  await expect(deleteMedia(b.ctx.a, sending.id, deps)).rejects.toThrow("en cours d'envoi");
});

it("suppression ratée puis vignette refaite : le message de la suppression ratée reste affiché", async () => {
  await writeFile(witness("plein"), "");
  const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
  await run();
  await rm(witness("plein"));
  await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "delete_media", status: "failed", error: IN_USE_IN_XIBO, payload: { mediaId: m.id } });
  const failed = { kind: "delete_failed", message: DELETE_NEEDS_TEVEE, technical: IN_USE_IN_XIBO, blocked: false };
  const said = async () => (await listLibrary(b.ctx.a, {}, deps)).map((i) => i.state);
  expect(await said()).toEqual([failed]);
  await scheduleThumbnailRetries(b.deps);
  expect((await tasks()).at(-1)).toMatchObject({ status: "pending", payload: { thumbnailRetry: true } });
  expect(await said()).toEqual([failed]);
  expect(await run()).toBe(true);
  expect((await row(m.id))!.thumbnailPath).not.toBeNull();
  expect(await said()).toEqual([failed]);
  expect((await mediaStateById(b.ctx.a, m.id, deps)).state).toEqual(failed);
  // Lecture par la garde : un autre client n'obtient aucune de ces tâches.
  expect(await data.jobs.latestMediaJobs(b.ctx.a, [m.id])).toHaveLength(1);
  expect(await data.jobs.latestMediaJobs(b.ctx.b, [m.id])).toEqual([]);
});
