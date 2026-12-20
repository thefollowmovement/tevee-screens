// QA T79a (point 3) : écran libéré dans l'instant même où son client est
// désactivé, puis libération ratée. Cas limites : horodatages égaux en base,
// libération pas encore exécutée, deux écrans croisés dont un seul en échec,
// Xibo lent ou coupé, « Réessayer » qui rate encore, deux clients désactivés
// en même temps. La fiche ne dit jamais « Tout est arrêté » avant le succès.
// Vrai worker, Xibo simulé, aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import { CLIENT_STATE_KEY, createDataAccess, type DataAccess } from "@/server/auth";
import { SUSPEND_STEP_KEY } from "@/server/auth/suspend-step";
import { clients, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { SUSPEND_NOT_CONCERNED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

type ScreenRow = typeof screens.$inferSelect;
type Job = typeof jobs.$inferSelect;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const step = () => runNextJob(b.deps, JOB_HANDLERS);
async function runAll() {
  for (let i = 0; i < 300; i++) if (!(await step())) return;
  throw new Error("La file ne se vide pas.");
}
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const SKIPPED = [{ key: SUSPEND_STEP_KEY, label: SUSPEND_NOT_CONCERNED, status: "skipped" }];

function putContentOn(s: ScreenRow, name: string) {
  const st = b.mock.state;
  const widgetId = nextId(st, "widget");
  st.widgets.set(widgetId, {
    widgetId, playlistId: s.xiboPlaylistId!, type: "image", name, duration: 10, useDuration: 1,
    displayOrder: 1, fromDt: null, toDt: null, deleteOnExpiry: 0, mediaIds: [],
  });
}
const contentOn = (s: ScreenRow, name: string) =>
  [...b.mock.state.widgets.values()].some((x) => x.playlistId === s.xiboPlaylistId && x.name === name);

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
}

let s1: ScreenRow;
let s3: ScreenRow;
let s2: ScreenRow;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});

const show = (clientId = b.ids.A, active = false) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, b.deps.now(), { data });
const link = (s: ScreenRow) => ({ href: `/admin/ecrans/${s.id}`, label: "Ouvrir la page de l'écran à nettoyer" });

/** Désactivation de `clientId` ; renvoie ses tâches d'arrêt par écran. */
async function deactivate(clientId: string) {
  await setClientActive(b.ctx.admin, clientId, false, { data, now: b.deps.now() });
  const tracked = (await allJobs()).filter(
    (j) => j.clientId === clientId && j.type === "prepare_screen" && j.payload[CLIENT_STATE_KEY] === "inactive",
  );
  return (screenId: string) => tracked.filter((j) => j.payload.screenId === screenId).at(-1)!;
}
/** Libération croisée : l'arrêt déjà créé est remis en attente (comme le test du développeur et T33e). */
async function crossRelease(stop: Job, s: ScreenRow) {
  await unassignScreen(b.ctx.admin, s.id, storage());
  const release = (await allJobs()).filter((j) => j.clientId === null && j.payload.screenId === s.id).at(-1)!;
  await b.handle.db.update(jobs).set({ status: "pending", error: null, finishedAt: null, runAfter: null }).where(eq(jobs.id, stop.id));
  return release;
}
const hold = (j: Job) => b.handle.db.update(jobs).set({ runAfter: new Date(Date.now() + 3_600_000) }).where(eq(jobs.id, j.id));
const unhold = (j: Job) => b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, j.id));

describe("QA T79a — arrêt croisé avec une libération", () => {
  it("horodatages ÉGAUX en base (arrêt et libération à la même microseconde), libération ratée : « Arrêt incomplet », jamais « Tout est arrêté »", async () => {
    putContentOn(s3, "Promo A");
    const stopOf = await deactivate(b.ids.A);
    const stop3 = stopOf(s3.id);
    const release = await crossRelease(stop3, s3);
    await b.handle.db.execute(sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${release.id}) WHERE id = ${stop3.id}`);
    expect((await job(stop3.id)).createdAt.getTime()).toBe((await job(release.id)).createdAt.getTime());
    // Arrêt de l'écran 1 d'abord, puis Xibo tombe.
    while ((await job(stopOf(s1.id).id)).status !== "succeeded") if (!(await step())) throw new Error("arrêt 1 pas exécuté");
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect((await job(stop3.id)).steps).toEqual(SKIPPED);
    expect((await job(release.id)).status).toBe("failed");
    expect(contentOn(s3, "Promo A")).toBe(true);
    const { view, screensToCleanUp } = await show();
    expect(view.kind).toBe("stopFailed");
    expect(view.text).not.toContain("Tout est arrêté");
    expect(screensToCleanUp).toEqual([link(s3)]);
  });

  it("libération pas encore exécutée (arrêt sauté déjà passé) : en cours, pas « Tout est arrêté » ; puis réussie : « Tout est arrêté »", async () => {
    putContentOn(s3, "Promo A");
    const stopOf = await deactivate(b.ids.A);
    const stop3 = stopOf(s3.id);
    const release = await crossRelease(stop3, s3);
    await hold(release);
    await runAll();
    expect((await job(stop3.id)).steps).toEqual(SKIPPED);
    expect((await job(release.id)).status).toBe("pending");
    const waiting = await show();
    expect(waiting.view.kind).not.toBe("stopped");
    expect(waiting.view.text ?? "").not.toContain("Tout est arrêté");
    await unhold(release);
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    expect((await show()).view.kind).toBe("stopped");
  });

  it("deux écrans libérés en croisé, un seul en échec : lien vers celui-là seulement", async () => {
    putContentOn(s1, "Promo A1");
    putContentOn(s3, "Promo A3");
    const stopOf = await deactivate(b.ids.A);
    const release1 = await crossRelease(stopOf(s1.id), s1);
    const release3 = await crossRelease(stopOf(s3.id), s3);
    await hold(release3);
    await runAll();
    expect((await job(release1.id)).status).toBe("succeeded");
    await unhold(release3);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect((await job(release3.id)).status).toBe("failed");
    expect((await job(stopOf(s1.id).id)).steps).toEqual(SKIPPED);
    expect((await job(stopOf(s3.id).id)).steps).toEqual(SKIPPED);
    expect(contentOn(s1, "Promo A1")).toBe(false);
    expect(contentOn(s3, "Promo A3")).toBe(true);
    const { view, screensToCleanUp } = await show();
    expect(view.kind).toBe("stopFailed");
    expect(view.text).toContain("1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo");
    expect(view.text).not.toContain("Tout est arrêté");
    expect(screensToCleanUp).toEqual([link(s3)]);
  });

  it("libération ratée par un Xibo trop lent, puis « Réessayer » qui rate encore (coupure) : toujours « Arrêt incomplet »", async () => {
    putContentOn(s3, "Promo A");
    const stopOf = await deactivate(b.ids.A);
    const stop3 = stopOf(s3.id);
    await crossRelease(stop3, s3);
    b.mock.control({ type: "http", path: "/api/*", delayMs: 1500, times: 100_000 });
    await runAll();
    b.mock.clearFaults();
    expect((await job(stop3.id)).steps).toEqual(SKIPPED);
    expect((await show()).view.kind).toBe("stopFailed");

    await unassignScreen(b.ctx.admin, s3.id, storage());
    b.mock.control({ type: "http", path: "/api/*", network: true, times: 100_000 });
    await runAll();
    b.mock.clearFaults();
    const last = (await allJobs()).filter((j) => j.payload.screenId === s3.id).at(-1)!;
    expect(last.status).toBe("failed");
    expect(contentOn(s3, "Promo A")).toBe(true);
    const { view, screensToCleanUp } = await show();
    expect(view.kind).toBe("stopFailed");
    expect(view.text).not.toContain("Tout est arrêté");
    expect(screensToCleanUp).toEqual([link(s3)]);
  });

  it("libération croisée ratée, puis client réactivé et désactivé de nouveau : toujours « Arrêt incomplet » pour l'écran parti", async () => {
    putContentOn(s3, "Promo A");
    const stopOf = await deactivate(b.ids.A);
    const stop3 = stopOf(s3.id);
    const release = await crossRelease(stop3, s3);
    await hold(release);
    await runAll();
    await unhold(release);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect((await job(release.id)).status).toBe("failed");
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: new Date(b.deps.now().getTime() + 1000) });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: new Date(b.deps.now().getTime() + 2000) });
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(true);
    const { view, screensToCleanUp } = await show();
    expect(view.kind).toBe("stopFailed");
    expect(view.text).not.toContain("Tout est arrêté");
    expect(screensToCleanUp).toEqual([link(s3)]);
  });

  it("deux clients désactivés en même temps : B (arrêt normal réussi) « Tout est arrêté », sans rien de A ; A « Arrêt incomplet » sans rien de B", async () => {
    putContentOn(s3, "Promo A");
    const stopOfA = await deactivate(b.ids.A);
    await deactivate(b.ids.B);
    const stop3 = stopOfA(s3.id);
    const release = await crossRelease(stop3, s3);
    await hold(release);
    await runAll();
    await unhold(release);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect((await job(release.id)).status).toBe("failed");

    const [clientA] = await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A));
    const [clientB] = await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B));
    const ofA = await show(b.ids.A);
    expect(ofA.view.kind).toBe("stopFailed");
    expect(ofA.screensToCleanUp).toEqual([link(s3)]);
    const shownA = JSON.stringify(ofA);
    for (const secret of [clientB!.name, b.ids.B, s2.id, "Comptoir B"]) expect(shownA).not.toContain(secret);

    const ofB = await show(b.ids.B);
    expect(ofB.view.kind).toBe("stopped");
    expect(ofB.screensToCleanUp).toEqual([]);
    const shownB = JSON.stringify(ofB);
    for (const secret of [clientA!.name, b.ids.A, s3.id, s1.id, "Caisse", "Vitrine"]) expect(shownB).not.toContain(secret);
  });
});
