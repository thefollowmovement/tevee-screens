// QA T100a, tour 2 : reprise des vignettes ratées faute de place (T73) avec le
// VRAI worker (tâche d'envoi, mesure de la place libre, tâche de reprise)
// contre PGlite et le Xibo simulé. L'étape « Vignette : non créée (plus assez
// de place sur le serveur) » est écrite par le worker (espace ordinaire
// aujourd'hui), puis réécrite en base avec une espace insécable ou fine
// insécable (comme après T100b) : la reprise part une seule fois, pour le bon
// client, et réussit quand la place revient. Cas voisins : pas de reprise.
// Enfin, le début « Vérification impossible : » d'une revérification en échec
// est retiré comme avant, quelle que soit l'espace.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { loadDriftsPage } from "@/server/admin/drifts";
import { RECONCILE_XIBO_FAILED } from "@/server/admin/reconcile-check";
import { createDataAccess, NotFoundError, type DataAccess, type Job } from "@/server/auth";
import { clients, jobs, media, screens, type JobStep } from "@/server/db/schema";
import { importMedia } from "@/server/media";
import { listLibrary } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { assignScreen } from "@/server/screens/assignment";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createUploadMediaHandler } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { checkStorageSpace } from "./storage-space";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const GB = 1024 ** 3;
const NO_SPACE_REST = "non créée (plus assez de place sur le serveur)";
const NO_SPACE_WRITTEN = `Vignette\u00a0: ${NO_SPACE_REST}`;

let b: Bench;
let data: DataAccess;
let scratch: string;
let full: string;
let handlers: JobHandlers;

beforeEach(async () => {
  b = await createBench({ storageLimits: { lowFreeBytes: 5 * GB, reserveBytes: GB } });
  data = createDataAccess(b.handle.db);
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t100a-qa2-"));
  full = path.join(scratch, "plein");
  // Faux ffmpeg : écrit sa sortie, mais « disque plein » tant que le fichier témoin existe.
  const ffmpeg = path.join(scratch, "ffmpeg");
  await writeFile(
    ffmpeg,
    `#!/bin/sh\nfor last in "$@"; do :; done\nprintf x > "$last"\nif [ -e "${full}" ]; then echo "No space left on device" >&2; exit 228; fi\n`,
  );
  await chmod(ffmpeg, 0o755);
  handlers = {
    ...JOB_HANDLERS,
    upload_media: createUploadMediaHandler({ tools: async () => ({ ffmpeg, ffprobe: null, canEncodeH264: true }) }),
  };
}, 60_000);
afterEach(async () => {
  await b?.close();
  await rm(scratch, { recursive: true, force: true });
}, 60_000);
afterAll(closeSharedDatabase);

const setFull = (on: boolean) => (on ? writeFile(full, "") : rm(full, { force: true }));
const check = (free: number) => checkStorageSpace(b.deps, async () => free);
const serviceDeps = () => ({
  data,
  storageDir: b.deps.config.storageDir,
  tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }),
});
const importAs = async (who: "a" | "b", fileName = "menu.png") =>
  (await importMedia(b.ctx[who], { fileName, buffer: MAGIC.png() }, serviceDeps())).media.id;
async function runAll(max = 40): Promise<number> {
  let count = 0;
  while (count < max && (await runNextJob(b.deps, handlers))) count++;
  return count;
}
const one = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs);
const jobsOf = async (mediaId: string): Promise<Job[]> => (await allJobs()).filter((j) => j.payload.mediaId === mediaId);
const retriesOf = async (mediaId: string) => (await jobsOf(mediaId)).filter((j) => j.payload.thumbnailRetry === true);
const thumbnailStep = (j: Job): JobStep | undefined => j.steps.find((s) => s.key === "thumbnail");

/** Réécrit en base le libellé de l'étape « vignette » des tâches d'envoi de ce média (autres étapes inchangées). */
async function relabel(mediaId: string, label: string, key: JobStep["key"] = "thumbnail") {
  for (const j of await jobsOf(mediaId)) {
    const steps = j.steps.map((s) => (s.key === "thumbnail" ? { ...s, key, label } : s));
    await b.handle.db.update(jobs).set({ steps }).where(eq(jobs.id, j.id));
  }
}

/** Média envoyé à Xibo par le vrai worker, sans vignette faute de place. */
async function sentWithoutThumbnail(who: "a" | "b"): Promise<string> {
  await setFull(true);
  const id = await importAs(who, `menu-${who}-${Math.random().toString(36).slice(2, 8)}.png`);
  await runAll();
  const row = await one(id);
  expect(row.thumbnailPath).toBeNull();
  expect(row.xiboMediaId).not.toBeNull();
  const [sent] = await jobsOf(id);
  expect(sent!.status).toBe("succeeded");
  // Écrit par le worker depuis T100b avec une espace insécable avant « : ».
  expect(thumbnailStep(sent!)).toMatchObject({ label: NO_SPACE_WRITTEN, status: "skipped" });
  return id;
}

describe("vignette ratée faute de place, étape réécrite avec une espace insécable : reprise par le vrai worker", () => {
  it("insécable (client A) et fine insécable (client B) : une seule reprise chacun, chez le bon client, réussie quand la place revient", async () => {
    const a = await sentWithoutThumbnail("a");
    const other = await sentWithoutThumbnail("b");
    await relabel(a, `Vignette${NBSP}: ${NO_SPACE_REST}`);
    await relabel(other, `Vignette${NNBSP}: ${NO_SPACE_REST}`);
    const xiboIds = { a: (await one(a)).xiboMediaId, other: (await one(other)).xiboMediaId };
    const xiboCount = b.mock.state.media.size;

    // Disque encore plein, ou place à peine revenue : aucune reprise.
    await check(0.5 * GB);
    await check(5.2 * GB);
    expect(await retriesOf(a)).toEqual([]);
    expect(await retriesOf(other)).toEqual([]);
    expect(await runAll()).toBe(0);

    // La place revient : mesurée deux fois (deux tours de boucle), une seule reprise par média.
    await setFull(false);
    await check(8 * GB);
    await check(8 * GB);
    for (const [id, clientId] of [
      [a, b.ids.A],
      [other, b.ids.B],
    ] as const) {
      const found = await retriesOf(id);
      expect(found, id).toHaveLength(1);
      expect(found[0]).toMatchObject({ clientId, createdByRole: "system", status: "pending", type: "upload_media" });
    }
    expect(await runAll()).toBe(2);
    for (const id of [a, other]) {
      expect((await one(id)).thumbnailPath).not.toBeNull();
      const [retry] = await retriesOf(id);
      expect(retry!.status).toBe("succeeded");
      expect(thumbnailStep(retry!)?.status).toBe("succeeded");
    }
    // Rien de renvoyé à Xibo : même média, pas de doublon.
    expect((await one(a)).xiboMediaId).toBe(xiboIds.a);
    expect((await one(other)).xiboMediaId).toBe(xiboIds.other);
    expect(b.mock.state.media.size).toBe(xiboCount);

    // Médiathèque : chacun voit sa vignette, jamais le média de l'autre.
    const libA = await listLibrary(b.ctx.a, {}, { data, storageDir: b.deps.config.storageDir });
    const libB = await listLibrary(b.ctx.b, {}, { data, storageDir: b.deps.config.storageDir });
    expect(libA.map((m) => m.id)).toEqual([a]);
    expect(libB.map((m) => m.id)).toEqual([other]);
    expect(libA[0]).toMatchObject({ preview: "thumbnail", state: { kind: "ready" } });
    await expect(data.media.get(b.ctx.b, a)).rejects.toBeInstanceOf(NotFoundError);

    // Place toujours là : aucune nouvelle reprise.
    await check(8 * GB);
    expect(await runAll()).toBe(0);
    for (const j of await allJobs()) expect(j.clientId).toBe((await one(j.payload.mediaId as string)).clientId);
  });

  it("de nouveau plein pendant la reprise, puis étape réécrite à l'insécable : pas de deuxième reprise (pas de boucle)", async () => {
    const id = await sentWithoutThumbnail("a");
    await relabel(id, `Vignette${NNBSP}: ${NO_SPACE_REST}`);
    await check(8 * GB);
    expect(await runAll()).toBe(1);
    expect((await one(id)).thumbnailPath).toBeNull();
    const [retry] = await retriesOf(id);
    expect(retry!.status).toBe("succeeded");
    // La reprise a elle aussi écrit l'étape « faute de place » ; réécrite comme après T100b.
    await relabel(id, `Vignette${NBSP}: ${NO_SPACE_REST}`);
    for (let i = 0; i < 3; i++) {
      await check(8 * GB);
      expect(await runAll()).toBe(0);
    }
    expect(await retriesOf(id)).toHaveLength(1);
    expect((await jobsOf(id)).map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("écriture ordinaire (tâche déjà en base) : toujours reprise, comme avant", async () => {
    const id = await sentWithoutThumbnail("b");
    await setFull(false);
    await check(8 * GB);
    expect(await retriesOf(id)).toHaveLength(1);
    expect((await retriesOf(id))[0]!.clientId).toBe(b.ids.B);
    expect(await runAll()).toBe(1);
    expect((await one(id)).thumbnailPath).not.toBeNull();
  });
});

describe("cas voisins : pas de reprise", () => {
  it("libellés voisins, autre étape, autre raison", async () => {
    const neighbours: [string, JobStep["key"]][] = [
      [`Vignette: ${NO_SPACE_REST}`, "thumbnail"],
      [`Vignette\u2009: ${NO_SPACE_REST}`, "thumbnail"],
      [`Vignette${NBSP}${NBSP}: ${NO_SPACE_REST}`, "thumbnail"],
      [`Vignette${NBSP} : ${NO_SPACE_REST}`, "thumbnail"],
      [`Vignette${NBSP}:${NBSP}${NO_SPACE_REST}`, "thumbnail"],
      [`Vignette${NBSP}: non créée (fichier illisible)`, "thumbnail"],
      [`Vignette${NNBSP}: ${NO_SPACE_REST}.`, "thumbnail"],
      [`Vignette${NBSP}: ${NO_SPACE_REST}`, "optimize"],
    ];
    const ids: string[] = [];
    for (const [label, key] of neighbours) {
      const id = await sentWithoutThumbnail("a");
      await relabel(id, label, key);
      ids.push(id);
    }
    await setFull(false);
    await check(8 * GB);
    for (const [i, id] of ids.entries()) expect(await retriesOf(id), JSON.stringify(neighbours[i])).toEqual([]);
    expect(await runAll()).toBe(0);
  });

  it("isolation : une tâche d'un AUTRE client qui désigne ce média ne déclenche pas de reprise", async () => {
    const id = await sentWithoutThumbnail("a");
    // L'étape « faute de place » (insécable) n'est plus que dans une tâche du client B qui vise le média de A.
    await relabel(id, `Vignette${NBSP}: non créée (fichier illisible)`);
    await b.handle.db.insert(jobs).values({
      clientId: b.ids.B,
      type: "upload_media",
      status: "succeeded",
      payload: { mediaId: id },
      steps: [{ key: "thumbnail", label: `Vignette${NBSP}: ${NO_SPACE_REST}`, status: "skipped" }],
      createdByRole: "client",
    });
    await setFull(false);
    await check(8 * GB);
    expect(await retriesOf(id)).toEqual([]);
    expect(await runAll()).toBe(0);
    expect((await one(id)).thumbnailPath).toBeNull();
  });

  it("client désactivé, média en cours de suppression : pas de reprise, même à l'insécable ; client réactivé : reprise", async () => {
    const inactive = await sentWithoutThumbnail("b");
    const deleting = await sentWithoutThumbnail("a");
    await relabel(inactive, `Vignette${NNBSP}: ${NO_SPACE_REST}`);
    await relabel(deleting, `Vignette${NBSP}: ${NO_SPACE_REST}`);
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.B));
    await b.handle.db.update(media).set({ deletingAt: b.deps.now() }).where(eq(media.id, deleting));
    await setFull(false);
    await check(8 * GB);
    expect(await retriesOf(inactive)).toEqual([]);
    expect(await retriesOf(deleting)).toEqual([]);
    await b.handle.db.update(clients).set({ active: true }).where(eq(clients.id, b.ids.B));
    await check(8 * GB);
    expect(await retriesOf(inactive)).toHaveLength(1);
    expect((await retriesOf(inactive))[0]!.clientId).toBe(b.ids.B);
    expect(await retriesOf(deleting)).toEqual([]);
  });
});

describe("revérification en échec : début « Vérification impossible : » retiré comme avant", () => {
  it("tâche réelle (Xibo en 500) puis raison réécrite sous les trois écritures : citée une seule fois ; anglais générique", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const { job: prep } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
      data,
      storageDir: b.deps.config.storageDir,
    });
    await runAll();
    expect((await b.handle.db.select().from(jobs).where(eq(jobs.id, prep.id)))[0]!.status).toBe("succeeded");
    const { job: j } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    await runAll();
    b.mock.clearFaults();
    const failed = (await b.handle.db.select().from(jobs).where(eq(jobs.id, j.id)))[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(RECONCILE_XIBO_FAILED);

    const reason = "lecture des écrans à vérifier en échec.";
    const now = new Date(b.deps.now().getTime() + 1000);
    const view = async (locale: "fr" | "en", ctx = b.ctx.admin) =>
      (await loadDriftsPage(ctx, now, { data, locale })).groups.find((g) => g.screenId === b.ids.screen1)!.check;
    for (const space of [" ", NBSP, NNBSP]) {
      await b.handle.db.update(jobs).set({ error: `Vérification impossible${space}: ${reason}` }).where(eq(jobs.id, j.id));
      const fr = await view("fr");
      expect(fr, JSON.stringify(space)).toMatchObject({ state: "failed", active: false });
      expect(fr!.text).toBe(translateAdmin("fr", "admin.check.failed", { reason }));
      expect(fr!.text.match(/Vérification impossible/g)).toHaveLength(1);
      expect((await view("en"))!.text).toBe(translateAdmin("en", "admin.check.failedGeneric"));
    }
    // Début voisin (sans espace avant « : ») : pas retiré, cité tel quel.
    const near = `Vérification impossible: ${reason}`;
    await b.handle.db.update(jobs).set({ error: near }).where(eq(jobs.id, j.id));
    expect((await view("fr"))!.text).toBe(translateAdmin("fr", "admin.check.failed", { reason: near }));
    // Un commerçant (même celui de l'écran) n'a pas accès à cette page.
    await expect(loadDriftsPage(b.ctx.a, now, { data })).rejects.toThrow();
  });
});
