// T33d QA — cas limites de la prise en compte d'une libération ratée d'un
// écran quitté dans l'arrêt d'un client (fiche admin, « Relancer l'arrêt »).
// Contre le Xibo simulé (base PGlite, worker réel). Voir docs/decisions.md,
// « 2026-12-08 — T33d ».
//   - plusieurs écrans partis (un nettoyé, un raté, puis « Réessayer » en cours) ;
//   - écran libéré, rendu au même client, re-libéré sans succès ;
//   - écran supprimé de notre base ;
//   - réactivation / désactivations successives pendant qu'un écran n'est pas nettoyé ;
//   - écran passé chez B (nettoyé par la préparation de B) puis libéré sans succès par B ;
//   - même milliseconde (comparaison en base) ;
//   - client sans plus aucun écran ;
//   - accès : commerçant et admin dans l'espace d'un client refusés.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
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
const setA = (active: boolean, at: Date) => setClient(b.ids.A, active, at);

const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";
const ELSEWHERE_ANY = "plus à ce client";
const link = (s: ScreenRow) => ({ href: `/admin/ecrans/${s.id}`, label: "Ouvrir la page de l'écran à nettoyer" });

async function expectRefusedWithoutWrite() {
  const before = await allJobs();
  const auditBefore = (await b.handle.db.select().from(auditLog)).length;
  expect(await retry()).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect((await b.handle.db.select().from(auditLog)).length).toBe(auditBefore);
}

describe("T33d QA — plusieurs écrans partis", () => {
  it("un nettoyé, un raté : seul le raté est signalé ; « Réessayer » en attente → « Arrêt en cours » ; réussi → « Tout est arrêté »", async () => {
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    putAContentOn(s2);
    putAContentOn(s3);
    await releaseSucceeds(s3);
    await releaseFails(s2);
    expect(aListOn(s3)).toBe(false);
    expect(aListOn(s2)).toBe(true);

    await setA(false, later(30_000));
    expect(alwaysOf(s1)).toEqual([]);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/en échec : 1\/2/);
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([link(s2)]);
    await expectRefusedWithoutWrite();

    // « Réessayer » sur la page de l'écran 2, pas encore exécuté.
    await unassignScreen(b.ctx.admin, s2.id, storage());
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);

    await runAll();
    expect(aListOn(s2)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("les deux écrans partis ratés : « 2 écrans » signalés, liens dans l'ordre, puis un seul nettoyé → un seul lien", async () => {
    s2 = await prepare(b.ids.screen2, b.ids.A, "Comptoir");
    await releaseFails(s3);
    await releaseFails(s2);
    await setA(false, later(30_000));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/en échec : 2\/3/);
    expect(st.text).not.toContain(ELSEWHERE_ONE);
    expect(st.text).toContain(ELSEWHERE_ANY);
    const links = await linksOf(b.ids.A);
    // Ordre des tâches de A : l'écran 3 (préparé avant l'écran 2) d'abord ; libellés numérotés.
    expect(links).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer n° 1" },
      { href: `/admin/ecrans/${s2.id}`, label: "Ouvrir la page de l'écran à nettoyer n° 2" },
    ]);

    await releaseSucceeds(s3);
    expect(await linksOf(b.ids.A)).toEqual([link(s2)]);
    expect((await stateOf(b.ids.A)).text).toContain(ELSEWHERE_ONE);
  });
});

describe("T33d QA — historique de l'écran", () => {
  it("libéré avec succès, rendu à A, re-libéré sans succès, désactivation : « Arrêt incomplet »", async () => {
    await releaseSucceeds(s3);
    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage());
    await runAll();
    s3 = await screenRow(s3.id);
    expect(s3.clientId).toBe(b.ids.A);
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(30_000));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
  });

  it("écran supprimé de notre base après la libération ratée : n'est plus compté (pas de lien vers une page absente)", async () => {
    await releaseFails(s3);
    await setA(false, later(30_000));
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
    await b.handle.db.delete(screens).where(eq(screens.id, s3.id));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("réactivation puis désactivations successives pendant que l'écran n'est pas nettoyé : signalé à chaque désactivation", async () => {
    putAContentOn(s3);
    await releaseFails(s3);
    for (let i = 0; i < 3; i++) {
      await setA(false, later(60_000 * (2 * i + 1)));
      const st = await stateOf(b.ids.A);
      expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
      expect(st.text).toContain(ELSEWHERE_ONE);
      expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
      await setA(true, later(60_000 * (2 * i + 2)));
      // Client actif : limite connue (2), fiche « remis en route » sans lien.
      expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumed" });
    }
    await releaseSucceeds(s3);
    await setA(false, later(3_600_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("libération créée dans la même milliseconde que la dernière tâche de A (mais après, en base) : comptée", async () => {
    await releaseFails(s3);
    const lastA = (await allJobs()).filter((j) => j.clientId === b.ids.A && j.payload.screenId === s3.id).at(-1)!;
    const release = (await allJobs()).filter((j) => j.clientId === null && j.payload.screenId === s3.id).at(-1)!;
    // Même milliseconde, 400 µs d'écart.
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = '2026-12-10T09:59:00.123100Z' WHERE id = ${lastA.id}`,
    );
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = '2026-12-10T09:59:00.123500Z' WHERE id = ${release.id}`,
    );
    await setA(false, later(30_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
  });
});

describe("T33d QA — écran passé chez B (isolation)", () => {
  it("A → B (préparation réussie, liste de A retirée), puis B libère sans succès : fiche de A « Tout est arrêté », fiche de B désactivé « Arrêt incomplet » sans rien de A", async () => {
    putAContentOn(s3);
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    expect(aListOn(s3)).toBe(false);
    s3 = await screenRow(s3.id);
    await releaseFails(s3);

    await setA(false, later(30_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);

    await setClient(b.ids.B, false, later(60_000));
    const stB = await stateOf(b.ids.B);
    expect(stB).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(stB.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.B)).toEqual([link(s3)]);
    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.B, active: false }, NOW, { data, locale }));
      expect(shown).not.toContain(b.ids.A);
      expect(shown).not.toContain("Vitrine");
      expect(shown).not.toContain("Caisse\"");
      const shownA = JSON.stringify(await loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.A, active: false }, NOW, { data, locale }));
      expect(shownA).not.toContain(b.ids.B);
      expect(shownA).not.toContain("Caisse secrète B");
      expect(shownA).not.toContain("Comptoir B");
    }
    const latestB = await data.clients.screensState(b.ctx.admin, b.ids.B, NOW);
    expect(latestB.latest!.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
  });

  it("préparation pour B ratée puis B désactivé avec Xibo en panne : A « Arrêt incomplet », B sans écran « parti »", async () => {
    putAContentOn(s3);
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    await setClient(b.ids.B, false, later(30_000));
    b.mock.clearFaults();
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(60_000));
    const stA = await stateOf(b.ids.A);
    expect(stA).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(stA.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
    const stB = await stateOf(b.ids.B);
    expect(stB.kind).toBe("stopFailed");
    expect(stB.text ?? "").not.toContain(ELSEWHERE_ANY);
    expect(await linksOf(b.ids.B)).toEqual([]);
  });
});

describe("T33d QA — client sans plus aucun écran", () => {
  it("tous les écrans de A libérés (un sans succès), puis désactivation : jamais « Tout est arrêté »", async () => {
    putAContentOn(s3);
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setA(false, later(30_000));
    expect(aListOn(s3)).toBe(true);
    const st = await stateOf(b.ids.A);
    expect(st.kind).not.toBe("stopped");
  });

  // Défaut non bloquant (ticket de suite) : A n'a plus aucun écran ni campagne
  // ni diffusion express au moment de la désactivation → aucune tâche de suivi,
  // `latestClientStateJobs` rend null avant d'appeler `carriedOverScreenJobs` :
  // la fiche n'affiche rien (kind null, aucun lien) alors que la liste de A
  // passe encore sur l'écran 3. Pas de faux « Tout est arrêté », mais pas de
  // signal non plus (seule l'alerte de la libération ratée reste).
  it.fails("[défaut non bloquant] client sans plus aucun écran : « Arrêt incomplet » + lien vers l'écran à nettoyer", async () => {
    putAContentOn(s3);
    await releaseSucceeds(s1);
    await releaseFails(s3);
    await setA(false, later(30_000));
    expect(aListOn(s3)).toBe(true);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
  });
});

describe("T33d QA — arrêt raté puis départ raté", () => {
  it("arrêt raté sur l'écran 3, libération ratée, réactivation, désactivation : toujours signalé ; relance après nettoyage ne vise que les écrans de A", async () => {
    putAContentOn(s3);
    xiboDown();
    await setA(false, NOW);
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await runAll();
    b.mock.clearFaults();
    expect(aListOn(s3)).toBe(true);
    await setA(true, later(30_000));
    await setA(false, later(90_000));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([link(s3)]);
    await expectRefusedWithoutWrite();

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await retry()).toEqual({ status: "notNeeded" });
    // B et son écran 2 jamais touchés.
    expect(alwaysOf(s2)).toHaveLength(1);
  });
});

describe("T33d QA — accès", () => {
  it("commerçant de A et admin dans l'espace de A : fiche et relance refusées, rien n'est écrit", async () => {
    await releaseFails(s3);
    await setA(false, later(30_000));
    const acting: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A } as AccessContext;
    const before = await allJobs();
    for (const ctx of [b.ctx.a, b.ctx.b, acting]) {
      await expect(
        loadClientScreensState(ctx, { id: b.ids.A, active: false }, NOW, { data }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(
        loadClientScreensStateWithLinks(ctx, { id: b.ids.A, active: false }, NOW, { data }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(retryClientStop(ctx, b.ids.A, { data, now: later(600_000) })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
    }
    expect(await allJobs()).toEqual(before);
  });
});
