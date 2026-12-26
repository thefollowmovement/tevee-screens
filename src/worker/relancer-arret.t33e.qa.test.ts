// T33e QA — cas limites de l'arrêt d'un client désactivé qui n'a plus aucun
// écran (aucune tâche de suivi créée par la désactivation). Contre le Xibo
// simulé (base PGlite, worker réel). Voir docs/decisions.md, « 2026-12-08 — T33e ».
//   - plusieurs écrans quittés dont un seul non nettoyé ; deux non nettoyés (pluriel fr/en) ;
//   - désactivation → réactivation → désactivation sans aucun écran ;
//   - « Réessayer » de la libération en cours, puis raté, puis réussi ;
//   - écran libéré puis attribué à B avec préparation ratée ;
//   - client avec un écran encore à lui + un écran quitté non nettoyé ;
//   - client jamais attribué à aucun écran, puis désactivé ;
//   - ancien suivi de désactivation + réactivation sans tâche + même écran rendu puis mal libéré ;
//   - accès (commerçant, admin dans l'espace d'un client) et isolation A/B.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { auditLog, clients, jobs, restaurants, screens } from "@/server/db/schema";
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
const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";
const ELSEWHERE_TWO = "2 écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo";
const ELSEWHERE_TWO_EN = "2 screens that no longer belong to this client weren't cleaned up in Xibo";
const NOTHING = { kind: null, text: null, active: false, suspendedText: null, canRetryStop: false };
const JARGON = /\/api\/|\b[45]\d\d\b|displayGroup|display group|playlist|layout|schedule|unschedule|prepare_screen|undefined|null|NaN|\{count\}|\{failed\}/i;

/** Relance refusée (« écran ailleurs ») sans rien écrire : ni tâche, ni audit. */
async function expectRefusedWithoutWrite(clientId = b.ids.A) {
  const before = await allJobs();
  const audit = await auditCount();
  expect(await retry(clientId)).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect(await auditCount()).toBe(audit);
}
/** Relance « pas nécessaire » sans rien écrire. */
async function expectNotNeededWithoutWrite(clientId = b.ids.A) {
  const before = await allJobs();
  const audit = await auditCount();
  expect(await retry(clientId)).toEqual({ status: "notNeeded" });
  expect(await allJobs()).toEqual(before);
  expect(await auditCount()).toBe(audit);
}

describe("T33e QA — plusieurs écrans quittés", () => {
  it("trois écrans quittés, un seul non nettoyé : « 1 écran », un seul lien, relance refusée sans écriture", async () => {
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    putContentOn(s2, "Promo A");
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    // Libération de l'écran 2 ratée, puis « Réessayer » réussi.
    await releaseFails(s2);
    await releaseSucceeds(s2);
    expect(contentOn(s2, "Promo A")).toBe(false);
    expect(contentOn(s3, "Promo A")).toBe(true);

    const jobsBefore = (await allJobs()).length;
    await setClient(b.ids.A, false, later(30_000));
    expect((await allJobs()).length).toBe(jobsBefore);

    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/1\)/);
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();
  });

  it("deux écrans quittés non nettoyés : pluriel correct en français et en anglais, deux liens dans l'ordre", async () => {
    putContentOn(s1, "Promo A");
    putContentOn(s3, "Promo A");
    await releaseFails(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));

    const fr = await show(b.ids.A);
    expect(fr.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(fr.view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 2\/2\)/);
    expect(fr.view.text).toContain(ELSEWHERE_TWO);
    // Plusieurs liens : numérotés (libellés distincts pour les lecteurs d'écran).
    expect(fr.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s1.id}`, label: "Ouvrir la page de l'écran à nettoyer n° 1" },
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer n° 2" },
    ]);

    const en = await show(b.ids.A, "en");
    expect(en.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(en.view.text).toMatch(/^Stop incomplete \(failed: 2\/2\)/);
    expect(en.view.text).toContain(ELSEWHERE_TWO_EN);
    // Pas de français dans l'anglais.
    expect(en.view.text).not.toMatch(/écran|Arrêt|Réessayer/);
    expect(en.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s1.id}`, label: "Open the page of screen to clean up no. 1" },
      { href: `/admin/ecrans/${s3.id}`, label: "Open the page of screen to clean up no. 2" },
    ]);
    for (const text of [fr.view.text!, en.view.text!]) expect(text).not.toMatch(JARGON);
    await expectRefusedWithoutWrite();

    // Un des deux nettoyé : « 1 écran » ; puis les deux : plus rien.
    await releaseSucceeds(s1);
    const one = await show(b.ids.A);
    expect(one.view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/1\)/);
    expect(one.screensToCleanUp).toEqual([link(s3)]);
    await releaseSucceeds(s3);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });
});

describe("T33e QA — cycles de désactivation sans aucun écran", () => {
  it("désactivation → réactivation → désactivation sans aucun écran : toujours « Arrêt incomplet », rien d'affiché quand le client est actif", async () => {
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    const jobsBefore = (await allJobs()).length;
    await setClient(b.ids.A, false, later(30_000));
    expect((await show(b.ids.A)).screensToCleanUp).toEqual([link(s3)]);

    await setClient(b.ids.A, true, later(60_000));
    // Client actif : rien d'affiché (pas de reprise des écrans quittés).
    expect(await show(b.ids.A, "fr", true)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    expect(await retry()).toEqual({ status: "clientActive" });

    await setClient(b.ids.A, false, later(90_000));
    // Aucune tâche créée par les trois changements d'état.
    expect((await allJobs()).length).toBe(jobsBefore);
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();
    expect(contentOn(s3, "Promo A")).toBe(true);
  });

  it("« Réessayer » en attente → « Arrêt en cours » (relance « en cours ») ; raté → de nouveau « Arrêt incomplet » ; réussi → rien", async () => {
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));

    // « Réessayer » demandé, pas encore exécuté.
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const pending = await show(b.ids.A);
    expect(pending.view).toMatchObject({ kind: "stopping", canRetryStop: false });
    expect(pending.screensToCleanUp).toEqual([]);
    const before = await allJobs();
    expect(await retry()).toEqual({ status: "running" });
    expect(await allJobs()).toEqual(before);

    // Le « Réessayer » échoue à son tour.
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    const again = await show(b.ids.A);
    expect(again.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(again.view.text).toContain(ELSEWHERE_ONE);
    expect(again.screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    expect(contentOn(s3, "Promo A")).toBe(false);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });
});

describe("T33e QA — écran parti chez un autre client", () => {
  it("libération ratée puis écran attribué à B avec préparation ratée : A « Arrêt incomplet » sans rien de B ; préparation de B réussie → A propre", async () => {
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Écran secret de B", storage());
    await runAll();
    b.mock.clearFaults();
    await setClient(b.ids.A, false, later(30_000));

    const a = await show(b.ids.A);
    expect(a.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(a.view.text).toContain(ELSEWHERE_ONE);
    expect(a.screensToCleanUp).toEqual([link(s3)]);
    const shownA = JSON.stringify([a, await show(b.ids.A, "en")]);
    expect(shownA).not.toContain(b.ids.B);
    expect(shownA).not.toContain("Écran secret de B");
    expect(shownA).not.toContain("Boulangerie");
    // Les tâches remontées pour A sont toutes à A.
    const latestA = (await data.clients.screensState(b.ctx.admin, b.ids.A, NOW)).latest!;
    expect(latestA.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
    await expectRefusedWithoutWrite();

    // B (actif) : sa fiche ne reprend rien de A.
    expect(await show(b.ids.B, "fr", true)).toEqual({ view: NOTHING, screensToCleanUp: [] });

    // « Réessayer » de la préparation pour B : réussi → l'écran est nettoyé pour A.
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Écran secret de B", storage());
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });

  it("libération réussie puis préparation ratée chez B : rien n'est reproché à A", async () => {
    await releaseSucceeds(s1);
    await releaseSucceeds(s3);
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Écran B", storage());
    await runAll();
    b.mock.clearFaults();
    await setClient(b.ids.A, false, later(30_000));
    expect(await show(b.ids.A)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite();
  });
});

describe("T33e QA — client qui garde un écran", () => {
  it("un écran encore à A + un écran quitté non nettoyé : arrêt suivi sur l'écran gardé, l'écran quitté reste signalé", async () => {
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));

    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    expect((await show(b.ids.A)).view).toMatchObject({ kind: "stopped", canRetryStop: false });
    await expectNotNeededWithoutWrite();
  });
});

describe("T33e QA — client jamais attribué", () => {
  it("client sans aucun écran ni historique, désactivé : rien d'alarmant, relance « pas nécessaire », aucune tâche", async () => {
    const [c] = await b.handle.db.insert(clients).values({ name: "Fleuriste Rose" }).returning();
    await b.handle.db.insert(restaurants).values({ clientId: c!.id, name: "Fleuriste Rose" });
    const before = (await allJobs()).length;
    await setClient(c!.id, false, later(30_000));
    expect((await allJobs()).length).toBe(before);
    expect(await show(c!.id)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    expect(await show(c!.id, "en")).toEqual({ view: NOTHING, screensToCleanUp: [] });
    expect((await data.clients.screensState(b.ctx.admin, c!.id, NOW)).latest).toBeNull();
    await expectNotNeededWithoutWrite(c!.id);
    // Réactivation puis désactivation : toujours rien.
    await setClient(c!.id, true, later(60_000));
    await setClient(c!.id, false, later(90_000));
    expect(await show(c!.id)).toEqual({ view: NOTHING, screensToCleanUp: [] });
  });

  it("client jamais attribué, désactivé alors que A a un écran quitté non nettoyé : rien de A chez lui", async () => {
    putContentOn(s3, "Promo A");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(20_000));
    const [c] = await b.handle.db.insert(clients).values({ name: "Fleuriste Rose" }).returning();
    await b.handle.db.insert(restaurants).values({ clientId: c!.id, name: "Fleuriste Rose" });
    await setClient(c!.id, false, later(30_000));
    expect(await show(c!.id)).toEqual({ view: NOTHING, screensToCleanUp: [] });
    await expectNotNeededWithoutWrite(c!.id);
  });
});

describe("T33e QA — ancien suivi de désactivation, réactivation sans tâche", () => {
  // A désactivé avec un écran (arrêt réussi, suivi à t1) ; écran libéré
  // pendant qu'A est désactivé ; réactivation sans aucun écran (aucune tâche :
  // le dernier suivi reste la désactivation t1) ; MÊME écran rendu à A et
  // préparé, puis libéré sans succès ; nouvelle désactivation sans aucun écran
  // (aucune tâche). La liste de A passe encore sur l'écran 3.
  // Défaut trouvé en QA T33e (tour 1) : `latestClientStateJobs` repart sur
  // l'ancien suivi t1 (dernier marqueur = « inactive ») ; `carriedOverScreenJobs`
  // écarte l'écran 3 parce qu'il figure dans ce suivi (`inLatest`), alors que
  // la dernière tâche de A sur cet écran est la préparation, plus récente :
  // fiche « Tout est arrêté » et relance « pas nécessaire », à tort.
  async function scenario() {
    await releaseSucceeds(s1);
    await setClient(b.ids.A, false, later(10_000));
    await releaseSucceeds(s3);
    await setClient(b.ids.A, true, later(20_000));
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    putContentOn(s3, "Promo A");
    await releaseFails(s3);
    const jobsBefore = (await allJobs()).length;
    await setClient(b.ids.A, false, later(30_000));
    expect((await allJobs()).length).toBe(jobsBefore);
    expect(contentOn(s3, "Promo A")).toBe(true);
  }

  it("jamais « Tout est arrêté » alors que la liste de A passe encore sur l'écran", async () => {
    await scenario();
    const { view } = await show(b.ids.A);
    expect(view.kind).not.toBe("stopped");
    expect(await retry()).not.toEqual({ status: "notNeeded" });
  });

  it("« Arrêt incomplet » + lien vers l'écran, relance refusée sans écriture", async () => {
    await scenario();
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(screensToCleanUp).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();
  });

  it("variante : écran DIFFÉRENT de l'ancien suivi rendu à A puis mal libéré → « Arrêt incomplet »", async () => {
    await releaseSucceeds(s1);
    await setClient(b.ids.A, false, later(10_000));
    await releaseSucceeds(s3);
    await setClient(b.ids.A, true, later(20_000));
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    putContentOn(s1, "Promo A");
    await releaseFails(s1);
    await setClient(b.ids.A, false, later(30_000));
    const { view, screensToCleanUp } = await show(b.ids.A);
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(screensToCleanUp).toEqual([link(s1)]);
    await expectRefusedWithoutWrite();
  });
});

describe("T33e QA — accès et isolation", () => {
  it("commerçant de A, commerçant de B, admin dans l'espace de A : fiche et relance refusées, rien n'est écrit", async () => {
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setClient(b.ids.A, false, later(30_000));
    const acting: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A } as AccessContext;
    const before = await allJobs();
    const audit = await auditCount();
    for (const ctx of [b.ctx.a, b.ctx.b, acting]) {
      await expect(
        loadClientScreensStateWithLinks(ctx, { id: b.ids.A, active: false }, NOW, { data }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(data.clients.screensState(ctx, b.ids.A, NOW)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(retryClientStop(ctx, b.ids.A, { data, now: later(600_000) })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
    }
    expect(await allJobs()).toEqual(before);
    expect(await auditCount()).toBe(audit);
  });

  it("A et B sans écran, chacun un écran mal libéré ; « Réessayer » en cours chez B ne change rien chez A", async () => {
    putContentOn(s3, "Promo A");
    putContentOn(s2, "Promo B");
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await releaseFails(s2);
    await setClient(b.ids.A, false, later(30_000));
    await setClient(b.ids.B, false, later(40_000));

    await unassignScreen(b.ctx.admin, s2.id, storage());
    expect((await show(b.ids.B)).view).toMatchObject({ kind: "stopping" });
    const a = await show(b.ids.A);
    expect(a.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(a.screensToCleanUp).toEqual([link(s3)]);
    expect(JSON.stringify(a)).not.toContain(s2.id);
    await expectRefusedWithoutWrite(b.ids.A);
    expect(await retry(b.ids.B)).toEqual({ status: "running" });
  });
});
