// T67 (QA), partie A : parcours rejoués contre le Xibo simulé. L'auteur affiché
// suit la publication réellement partie malgré les pannes de Xibo, la file
// vidéo, un écran hors ligne, un changement de client en cours d'envoi ; et le
// commerçant ne le voit jamais.
import { mkdir, mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadAdminOverview } from "@/server/admin/overview";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { jobs, media, screens, users } from "@/server/db/schema";
import { mediaFilePath, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import type { JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let lea: AccessContext;
let tevee: AccessContext;
let screenId: string;
let handlers: JobHandlers;

async function makeMedia(clientId: string, type: "image" | "video" = "image") {
  const [row] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name: `${type}-t67`,
      type,
      sizeBytes: 12_000,
      mimeType: type === "video" ? "video/mp4" : "image/png",
      durationMs: type === "video" ? 2000 : null,
    })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, type === "video" ? MAGIC.mp4() : MAGIC.png());
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: 2,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: row!.mimeType,
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

const run = (queue?: JobQueue) => runNextJob(b.deps, handlers, queue ? { queue } : {});
async function runDue(max = 40) {
  for (let i = 0; i < max; i++) if (!(await run())) return;
  throw new Error("La file de tâches ne se vide pas.");
}
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (clientId = b.ids.A) =>
  (await loadAdminOverview(b.ctx.admin, new Date(), { data })).clients.find((c) => c.id === clientId)!;
const by = async () => (await row()).lastPublishedBy;

beforeEach(async () => {
  b = await createBench({
    jobRetryBaseMs: 0,
    publishPollMs: 20,
    publishInlineWaitMs: 2000,
    publishRecheckMs: 10_000,
    screenshotWaitMs: 500,
    offlineAfterMinutes: 24 * 60,
  });
  handlers = JOB_HANDLERS;
  data = createDataAccess(b.handle.db);
  const [u] = await b.handle.db
    .insert(users)
    .values({ email: "lea.qa67@example.com", name: "Léa", role: "client", clientId: b.ids.A })
    .returning();
  lea = { userId: u!.id, role: "client", clientId: b.ids.A };
  tevee = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
  screenId = b.ids.screen1;
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runDue();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

const publishedByGerant = async () => {
  await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
  await requestPublish(b.ctx.a, screenId, data);
  await runDue();
  expect(await by()).toEqual({ name: "Gérant A", team: false });
  return (await screen()).publishedAt!;
};

describe("pannes de Xibo", () => {
  it("Xibo en erreur 500 jusqu'à l'échec de la demande d'un collègue : date et auteur d'avant ; nouvel essai réussi : le collègue", async () => {
    const before = await publishedByGerant();
    await addScreenItem(lea, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    b.mock.control({ type: "http", path: "/api/playlist*", status: 500 });
    const { job: failed } = await requestPublish(lea, screenId, data);
    await runDue();
    expect((await job(failed.id)).status).toBe("failed");
    expect(await row()).toMatchObject({ lastPublishedAt: before, lastPublishedBy: { name: "Gérant A", team: false } });

    b.mock.clearFaults();
    const { job: retry } = await requestPublish(lea, screenId, data);
    await runDue();
    expect((await job(retry.id)).status).toBe("succeeded");
    const after = await row();
    expect(after.lastPublishedAt!.getTime()).toBeGreaterThan(before.getTime());
    expect(after.lastPublishedBy).toEqual({ name: "Léa", team: false });
  });

  it("jeton expiré puis une erreur 500 passagère : la reprise automatique garde l'auteur de la demande", async () => {
    await publishedByGerant();
    await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    b.mock.control({ type: "expireTokens" });
    b.mock.control({ type: "http", path: "/api/playlist*", status: 500, times: 1 });
    const { job: j } = await requestPublish(tevee, screenId, data);
    await runDue();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await by()).toEqual({ name: "Admin", team: true });
  });

  it("liste envoyée mais état de l'écran illisible : l'auteur va avec la date, même si la tâche échoue ensuite", async () => {
    const before = await publishedByGerant();
    b.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500 });
    const { job: j } = await requestPublish(lea, screenId, data);
    await runDue();
    expect((await job(j.id)).status).toBe("failed");
    const s = await screen();
    expect([s.publishedAt!.getTime() > before.getTime(), s.publishedByUserId]).toEqual([true, lea.userId]);
  });
});

describe("écran hors ligne, sans toucher aux tâches", () => {
  it("demande du gérant en attente, puis d'un collègue, puis retour de l'écran : le collègue, et un seul envoi actif", async () => {
    await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const { job: j } = await requestPublish(b.ctx.a, screenId, data);
    await runDue();
    expect((await job(j.id)).status).toBe("waiting");
    expect(await by()).toEqual({ name: "Gérant A", team: false });
    expect(await requestPublish(lea, screenId, data)).toMatchObject({ created: false, job: { id: j.id } });
    expect(await by()).toEqual({ name: "Gérant A", team: false });
    b.mock.control({ type: "displayOnline", displayId: 1 });
    await syncScreens(b.deps);
    // Prochain passage prévu par la tâche elle-même.
    b.shift(b.deps.config.waitingRecheckMs + 1000);
    await runDue();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await by()).toEqual({ name: "Léa", team: false });
  });
});

describe("publication passée par la file vidéo (T54, T58)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "tevee-t67-"));
    const script = async (name: string, body: string) => {
      const file = path.join(dir, name);
      await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
      await chmod(file, 0o755);
      return file;
    };
    const tools: MediaTools = {
      ffmpeg: await script("ffmpeg", `for out; do :; done\nprintf video > "$out"`),
      ffprobe: await script(
        "ffprobe",
        `echo '{"streams":[{"codec_type":"video","codec_name":"h264","width":64,"height":48}],"format":{"duration":"10"}}'`,
      ),
      canEncodeH264: true,
    };
    handlers = {
      ...JOB_HANDLERS,
      publish: createPublishHandler({
        tools: async () => tools,
        limits: { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 },
      }),
    };
    await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A, "video")).id }, data);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  async function drain(jobId: string) {
    let video = 0;
    for (let i = 0; i < 20; i++) {
      const general = await run("general");
      const done = await run("video");
      if (done) video += 1;
      if (!general && !done) break;
    }
    expect((await job(jobId)).status).toBe("succeeded");
    return video;
  }

  it("rien d'écrit pendant la fabrication ; à la fin, l'auteur de la demande", async () => {
    const { job: j } = await requestPublish(lea, screenId, data);
    expect(await run("general")).toBe(true);
    expect(await screen()).toMatchObject({ publishedAt: null, publishedByUserId: null });
    expect(await drain(j.id)).toBeGreaterThan(0);
    expect(await by()).toEqual({ name: "Léa", team: false });
  });

  it("l'équipe Tevee reclique pendant la fabrication : l'équipe Tevee", async () => {
    const { job: j } = await requestPublish(lea, screenId, data);
    await run("general");
    expect(await requestPublish(tevee, screenId, data)).toMatchObject({ created: false });
    await drain(j.id);
    expect(await by()).toEqual({ name: "Admin", team: true });
  });
});

describe("autre client, autre rôle", () => {
  it("écran donné à un autre client pendant l'envoi : ni date ni auteur chez lui, puis seulement le sien", async () => {
    await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, screenId, data);
    const collect = b.deps.xibo.collectNow;
    vi.spyOn(b.deps.xibo, "collectNow").mockImplementationOnce(async (...args) => {
      const result = await collect.apply(b.deps.xibo, args);
      await b.handle.db.update(screens).set({ clientId: b.ids.B, publishedAt: null, publishedByUserId: null }).where(eq(screens.id, screenId));
      return result;
    });
    await run();
    expect((await job(j.id)).status).not.toBe("succeeded");
    expect(await screen()).toMatchObject({ clientId: b.ids.B, publishedAt: null, publishedByUserId: null });
    expect((await row(b.ids.A)).lastPublishedBy).toBeNull();
    expect((await row(b.ids.B)).lastPublishedBy).toBeNull();
  });

  it("un autre client ne peut ni publier cet écran, ni devenir l'auteur d'une publication en cours", async () => {
    await addScreenItem(b.ctx.a, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, screenId, data);
    await expect(requestPublish(b.ctx.b, screenId, data)).rejects.toThrow();
    await expect(requestPublish({ ...tevee, actingAsClientId: b.ids.B }, screenId, data)).rejects.toThrow();
    expect((await job(j.id)).requestedByUserId).toBe(b.ids.userA);
    await runDue();
    expect(await by()).toEqual({ name: "Gérant A", team: false });
  });

  it("auteur désactivé depuis : toujours nommé ; l'état montré au commerçant ne contient ni nom ni identifiant", async () => {
    await addScreenItem(lea, screenId, { mediaId: (await makeMedia(b.ids.A)).id }, data);
    await requestPublish(lea, screenId, data);
    await runDue();
    await b.handle.db.update(users).set({ active: false }).where(eq(users.id, lea.userId));
    expect(await by()).toEqual({ name: "Léa", team: false });
    const shown = JSON.stringify(await getPublicationState(b.ctx.a, screenId, data));
    expect(shown).toContain("succeeded");
    expect(shown).not.toContain(lea.userId);
    expect(shown).not.toContain("Léa");
    await expect(loadAdminOverview(b.ctx.a, new Date(), { data })).rejects.toThrow();
    await expect(loadAdminOverview(tevee, new Date(), { data })).rejects.toThrow();
  });
});
