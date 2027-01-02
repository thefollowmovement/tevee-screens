// T33c QA — écran libéré non nettoyé, repris d'un suivi d'arrêt précédent.
// Cas limites contre le Xibo simulé (base PGlite, worker réel) :
//   - isolation : l'écran libéré passe ensuite au client B (préparation ratée
//     puis réussie ; B désactivé à son tour) ;
//   - plusieurs cycles désactivation / réactivation ; plusieurs écrans partis ;
//   - tâche d'arrêt « remplacée » (libération avant que le worker passe) ;
//   - Xibo en panne pendant la libération puis pendant « Réessayer » ;
//   - client actif (remis en route) : fiche inchangée ;
//   - anciennes limites connues de T33c, corrigées en T33d.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { loadClientScreensState, loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { auditLog, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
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

const alwaysOf = (s: ScreenRow) =>
  [...b.mock.state.events.values()].filter(
    (e) =>
      e.displayGroupIds.includes(s.xiboDisplayGroupId!) &&
      e.eventTypeId === XIBO_EVENT_TYPE.layout &&
      e.campaignId === s.xiboCampaignId &&
      e.isPriority === 0,
  );

/** La liste publiée de A sur un écran : un widget « Promo café » dans sa playlist dédiée. */
function putAContentOn(s: ScreenRow) {
  const st = b.mock.state;
  const widgetId = nextId(st, "widget");
  st.widgets.set(widgetId, {
    widgetId,
    playlistId: s.xiboPlaylistId!,
    type: "image",
    name: "Promo café",
    duration: 10,
    useDuration: 1,
    displayOrder: 1,
    fromDt: null,
    toDt: null,
    deleteOnExpiry: 0,
    mediaIds: [],
  });
}
const aListOn = (s: ScreenRow) =>
  [...b.mock.state.widgets.values()].some((x) => x.playlistId === s.xiboPlaylistId && x.name === "Promo café");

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

const stateOf = (clientId: string, active = false, locale: "fr" | "en" = "fr") =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
const linksOf = async (clientId: string, active = false, locale: "fr" | "en" = "fr") =>
  (await loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, NOW, { data, locale }))
    .screensToCleanUp;
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const jobsOf = async (clientId: string) =>
  b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId)).orderBy(jobs.createdAt, jobs.id);
const stopRetryAudit = async () =>
  (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
const retry = (clientId = b.ids.A) => retryClientStop(b.ctx.admin, clientId, { data, now: later(600_000) });
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const failAlwaysDelete = (s: ScreenRow) =>
  b.mock.control({
    type: "http",
    path: `/api/schedule/${alwaysOf(s)[0]!.eventId}`,
    method: "DELETE",
    status: 500,
    times: 10_000,
  });

/** Désactivation de A dont le retrait rate sur les écrans donnés. */
async function stopFailedOn(at: Date, ...failing: ScreenRow[]) {
  for (const s of failing) {
    putAContentOn(s);
    failAlwaysDelete(s);
  }
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: at });
  await runAll();
  b.mock.clearFaults();
}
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
async function setA(active: boolean, at: Date) {
  await setClientActive(b.ctx.admin, b.ids.A, active, { data, now: at });
  await runAll();
}

const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";
const ELSEWHERE_TWO = "2 écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo";

/** Aucune écriture et aucun audit : la relance refuse « écran ailleurs ». */
async function expectScreenElsewhereRefusal() {
  const before = await allJobs();
  const auditBefore = (await b.handle.db.select().from(auditLog)).length;
  expect(await retry()).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect((await b.handle.db.select().from(auditLog)).length).toBe(auditBefore);
  expect(await stopRetryAudit()).toEqual([]);
}

/** Arrêt raté sur l'écran 3, libération ratée, réactivation, nouvelle désactivation. */
async function cycle() {
  await stopFailedOn(NOW, s3);
  await releaseFails(s3);
  await setA(true, later(30_000));
  await setA(false, later(90_000));
}

describe("T33c QA — isolation : l'écran libéré passe ensuite au client B", () => {
  it("préparation pour B ratée (Xibo en panne) : fiche de A « Arrêt incomplet » + lien vers l'écran, rien de B (fr / en) ; fiche et tâches de B intactes ; « Réessayer » réussi → « Tout est arrêté »", async () => {
    await cycle();
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    b.mock.clearFaults();
    const failedB = (await jobsOf(b.ids.B)).find(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.status === "failed",
    )!;
    expect(failedB).toBeDefined();
    expect(aListOn(s3)).toBe(true);

    const jobsB = await jobsOf(b.ids.B);
    const stateB = await stateOf(b.ids.B, true);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);
    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await stateOf(b.ids.A, false, locale));
      expect(shown).not.toContain("Caisse secrète B");
      expect(shown).not.toContain("Comptoir B");
      expect(shown).not.toContain(b.ids.B);
      expect(shown).not.toContain(failedB.id);
      expect(shown).not.toContain(s3.id);
      if (failedB.error) expect(shown).not.toContain(failedB.error);
    }
    // Le suivi lu pour A ne contient que des tâches de A.
    const latestA = await data.clients.screensState(b.ctx.admin, b.ids.A, NOW);
    expect(latestA.latest!.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
    await expectScreenElsewhereRefusal();
    expect(await jobsOf(b.ids.B)).toEqual(jobsB);
    expect(await stateOf(b.ids.B, true)).toEqual(stateB);
    // L'écran 2 de B garde son « toujours ».
    expect(alwaysOf(s2)).toHaveLength(1);

    // « Réessayer » sur la page de l'écran (même client B).
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("écran passé à B avec succès, puis B désactivé et son arrêt raté sur cet écran : la fiche de A reste « Tout est arrêté », celle de B ne montre que son propre échec (relance possible)", async () => {
    await cycle();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });

    const s3b = await screenRow(s3.id);
    failAlwaysDelete(s3b);
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: later(120_000) });
    await runAll();
    b.mock.clearFaults();

    const stB = await stateOf(b.ids.B);
    expect(stB).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(stB.text).not.toContain("n'est plus à ce client");
    const latestB = await data.clients.screensState(b.ctx.admin, b.ids.B, NOW);
    expect(latestB.latest!.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    const latestA = await data.clients.screensState(b.ctx.admin, b.ids.A, NOW);
    expect(latestA.latest!.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
  });
});

describe("T33c QA — plusieurs cycles, plusieurs écrans", () => {
  it("trois désactivations successives (avec réactivations entre) : toujours « Arrêt incomplet » tant que l'écran libéré n'est pas nettoyé", async () => {
    await cycle();
    await setA(true, later(150_000));
    expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumed" });
    await setA(false, later(210_000));
    expect(aListOn(s3)).toBe(true);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toHaveLength(1);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("deux écrans partis non nettoyés (A garde un écran) : « 2/3 » avec deux liens numérotés ; l'un nettoyé → « 1/2 », un lien ; l'autre nettoyé → « Tout est arrêté »", async () => {
    // A : écrans 1, 2 et 3.
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    await stopFailedOn(NOW, s1, s3);
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    await releaseFails(s1);
    await releaseFails(s3);
    await setA(true, later(30_000));
    await setA(false, later(90_000));
    expect(aListOn(s1)).toBe(true);
    expect(aListOn(s3)).toBe(true);

    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 2\/3\)/);
    expect(st.text).toContain(ELSEWHERE_TWO);
    expect((await linksOf(b.ids.A)).map((l) => l.href).sort()).toEqual(
      [`/admin/ecrans/${s1.id}`, `/admin/ecrans/${s3.id}`].sort(),
    );
    expect((await linksOf(b.ids.A)).map((l) => l.label)).toEqual([
      "Ouvrir la page de l'écran à nettoyer n° 1",
      "Ouvrir la page de l'écran à nettoyer n° 2",
    ]);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s1);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    expect(await linksOf(b.ids.A)).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("écran parti non nettoyé + écran encore à A en échec dans la nouvelle désactivation : pas de bouton ; écran parti nettoyé → bouton, la relance ne vise que l'écran de A", async () => {
    await stopFailedOn(NOW, s3);
    await releaseFails(s3);
    await setA(true, later(30_000));
    await stopFailedOn(later(90_000), s1);
    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 2\/2\)/);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).not.toContain("n'est plus à ce client");
    const r = await retry();
    expect(r).toMatchObject({ status: "requested", screens: 1 });
    const pending = (await allJobs()).filter((j) => j.status === "pending");
    expect(pending.map((j) => [j.clientId, j.payload.screenId])).toEqual([[b.ids.A, s1.id]]);
    await runAll();
    expect(alwaysOf(s1)).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33c QA — pannes Xibo et tâches remplacées", () => {
  it("Xibo en panne pendant la libération puis pendant « Réessayer » : « Arrêt incomplet » à chaque fois ; réussite → « Tout est arrêté »", async () => {
    await cycle();
    await releaseFails(s3);
    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    await releaseFails(s3);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
  });

  it("libération demandée avant que le worker retire la liste (tâche d'arrêt « remplacée »), libération ratée, réactivation, désactivation : « Arrêt incomplet »", async () => {
    putAContentOn(s3);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const replaced = (await jobsOf(b.ids.A)).filter(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.error === JOB_REPLACED_BY_ASSIGNMENT,
    );
    expect(replaced).toHaveLength(1);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    // Ni l'arrêt ni la libération n'ont touché l'écran 3 : la liste de A y passe toujours.
    expect(aListOn(s3)).toBe(true);
    expect(alwaysOf(await screenRow(s3.id))).toHaveLength(1);

    await setA(true, later(30_000));
    await setA(false, later(90_000));
    const st = await stateOf(b.ids.A);
    expect(st.kind).not.toBe("stopped");
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toHaveLength(1);
  });

  it("nettoyage repris en cours d'exécution (tâche « running ») : « Arrêt en cours », relance « déjà en cours » sans écriture", async () => {
    await cycle();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const [release] = (await allJobs()).filter(
      (j) => j.type === "prepare_screen" && j.clientId === null && j.status === "pending",
    );
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, release!.id));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });
});

describe("T33c QA — client actif (remis en route)", () => {
  it("après le cycle, A réactivé : fiche « remis en route » sans mention ni lien de l'écran parti, comme avant T33c", async () => {
    await cycle();
    await setA(true, later(150_000));
    const st = await stateOf(b.ids.A, true);
    expect(st).toMatchObject({ kind: "resumed", canRetryStop: false });
    expect(st.text).toBe("Liste habituelle et campagnes en diffusion remises sur les écrans du client.");
    expect(await linksOf(b.ids.A, true)).toEqual([]);
    expect(await retry()).toEqual({ status: "clientActive" });
  });
});

describe("T33c QA — limites connues de T33c (corrigées en T33d)", () => {
  // Ancienne limite (i) de la décision T33c, corrigée en T33d : aucune tâche de
  // suivi de A sur l'écran (A n'a jamais été désactivé quand la libération a
  // raté). Depuis T33d, la dernière tâche de A sur l'écran (sa préparation
  // d'attribution) est reprise tant que la libération n'a pas réussi : la
  // fiche ne dit plus « Tout est arrêté » (cas détaillés dans
  // `relancer-arret.t33d.test.ts`).
  it("[corrigé T33d] libération ratée pendant que A est actif, puis désactivation : pas de « Tout est arrêté »", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    expect(alwaysOf(await screenRow(s3.id))).toHaveLength(1);
    await setA(false, later(30_000));
    expect((await stateOf(b.ids.A)).kind).not.toBe("stopped");
  });

  // Variante corrigée en T33c (tour 2) : après le cycle, l'écran est rendu à A
  // (A actif), sa préparation réussit, puis sa libération rate de nouveau. La
  // préparation réussie POUR A ne compte plus comme « nettoyage réussi » de
  // l'ancienne tâche d'arrêt ratée (`backOnScreen`) : elle est reprise.
  it("[corrigé T33c] écran rendu à A puis libéré de nouveau sans succès, puis désactivation : pas de « Tout est arrêté »", async () => {
    await cycle();
    await setA(true, later(150_000));
    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage());
    await runAll();
    putAContentOn(await screenRow(s3.id));
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(210_000));
    expect((await stateOf(b.ids.A)).kind).not.toBe("stopped");
  });
});
