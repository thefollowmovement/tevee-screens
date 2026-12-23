// T33d — libération (ou préparation pour un autre client) ratée d'un écran
// quitté par le client, sans tâche de suivi en échec de ce client sur cet
// écran : prise en compte dans l'arrêt (fiche du client, « Relancer l'arrêt »).
// Contre le Xibo simulé (base PGlite, worker réel). Voir docs/decisions.md,
// « 2026-12-08 — T33d ».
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
const LINK_ONE = (s: ScreenRow) => [{ href: `/admin/ecrans/${s.id}`, label: "Ouvrir la page de l'écran à nettoyer" }];

/** Aucune écriture et aucun audit : la relance refuse « écran ailleurs ». */
async function expectScreenElsewhereRefusal() {
  const before = await allJobs();
  const auditBefore = (await b.handle.db.select().from(auditLog)).length;
  expect(await retry()).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect((await b.handle.db.select().from(auditLog)).length).toBe(auditBefore);
  expect(await stopRetryAudit()).toEqual([]);
}

/** Fiche de A : « Arrêt incomplet », lien vers l'écran 3, pas de bouton, relance refusée. */
async function expectIncompleteBecauseOfS3() {
  const st = await stateOf(b.ids.A);
  expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false, active: false });
  expect(st.text).toContain(ELSEWHERE_ONE);
  expect(await linksOf(b.ids.A)).toEqual(LINK_ONE(s3));
  await expectScreenElsewhereRefusal();
}

describe("T33d — libération ratée sans tâche de suivi en échec", () => {
  it("(i) A actif, libération ratée, première désactivation : « Arrêt incomplet » + lien, pas de relance ; « Réessayer » raté puis réussi → « Tout est arrêté »", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    expect(alwaysOf(await screenRow(s3.id))).toHaveLength(1);
    // Aucune tâche de suivi de A n'a jamais visé l'écran 3.
    expect((await jobsOf(b.ids.A)).some((j) => j.payload.screenId === s3.id && j.payload.clientStateAt)).toBe(false);

    await setA(false, later(30_000));
    // L'écran 1 (encore à A) est bien arrêté.
    expect(alwaysOf(s1)).toEqual([]);
    await expectIncompleteBecauseOfS3();
    const st = await stateOf(b.ids.A);
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    // Anglais : même état, texte traduit, aucun jargon ni code HTTP.
    const en = await stateOf(b.ids.A, false, "en");
    expect(en).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(en.text).not.toMatch(/Arrêt|écran|\b500\b|Xibo API|schedule/);

    // « Réessayer » sur la page de l'écran, Xibo encore en panne : toujours incomplet.
    await releaseFails(s3);
    await expectIncompleteBecauseOfS3();

    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("(ii) remise en route réussie, libération ratée, désactivation : « Arrêt incomplet » ; libération réussie → « Tout est arrêté »", async () => {
    await setA(false, NOW);
    await setA(true, later(30_000));
    s3 = await screenRow(s3.id);
    expect(alwaysOf(s3)).toHaveLength(1);
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(90_000));
    await expectIncompleteBecauseOfS3();

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("libération du départ encore en attente puis en cours : « Arrêt en cours », relance « déjà en cours » sans écriture", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    await setA(false, later(30_000));
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    const [release] = (await allJobs()).filter(
      (j) => j.type === "prepare_screen" && j.clientId === null && j.status === "pending",
    );
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, release!.id));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("client actif après la libération ratée (désactivé puis réactivé) : fiche « remis en route » inchangée, pas de lien", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    await setA(false, later(30_000));
    await setA(true, later(90_000));
    const st = await stateOf(b.ids.A, true);
    expect(st).toMatchObject({ kind: "resumed", canRetryStop: false });
    expect(await linksOf(b.ids.A, true)).toEqual([]);
  });
});

describe("T33d — écrans nettoyés : jamais de faux « Arrêt incomplet »", () => {
  it("libération ratée puis réussie AVANT la désactivation : « Tout est arrêté »", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    await setA(false, later(30_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("écran parti et nettoyé longtemps avant (plusieurs cycles depuis, puis passé à B avec succès) : n'apparaît jamais", async () => {
    await releaseSucceeds(s3);
    for (let i = 0; i < 3; i++) {
      await setA(false, later(60_000 * (2 * i + 1)));
      expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
      expect(await linksOf(b.ids.A)).toEqual([]);
      await setA(true, later(60_000 * (2 * i + 2)));
      expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumed" });
    }
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    await setA(false, later(3_600_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("arrêt réussi sur l'écran AVANT son départ, puis libération ratée : la liste n'est plus programmée → pas repris (« Tout est arrêté »)", async () => {
    await setA(false, NOW);
    expect(alwaysOf(s3)).toEqual([]);
    await releaseFails(s3);
    await setA(true, later(30_000));
    await setA(false, later(90_000));
    expect(alwaysOf(await screenRow(s3.id))).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("remise en route « remplacée » par la libération (jamais exécutée) après un arrêt réussi, libération ratée : pas repris", async () => {
    await setA(false, NOW);
    expect(alwaysOf(s3)).toEqual([]);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const replaced = (await jobsOf(b.ids.A)).filter(
      (j) => j.payload.screenId === s3.id && j.error === JOB_REPLACED_BY_ASSIGNMENT,
    );
    expect(replaced).toHaveLength(1);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    // Rien n'a remis la liste de A sur l'écran 3.
    expect(alwaysOf(await screenRow(s3.id))).toEqual([]);
    await setA(false, later(90_000));
    const st = await stateOf(b.ids.A);
    expect(st.text).not.toContain("n'est plus à ce client");
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("arrêt « remplacé » par la libération (jamais exécuté), libération ratée : repris (la liste de A passe encore)", async () => {
    putAContentOn(s3);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await unassignScreen(b.ctx.admin, s3.id, storage());
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect(alwaysOf(await screenRow(s3.id))).toHaveLength(1);
    // Écran 1 : arrêt raté aussi (Xibo en panne) ; la relance est refusée tant que l'écran 3 n'est pas nettoyé.
    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    await expectScreenElsewhereRefusal();
    await releaseSucceeds(s3);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
  });
});

describe("T33d — écran parti chez B, préparation pour B ratée (isolation)", () => {
  it("fiche de A « Arrêt incomplet » sans rien de B (fr / en) ; fiche et tâches de B intactes ; « Réessayer » réussi → « Tout est arrêté »", async () => {
    putAContentOn(s3);
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    b.mock.clearFaults();
    expect(aListOn(s3)).toBe(true);
    const failedB = (await jobsOf(b.ids.B)).find(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.status === "failed",
    )!;
    expect(failedB).toBeDefined();

    const stateBBefore = await stateOf(b.ids.B, true);
    await setA(false, later(30_000));
    const jobsB = await jobsOf(b.ids.B);
    await expectIncompleteBecauseOfS3();
    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await stateOf(b.ids.A, false, locale));
      expect(shown).not.toContain("Caisse secrète B");
      expect(shown).not.toContain("Comptoir B");
      expect(shown).not.toContain(b.ids.B);
      expect(shown).not.toContain(failedB.id);
      expect(shown).not.toContain(s3.id);
      if (failedB.error) expect(shown).not.toContain(failedB.error);
      const links = JSON.stringify(await linksOf(b.ids.A, false, locale));
      expect(links).not.toContain("Caisse secrète B");
      expect(links).not.toContain(b.ids.B);
    }
    // Le suivi lu pour A ne contient que des tâches de A.
    const latestA = await data.clients.screensState(b.ctx.admin, b.ids.A, NOW);
    expect(latestA.latest!.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
    // B n'est pas touché : ni ses tâches, ni sa fiche, ni son écran 2.
    expect(await jobsOf(b.ids.B)).toEqual(jobsB);
    expect(await stateOf(b.ids.B, true)).toEqual(stateBBefore);
    expect(await linksOf(b.ids.B, true)).toEqual([]);
    expect(alwaysOf(s2)).toHaveLength(1);

    // « Réessayer » sur la page de l'écran (même client B).
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("B désactivé à son tour : sa fiche ne reprend pas l'écran 1 de A ni le départ de A (pas d'écran « parti » pour B)", async () => {
    putAContentOn(s3);
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    b.mock.clearFaults();
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: later(30_000) });
    await runAll();
    const stB = await stateOf(b.ids.B);
    expect(stB.text ?? "").not.toContain("n'est plus à ce client");
    expect(await linksOf(b.ids.B)).toEqual([]);
    const latestB = await data.clients.screensState(b.ctx.admin, b.ids.B, NOW);
    expect(latestB.latest!.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
  });
});

describe("T33d — « Relancer l'arrêt » refusé tant que l'écran parti n'est pas nettoyé", () => {
  it("écran 1 en échec + écran 3 libéré sans succès : pas de bouton, refus sans écriture ; écran 3 nettoyé → bouton, la relance ne vise que l'écran 1", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    putAContentOn(s1);
    failAlwaysDelete(s1);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(30_000) });
    await runAll();
    b.mock.clearFaults();

    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 2\/2\)/);
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual(LINK_ONE(s3));
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).not.toContain("n'est plus à ce client");
    expect(await retry()).toMatchObject({ status: "requested", screens: 1 });
    const pending = (await allJobs()).filter((j) => j.status === "pending");
    expect(pending.map((j) => [j.clientId, j.payload.screenId])).toEqual([[b.ids.A, s1.id]]);
    await runAll();
    expect(alwaysOf(s1)).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});
