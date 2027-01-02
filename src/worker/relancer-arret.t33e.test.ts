// T33e — arrêt d'un client désactivé qui n'a plus aucun écran (ni campagne ni
// diffusion express) : aucune tâche de suivi n'est créée, mais un écran
// quitté et pas nettoyé dans Xibo doit quand même être signalé (« Arrêt
// incomplet » + lien), avec la même règle pour « Relancer l'arrêt ». Et : un
// arrêt « sauté » (écran plus à ce client) n'est pas un arrêt réussi.
// Contre le Xibo simulé (base PGlite, worker réel). Voir docs/decisions.md,
// « 2026-12-08 — T33e ».
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { SUSPEND_STEP_KEY } from "@/server/auth/suspend-step";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { auditLog, jobs, screens } from "@/server/db/schema";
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
  b.shift(NOW.getTime() - Date.now());
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);

type ScreenRow = typeof screens.$inferSelect;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runAll(maxRuns = 200) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

/** Contenu de la liste habituelle du client sur l'écran (dans le Xibo simulé). */
function putContentOn(s: ScreenRow, name: string) {
  const st = b.mock.state;
  const widgetId = nextId(st, "widget");
  st.widgets.set(widgetId, {
    widgetId,
    playlistId: s.xiboPlaylistId!,
    type: "image",
    name,
    duration: 10,
    useDuration: 1,
    displayOrder: 1,
    fromDt: null,
    toDt: null,
    deleteOnExpiry: 0,
    mediaIds: [],
  });
}
const contentOn = (s: ScreenRow, name: string) =>
  [...b.mock.state.widgets.values()].some((x) => x.playlistId === s.xiboPlaylistId && x.name === name);

const storage = () => ({ data, storageDir: b.deps.config.storageDir });

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
}

let s1: ScreenRow;
let s2: ScreenRow;
let s3: ScreenRow;

/** A : écrans 1 et 3 (« Vitrine », « Caisse ») ; B : écran 2 (« Comptoir B »). */
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});

const show = (clientId: string, locale: "fr" | "en" = "fr") =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active: false }, NOW, { data, locale });
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const auditCount = async () => (await b.handle.db.select().from(auditLog)).length;
const retry = (clientId = b.ids.A) => retryClientStop(b.ctx.admin, clientId, { data, now: later(600_000) });
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

async function releaseFails(s: ScreenRow) {
  xiboDown();
  await unassignScreen(b.ctx.admin, s.id, storage());
  await runAll();
  b.mock.clearFaults();
}
async function releaseSucceeds(s: ScreenRow) {
  await unassignScreen(b.ctx.admin, s.id, storage());
  await runAll();
}
async function setClient(clientId: string, active: boolean, at: Date) {
  await setClientActive(b.ctx.admin, clientId, active, { data, now: at });
  await runAll();
}

const link = (s: ScreenRow) => ({ href: `/admin/ecrans/${s.id}`, label: "Ouvrir la page de l'écran à nettoyer" });
const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";

/** Relance refusée (« écran ailleurs ») sans rien écrire : ni tâche, ni audit. */
async function expectRefusedWithoutWrite(clientId = b.ids.A) {
  const before = await allJobs();
  const audit = await auditCount();
  expect(await retry(clientId)).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect(await auditCount()).toBe(audit);
}

describe("T33e — client désactivé sans plus aucun écran", () => {
  it("un écran libéré sans succès : « Arrêt incomplet » + lien, relance refusée ; « Réessayer » réussi → rien d'alarmant", async () => {
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    const jobsBefore = (await allJobs()).length;
    await setClient(b.ids.A, false, later(30_000));
    // Aucune tâche de suivi : A n'a plus rien à couper.
    expect((await allJobs()).length).toBe(jobsBefore);
    expect(contentOn(s3, "Promo A")).toBe(true);

    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false, active: false });
    expect(view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/1\)/);
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    // En anglais : même état, textes traduits, sans jargon.
    const en = await show(b.ids.A, "en");
    expect(en.view.kind).toBe("stopFailed");
    expect(en.view.text).toMatch(/^Stop incomplete \(failed: 1\/1\)/);
    expect(en.screensToCleanUp).toEqual([{ href: `/admin/ecrans/${s3.id}`, label: "Open the page of the screen to clean up" }]);
    for (const text of [view.text!, en.view.text!]) {
      expect(text).not.toMatch(/\/api\/|\b[45]\d\d\b|displayGroup|playlist|layout/i);
    }

    // « Réessayer » sur la page de l'écran, pas encore exécuté : en cours.
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    expect(await retry()).toEqual({ status: "running" });

    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    // Plus rien à signaler : pas de faux « incomplet », relance « pas nécessaire ».
    expect(await show(b.ids.A)).toEqual({
      view: { kind: null, text: null, active: false, suspendedText: null, canRetryStop: false },
      screensToCleanUp: [],
    });
    const audit = await auditCount();
    expect(await retry()).toEqual({ status: "notNeeded" });
    expect(await auditCount()).toBe(audit);
  });

  it("cas sain : toutes les libérations ont réussi → rien d'alarmant (ni « incomplet », ni lien), relance « pas nécessaire »", async () => {
    await releaseSucceeds(s1);
    await releaseSucceeds(s3);
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view.kind).toBeNull();
    expect(view.text).toBeNull();
    expect(screensToCleanUp).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("dernier suivi = une réactivation plus ancienne, puis tous les écrans libérés (un sans succès) et désactivation : « Arrêt incomplet »", async () => {
    await setClient(b.ids.A, false, later(10_000));
    await setClient(b.ids.A, true, later(20_000));
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    expect((await show(b.ids.A)).view.kind).toBeNull();
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("client réactivé : pas de reprise des écrans quittés (fiche inchangée)", async () => {
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    await setClient(b.ids.A, true, later(60_000));
    const st = await loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.A, active: true }, NOW, { data });
    expect(st.view.kind).toBeNull();
    expect(st.screensToCleanUp).toEqual([]);
  });
});

describe("T33e — isolation entre deux clients sans plus aucun écran", () => {
  it("les écrans quittés de A n'apparaissent pas chez B, et réciproquement", async () => {
    putContentOn(s3, "Promo A");
    putContentOn(s2, "Promo B");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await releaseFails(s2);
    await setClient(b.ids.A, false, later(30_000));
    await setClient(b.ids.B, false, later(40_000));

    const a = await show(b.ids.A);
    const bb = await show(b.ids.B);
    expect(a.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(a.screensToCleanUp).toEqual([link(s3)]);
    expect(bb.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(bb.screensToCleanUp).toEqual([link(s2)]);
    for (const locale of ["fr", "en"] as const) {
      const shownA = JSON.stringify(await show(b.ids.A, locale));
      const shownB = JSON.stringify(await show(b.ids.B, locale));
      expect(shownA).not.toContain(s2.id);
      expect(shownA).not.toContain(b.ids.B);
      expect(shownA).not.toContain("Comptoir B");
      expect(shownB).not.toContain(s3.id);
      expect(shownB).not.toContain(s1.id);
      expect(shownB).not.toContain(b.ids.A);
      expect(shownB).not.toContain("Caisse");
      expect(shownB).not.toContain("Vitrine");
    }
    // Données brutes du suivi : seulement des tâches du client concerné.
    const latestA = (await data.clients.screensState(b.ctx.admin, b.ids.A, NOW)).latest!;
    const latestB = (await data.clients.screensState(b.ctx.admin, b.ids.B, NOW)).latest!;
    expect(latestA.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
    expect(latestB.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
    expect([...latestA.screenCleanup.keys()]).toEqual([s3.id]);
    expect([...latestB.screenCleanup.keys()]).toEqual([s2.id]);

    // Les deux relances refusées sans rien écrire.
    await expectRefusedWithoutWrite(b.ids.A);
    await expectRefusedWithoutWrite(b.ids.B);

    // Nettoyer l'écran de B ne change rien chez A (et inversement).
    await releaseSucceeds(s2);
    expect((await show(b.ids.B)).view.kind).toBeNull();
    expect((await show(b.ids.A)).screensToCleanUp).toEqual([link(s3)]);
    expect(contentOn(s3, "Promo A")).toBe(true);
  });

  it("A désactivé sans écran, B actif avec ses écrans : la fiche de B (actif) ne reprend rien de A", async () => {
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    const st = await loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.B, active: true }, NOW, { data });
    expect(st.view.kind).toBeNull();
    expect(st.screensToCleanUp).toEqual([]);
    expect((await data.clients.screensState(b.ctx.admin, b.ids.B, NOW)).latest).toBeNull();
  });
});

describe("T33e — un arrêt « sauté » n'est pas un arrêt réussi", () => {
  it("tâche d'arrêt passée (« écran plus à ce client »), libération ratée, réactivation, désactivation : « Arrêt incomplet »", async () => {
    putContentOn(s3, "Promo A");
    // Désactivation de A : tâches d'arrêt demandées, pas encore exécutées.
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(10_000) });
    const stopS3 = (await allJobs()).find(
      (j) => j.clientId === b.ids.A && j.type === "prepare_screen" && j.payload.screenId === s3.id && j.status === "pending",
    )!;
    expect(stopS3).toBeDefined();
    // Libération de l'écran 3 pendant que le worker venait de prendre la tâche
    // d'arrêt (course, T33 tour 3) : simulée en remettant la tâche en attente
    // après la libération (qui l'avait marquée « remplacée »).
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await b.handle.db
      .update(jobs)
      .set({ status: "pending", error: null, finishedAt: null, runAfter: null })
      .where(and(eq(jobs.id, stopS3.id), eq(jobs.clientId, b.ids.A)));
    await runAll();
    b.mock.clearFaults();
    const [passed] = await b.handle.db.select().from(jobs).where(eq(jobs.id, stopS3.id));
    expect(passed!.status).toBe("succeeded");
    expect(passed!.steps).toEqual([{ key: SUSPEND_STEP_KEY, label: SUSPEND_NOT_CONCERNED, status: "skipped" }]);
    // L'écran n'a été ni arrêté, ni libéré : la liste de A y est encore.
    expect(contentOn(s3, "Promo A")).toBe(true);
    // La libération est bien plus récente que la tâche d'arrêt, en base.
    const release = (await allJobs()).filter((j) => j.clientId === null && j.payload.screenId === s3.id).at(-1)!;
    expect(release.status).toBe("failed");
    const order = (await b.handle.db.execute(
      sql`SELECT (SELECT created_at FROM jobs WHERE id = ${release.id}) > (SELECT created_at FROM jobs WHERE id = ${stopS3.id}) AS after`,
    )) as unknown as { rows: { after: boolean }[] };
    expect(order.rows[0]!.after).toBe(true);

    await setClient(b.ids.A, true, later(20_000));
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await retry()).toEqual({ status: "notNeeded" });
  });
});
