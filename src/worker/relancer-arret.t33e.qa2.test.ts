// T33e QA (tour 2) — cas limites autour de la correction de
// `carriedOverScreenJobs` : un écran présent dans un ANCIEN suivi de
// désactivation, rendu ensuite au client (réactivation sans tâche) puis
// reparti. Contre le Xibo simulé (base PGlite, worker réel).
// Voir docs/decisions.md, « T33e », « Tour 2 ».
//   - écran rendu puis BIEN libéré : pas de faux « Arrêt incomplet » ;
//   - écran rendu, mal libéré, puis « Réessayer » réussi : redevient propre ;
//   - plusieurs écrans dans l'ancien suivi, un seul rendu et mal libéré ;
//   - écran rendu et encore au client à la nouvelle désactivation (T32 inchangé) ;
//   - préparation « remplacée par une nouvelle attribution » dans l'historique ;
//   - isolation A/B sur ce scénario ; fiche en anglais.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { auditLog, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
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
/** Événements planifiés sur le groupe d'affichage de l'écran (dans le Xibo simulé). */
const eventsOn = (s: ScreenRow) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s.xiboDisplayGroupId!)).length;

const storage = () => ({ data, storageDir: b.deps.config.storageDir });

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
}
/** Attribution par le chemin normal (sans forcer la base), exécutée. */
async function give(s: ScreenRow, clientId: string, name: string) {
  await assignScreen(b.ctx.admin, s.id, clientId, name, storage());
  await runAll();
  return screenRow(s.id);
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

const show = (clientId: string, locale: "fr" | "en" = "fr", active = false) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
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
const linkEn = (s: ScreenRow) => ({ href: `/admin/ecrans/${s.id}`, label: "Open the page of the screen to clean up" });
const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";
const NOTHING = { kind: null, text: null, active: false, suspendedText: null, canRetryStop: false };
const JARGON = /\/api\/|\b[45]\d\d\b|displayGroup|display group|playlist|layout|schedule|unschedule|prepare_screen|undefined|null|NaN|\{count\}|\{failed\}|\{total\}/i;

async function expectRefusedWithoutWrite(clientId = b.ids.A) {
  const before = await allJobs();
  const audit = await auditCount();
  expect(await retry(clientId)).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect(await auditCount()).toBe(audit);
}
async function expectNotNeededWithoutWrite(clientId = b.ids.A) {
  const before = await allJobs();
  const audit = await auditCount();
  expect(await retry(clientId)).toEqual({ status: "notNeeded" });
  expect(await allJobs()).toEqual(before);
  expect(await auditCount()).toBe(audit);
}

/**
 * Ancien suivi : A désactivé alors qu'il n'a plus que l'écran 3 (arrêt réussi,
 * suivi t1) ; écran 3 libéré ; A réactivé sans aucun écran (aucune tâche : le
 * dernier suivi reste t1).
 */
async function oldStopThenReactivatedWithoutScreen() {
  await releaseSucceeds(s1);
  await setClient(b.ids.A, false, later(10_000));
  expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopped" });
  await releaseSucceeds(s3);
  const before = (await allJobs()).length;
  await setClient(b.ids.A, true, later(20_000));
  expect((await allJobs()).length).toBe(before);
}

describe("T33e QA2 — écran rendu au client après un ancien suivi", () => {
  it("rendu puis BIEN libéré, nouvelle désactivation : pas de faux « Arrêt incomplet », relance « pas nécessaire »", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s3);
    expect(contentOn(s3, "Promo A")).toBe(false);
    await setClient(b.ids.A, false, later(30_000));

    const fr = await show(b.ids.A);
    expect(fr.view.kind).not.toBe("stopFailed");
    expect(fr.screensToCleanUp).toEqual([]);
    const en = await show(b.ids.A, "en");
    expect(en.view.kind).not.toBe("stopFailed");
    expect(en.screensToCleanUp).toEqual([]);
    await expectNotNeededWithoutWrite();
  });

  it("rendu, mal libéré, puis « Réessayer » de la libération réussi : « Arrêt incomplet » puis plus rien", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));

    const ko = await show(b.ids.A);
    expect(ko.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(ko.view.text).toContain(ELSEWHERE_ONE);
    expect(ko.screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    // « Réessayer » en attente : « Arrêt en cours », relance « en cours ».
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopping", canRetryStop: false });
    expect(await retry()).toEqual({ status: "running" });
    await runAll();

    expect(contentOn(s3, "Promo A")).toBe(false);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });

  it("rendu puis mal libéré deux fois, puis le « Réessayer » réussit : jamais « Tout est arrêté » avant", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopFailed" });
    await releaseSucceeds(s3);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
  });

  it("deux écrans dans l'ancien suivi, un seul rendu et mal libéré : un seul lien, l'autre n'est pas reproché", async () => {
    // Ancien suivi t1 avec les écrans 1 et 3 (arrêts réussis).
    await setClient(b.ids.A, false, later(10_000));
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopped" });
    await releaseSucceeds(s1);
    await releaseSucceeds(s3);
    await setClient(b.ids.A, true, later(20_000));
    // Seul l'écran 3 revient à A, puis repart mal.
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    const before = (await allJobs()).length;
    await setClient(b.ids.A, false, later(30_000));
    expect((await allJobs()).length).toBe(before);

    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    const after = await show(b.ids.A);
    expect(after.view.kind).not.toBe("stopFailed");
    expect(after.screensToCleanUp).toEqual([]);
    await expectNotNeededWithoutWrite();
  });

  it("ancien arrêt RATÉ sur l'écran, libération réussie, écran rendu puis mal libéré : « Arrêt incomplet » ; nettoyé → plus rien", async () => {
    await releaseSucceeds(s1);
    xiboDown();
    await setClient(b.ids.A, false, later(10_000));
    b.mock.clearFaults();
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopFailed" });
    await releaseSucceeds(s3);
    await setClient(b.ids.A, true, later(20_000));
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/1\)/);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();
    await releaseSucceeds(s3);
    expect((await show(b.ids.A)).view.kind).not.toBe("stopFailed");
    await expectNotNeededWithoutWrite();
  });

  it("deux écrans dans l'ancien suivi, les DEUX rendus puis mal libérés : deux liens, dans l'ordre", async () => {
    await setClient(b.ids.A, false, later(10_000));
    await releaseSucceeds(s1);
    await releaseSucceeds(s3);
    await setClient(b.ids.A, true, later(20_000));
    s1 = await give(s1, b.ids.A, "Vitrine");
    s3 = await give(s3, b.ids.A, "Caisse");
    await releaseFails(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s1.id}`, `/admin/ecrans/${s3.id}`]);
    await expectRefusedWithoutWrite();
  });

  it("rendu et ENCORE à A à la nouvelle désactivation : nouveau suivi T32, arrêt fait sur l'écran, « Tout est arrêté »", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    expect(eventsOn(s3)).toBeGreaterThan(0);
    const before = (await allJobs()).length;
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(30_000) });
    // Une tâche d'arrêt est demandée pour l'écran 3.
    expect((await allJobs()).length).toBeGreaterThan(before);
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopping" });
    await runAll();
    expect(eventsOn(s3)).toBe(0);
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(screensToCleanUp).toEqual([]);
    await expectNotNeededWithoutWrite();
  });

  it("rendu et encore à A, arrêt raté (Xibo en panne) : « Arrêt incomplet » avec « Relancer l'arrêt » possible, relance réussie", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    xiboDown();
    await setClient(b.ids.A, false, later(30_000));
    b.mock.clearFaults();
    const ko = await show(b.ids.A);
    expect(ko.view).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(ko.screensToCleanUp).toEqual([]);
    expect(await retry()).toMatchObject({ status: "requested" });
    await runAll();
    expect(eventsOn(s3)).toBe(0);
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopped" });
  });
});

describe("T33e QA2 — préparation « remplacée » dans l'historique", () => {
  it("rendu à A mais préparation remplacée par une libération avant de tourner, libération ratée : rien reproché à A", async () => {
    await oldStopThenReactivatedWithoutScreen();
    // Attribution à A demandée, pas exécutée, puis libération (remplace la préparation).
    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage());
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const replaced = (await allJobs()).filter(
      (j) =>
        j.type === "prepare_screen" &&
        j.clientId === b.ids.A &&
        j.payload.screenId === s3.id &&
        j.error === JOB_REPLACED_BY_ASSIGNMENT,
    );
    expect(replaced).toHaveLength(1);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    await setClient(b.ids.A, false, later(30_000));
    // La liste de A n'a jamais été remise sur l'écran (préparation jamais exécutée) :
    // l'ancien arrêt réussi reste la fin de l'histoire de A sur cet écran.
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view.kind).not.toBe("stopFailed");
    expect(screensToCleanUp).toEqual([]);
    await expectNotNeededWithoutWrite();
  });

  it("rendu à A et préparé ; libération remplacée par une attribution à B dont la préparation rate : A « Arrêt incomplet », puis propre quand B est préparé", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    // Libération demandée puis remplacée (pas exécutée) par une attribution à B.
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Écran secret de B", storage());
    expect(
      (await allJobs()).some(
        (j) => j.type === "prepare_screen" && j.clientId === null && j.error === JOB_REPLACED_BY_ASSIGNMENT,
      ),
    ).toBe(true);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    await setClient(b.ids.A, false, later(30_000));

    const a = await show(b.ids.A);
    expect(a.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(a.screensToCleanUp).toEqual([link(s3)]);
    const shown = JSON.stringify([a, await show(b.ids.A, "en")]);
    expect(shown).not.toContain(b.ids.B);
    expect(shown).not.toContain("Écran secret de B");
    await expectRefusedWithoutWrite();

    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Écran secret de B", storage());
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });
});

describe("T33e QA2 — isolation A/B", () => {
  it("écran passé par A (ancien suivi) puis par B, mal libéré par B : seul B est « incomplet »", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.B, "Écran B");
    putContentOn(s3, "Promo B");
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    await setClient(b.ids.B, true, later(31_000));

    // A : sa dernière histoire sur l'écran 3 est son arrêt réussi.
    const a = await show(b.ids.A);
    expect(a.view.kind).not.toBe("stopFailed");
    expect(a.screensToCleanUp).toEqual([]);
    expect(JSON.stringify(a)).not.toContain(b.ids.B);
    await expectNotNeededWithoutWrite();
    const latestA = (await data.clients.screensState(b.ctx.admin, b.ids.A, NOW)).latest;
    expect((latestA?.jobs ?? []).every((j) => j.clientId === b.ids.A)).toBe(true);
  });

  it("scénario de la correction chez A et chez B en même temps : chacun ne voit que son écran", async () => {
    // B a lui aussi un ancien suivi sur l'écran 2, puis le récupère et le libère mal.
    await releaseSucceeds(s1);
    await setClient(b.ids.A, false, later(10_000));
    await setClient(b.ids.B, false, later(11_000));
    await releaseSucceeds(s3);
    await releaseSucceeds(s2);
    await setClient(b.ids.A, true, later(20_000));
    await setClient(b.ids.B, true, later(21_000));
    s3 = await give(s3, b.ids.A, "Caisse");
    s2 = await give(s2, b.ids.B, "Comptoir B");
    putContentOn(s3, "Promo A");
    putContentOn(s2, "Promo B");
    await releaseFails(s3);
    await releaseFails(s2);
    await setClient(b.ids.A, false, later(30_000));
    await setClient(b.ids.B, false, later(31_000));

    const a = await show(b.ids.A);
    const bb = await show(b.ids.B);
    expect(a.view).toMatchObject({ kind: "stopFailed" });
    expect(bb.view).toMatchObject({ kind: "stopFailed" });
    expect(a.screensToCleanUp).toEqual([link(s3)]);
    expect(bb.screensToCleanUp).toEqual([link(s2)]);
    expect(JSON.stringify(a)).not.toContain(s2.id);
    expect(JSON.stringify(bb)).not.toContain(s3.id);
    for (const id of [b.ids.A, b.ids.B]) {
      const latest = (await data.clients.screensState(b.ctx.admin, id, NOW)).latest!;
      expect(latest.jobs.every((j) => j.clientId === id)).toBe(true);
    }
    await expectRefusedWithoutWrite(b.ids.A);
    await expectRefusedWithoutWrite(b.ids.B);

    // B nettoyé : A reste « incomplet », B ne l'est plus.
    await releaseSucceeds(s2);
    expect((await show(b.ids.A)).screensToCleanUp).toEqual([link(s3)]);
    expect((await show(b.ids.B)).view.kind).not.toBe("stopFailed");
  });
});

describe("T33e QA2 — fiche en anglais", () => {
  it("scénario de la correction en anglais : « Stop incomplete », un lien, ni français ni jargon", async () => {
    await oldStopThenReactivatedWithoutScreen();
    s3 = await give(s3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));

    const fr = await show(b.ids.A);
    const en = await show(b.ids.A, "en");
    expect(en.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(en.view.text).toMatch(/^Stop incomplete \(failed: 1\/1\)/);
    expect(en.view.text).toContain("1 screen that no longer belongs to this client wasn't cleaned up in Xibo");
    expect(en.view.text).not.toMatch(/écran|Arrêt|Réessayer/);
    expect(en.screensToCleanUp).toEqual([linkEn(s3)]);
    expect(fr.view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/1\)/);
    for (const text of [fr.view.text!, en.view.text!]) expect(text).not.toMatch(JARGON);
  });
});
