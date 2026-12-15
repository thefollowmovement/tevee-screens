// T33c QA (tour 2) — règle `backOnScreen` (écran rendu au même client) et
// cas limites autour, contre le Xibo simulé (base PGlite, worker réel) :
//   - allers-retours A → B → A puis libération ratée / réussie ;
//   - préparation pour A ratée puis réussie ; ratée seule ;
//   - « Relancer l'arrêt » entre deux (tâches de suivi ≠ retour) ;
//   - tâches créées dans la même milliseconde (ordre en base, à la µs) ;
//   - isolation A / B (fiches, tâches, textes) ;
//   - « Réessayer » réussi → « Tout est arrêté » (pas de faux échec permanent) ;
//   - client actif : fiche « remis en route » inchangée ;
//   - ancienne limite (ii) de la décision T33c, corrigée en T33d.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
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

/**
 * Mercredi 10 décembre 2031, 11:00 à Paris. Contrainte : APRÈS la date réelle,
 * car `created_at` des tâches vient de la vraie horloge (`now()` de la base) et
 * `squeeze` en replace certaines juste après `NOW` : elles doivent rester plus
 * récentes que les autres. À repousser avant fin 2031.
 */
const NOW = new Date("2031-12-10T10:00:00Z");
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

let s2: ScreenRow;
let s3: ScreenRow;

/** A : écrans 1 et 3 (« Vitrine », « Caisse ») ; B : écran 2 (« Comptoir B »). */
beforeEach(async () => {
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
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


async function setB(active: boolean, at: Date) {
  await setClientActive(b.ctx.admin, b.ids.B, active, { data, now: at });
  await runAll();
}
async function assignTo(s: ScreenRow, clientId: string, name: string) {
  await assignScreen(b.ctx.admin, s.id, clientId, name, storage());
  await runAll();
  return screenRow(s.id);
}
async function assignFails(s: ScreenRow, clientId: string, name: string) {
  xiboDown();
  await assignScreen(b.ctx.admin, s.id, clientId, name, storage());
  await runAll();
  b.mock.clearFaults();
  return screenRow(s.id);
}
const prepJobsOn = async (screenId: string) =>
  (await allJobs()).filter((j) => j.type === "prepare_screen" && j.payload.screenId === screenId);

/** Après `cycle()` : A réactivé, l'écran 3 (libéré non nettoyé) lui est rendu avec succès. */
async function cycleThenBackToA() {
  await cycle();
  await setA(true, later(150_000));
  s3 = await assignTo(s3, b.ids.A, "Caisse");
  putAContentOn(s3);
  expect(aListOn(s3)).toBe(true);
}

describe("T33c QA tour 2 — allers-retours de l'écran A → B → A", () => {
  it("A → B → A (préparations réussies), libération ratée, désactivation : « Arrêt incomplet » + lien, relance refusée ; « Réessayer » réussi → « Tout est arrêté »", async () => {
    await cycle();
    await setA(true, later(150_000));
    s3 = await assignTo(s3, b.ids.B, "Caisse B");
    expect(aListOn(s3)).toBe(false);
    s3 = await assignTo(s3, b.ids.A, "Caisse");
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(210_000));

    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A)).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
    // Pas de faux « Arrêt incomplet » qui revient au cycle suivant.
    await setA(true, later(270_000));
    await setA(false, later(330_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("A → B → A → B (dernière préparation pour B réussie), désactivation de A : « Tout est arrêté » (la préparation pour B a nettoyé l'écran)", async () => {
    await cycleThenBackToA();
    await releaseFails(s3);
    s3 = await assignTo(s3, b.ids.B, "Caisse B");
    expect(aListOn(s3)).toBe(false);
    await setA(false, later(210_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("A → B → A → B (préparation pour B ratée), désactivation de A : « Arrêt incomplet » sans rien de B ; « Réessayer » pour B réussi → « Tout est arrêté »", async () => {
    await cycleThenBackToA();
    s3 = await assignFails(s3, b.ids.B, "Caisse secrète B");
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(210_000));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await stateOf(b.ids.A, false, locale));
      expect(shown).not.toContain("Caisse secrète B");
      expect(shown).not.toContain(b.ids.B);
    }
    s3 = await assignTo(s3, b.ids.B, "Caisse secrète B");
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33c QA tour 2 — préparation pour A ratée", () => {
  it("rendu à A : préparation ratée puis « Réessayer » réussi, libération ratée, désactivation : « Arrêt incomplet »", async () => {
    await cycle();
    await setA(true, later(150_000));
    s3 = await assignFails(s3, b.ids.A, "Caisse");
    s3 = await assignTo(s3, b.ids.A, "Caisse");
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    await setA(false, later(210_000));
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
  });

  it("rendu à A : préparation ratée seule, puis libération réussie, désactivation : « Tout est arrêté » (le nettoyage après le retour compte)", async () => {
    await cycle();
    await setA(true, later(150_000));
    s3 = await assignFails(s3, b.ids.A, "Caisse");
    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    await setA(false, later(210_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.A)).toEqual([]);
  });

  it("rendu à A : préparation ratée, libération ratée, désactivation : « Arrêt incomplet » (prudent : la préparation a pu remettre la liste)", async () => {
    await cycle();
    await setA(true, later(150_000));
    s3 = await assignFails(s3, b.ids.A, "Caisse");
    await releaseFails(s3);
    await setA(false, later(210_000));
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });
  });
});

describe("T33c QA tour 2 — « Relancer l'arrêt » entre deux", () => {
  it("rendu à A, désactivation ratée sur l'écran, relance ratée aussi, libération ratée : « Arrêt incomplet » (les tâches de suivi ne sont pas un retour) ; puis réactivation / désactivation : toujours incomplet ; libération réussie → « Tout est arrêté »", async () => {
    await cycleThenBackToA();
    await stopFailedOn(later(210_000), s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    failAlwaysDelete(s3);
    expect(await retry()).toMatchObject({ status: "requested" });
    await runAll();
    b.mock.clearFaults();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });

    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    // Refus sans écriture (une relance a déjà eu lieu : un audit existe déjà).
    const jobsBefore = await allJobs();
    const auditBefore = (await b.handle.db.select().from(auditLog)).length;
    expect(await retry()).toEqual({ status: "screenElsewhere" });
    expect(await allJobs()).toEqual(jobsBefore);
    expect((await b.handle.db.select().from(auditLog)).length).toBe(auditBefore);

    await setA(true, later(700_000));
    await setA(false, later(760_000));
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("relance réussie sur l'écran encore à A, puis libération ratée : « Tout est arrêté » (le « toujours » est déjà retiré, rien ne passe)", async () => {
    await stopFailedOn(NOW, s3);
    expect(await retry()).toMatchObject({ status: "requested" });
    await runAll();
    expect(alwaysOf(await screenRow(s3.id))).toEqual([]);
    await releaseFails(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33c QA tour 2 — tâches créées dans la même milliseconde", () => {
  /**
   * Replace les tâches sur l'écran 3 à quelques microsecondes d'écart (même
   * milliseconde) : seul l'ordre en base peut les départager.
   */
  async function squeeze(ids: string[]) {
    // NOW + 30 min + 100 µs (« .000Z » → « .000100Z »), donc après toutes les autres tâches.
    const base = later(30 * 60_000).toISOString().replace("Z", "100Z");
    for (const [i, id] of ids.entries()) {
      await b.handle.db.execute(
        sql`update jobs set created_at = ${base}::timestamptz + make_interval(secs => ${i} * 0.000001) where id = ${id}`,
      );
    }
  }

  for (const lastRelease of ["failed", "succeeded"] as const) {
    it(`suivi raté, libération ratée, retour chez A, libération ${lastRelease === "failed" ? "ratée → « Arrêt incomplet »" : "réussie → « Tout est arrêté »"} (écarts de 1 µs)`, async () => {
      await cycleThenBackToA();
      if (lastRelease === "failed") await releaseFails(s3);
      else await releaseSucceeds(s3);
      await setA(false, later(210_000));

      const onS3 = await prepJobsOn(s3.id);
      const source = onS3.find((j) => j.clientId === b.ids.A && j.payload.clientStateAt && j.status === "failed")!;
      const releases = onS3.filter((j) => j.clientId === null);
      const back = onS3.find((j) => j.clientId === b.ids.A && !j.payload.clientStateAt && j.createdAt > source.createdAt)!;
      expect(source).toBeDefined();
      expect(releases).toHaveLength(2);
      expect(back).toBeDefined();
      await squeeze([source.id, releases[0]!.id, back.id, releases[1]!.id]);

      const st = await stateOf(b.ids.A);
      if (lastRelease === "failed") {
        expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
        expect(st.text).toContain(ELSEWHERE_ONE);
      } else {
        expect(st).toMatchObject({ kind: "stopped", canRetryStop: false });
      }
    });
  }
});

describe("T33c QA tour 2 — isolation", () => {
  it("les tâches de A ne changent pas la fiche de B et inversement ; aucune lecture ne modifie de tâche", async () => {
    // B : écran 2 ; arrêt de B raté sur son écran puis relancé avec succès.
    failAlwaysDelete(s2);
    await setB(false, later(5_000));
    b.mock.clearFaults();
    expect(await retryClientStop(b.ctx.admin, b.ids.B, { data, now: later(10_000) })).toMatchObject({
      status: "requested",
    });
    await runAll();
    const stateB = await stateOf(b.ids.B);
    expect(stateB).toMatchObject({ kind: "stopped" });
    const jobsB = await jobsOf(b.ids.B);

    await cycle();
    await setA(true, later(150_000));
    s3 = await assignTo(s3, b.ids.A, "Caisse");
    putAContentOn(s3);
    await releaseFails(s3);
    await setA(false, later(210_000));
    const before = await allJobs();
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    expect(await stateOf(b.ids.B)).toEqual(stateB);
    expect(await jobsOf(b.ids.B)).toEqual(jobsB);
    expect(await allJobs()).toEqual(before);
    const latestA = await data.clients.screensState(b.ctx.admin, b.ids.A, NOW);
    expect(latestA.latest!.jobs.every((j) => j.clientId === b.ids.A)).toBe(true);
    const latestB = await data.clients.screensState(b.ctx.admin, b.ids.B, NOW);
    expect(latestB.latest!.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
  });

  it("écran de B (arrêt raté) libéré sans succès puis attribué à A avec succès : B « Tout est arrêté » (la préparation pour A n'est pas un retour chez B), A actif « remis en route » sans rien de B", async () => {
    s2 = await screenRow(s2.id);
    failAlwaysDelete(s2);
    await setB(false, later(5_000));
    b.mock.clearFaults();
    expect((await stateOf(b.ids.B)).kind).toBe("stopFailed");
    await releaseFails(s2);
    expect((await stateOf(b.ids.B)).kind).toBe("stopFailed");
    s2 = await assignTo(s2, b.ids.A, "Comptoir A");
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await linksOf(b.ids.B)).toEqual([]);
    await setB(true, later(60_000));
    await setB(false, later(120_000));
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect((await stateOf(b.ids.A, true)).kind).toBe(null);
  });

  it("écran de B (arrêt raté) libéré sans succès puis attribué à A sans succès : B « Arrêt incomplet » avec le lien, sans nom ni identifiant de A", async () => {
    s2 = await screenRow(s2.id);
    failAlwaysDelete(s2);
    await setB(false, later(5_000));
    b.mock.clearFaults();
    await releaseFails(s2);
    s2 = await assignFails(s2, b.ids.A, "Comptoir secret A");
    const st = await stateOf(b.ids.B);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await stateOf(b.ids.B, false, locale));
      expect(shown).not.toContain("Comptoir secret A");
      expect(shown).not.toContain(b.ids.A);
    }
  });
});

describe("T33c QA tour 2 — client actif", () => {
  it("A → B → A, libération ratée, A toujours actif puis désactivé et réactivé : fiche « remis en route » inchangée", async () => {
    await cycleThenBackToA();
    await releaseFails(s3);
    await setA(false, later(210_000));
    await setA(true, later(270_000));
    const st = await stateOf(b.ids.A, true);
    expect(st).toMatchObject({ kind: "resumed", canRetryStop: false });
    expect(st.text).toBe("Liste habituelle et campagnes en diffusion remises sur les écrans du client.");
    expect(await linksOf(b.ids.A, true)).toEqual([]);
    expect(await retry()).toEqual({ status: "clientActive" });
  });
});

describe("T38 — `backOnScreen` compte seul quand le dernier suivi est une réactivation", () => {
  // Désactivation : T33d repart de la dernière tâche du client sur l'écran, donc
  // jamais d'un retour. Réactivation : seul le suivi compte (`carriedOverScreenJobs`
  // n'est pas appelé), et la préparation du retour est APRÈS la tâche du suivi.
  it("remise en route ratée sur l'écran 3, écran libéré, rendu à A (préparé), puis libéré sans succès : « Remise en route incomplète » avec le lien ; libération réussie → « remis en route »", async () => {
    // A n'a plus que l'écran 3 : lui seul peut être en cause.
    await releaseSucceeds(await screenRow(b.ids.screen1));
    await setA(false, NOW);
    xiboDown();
    await setA(true, later(60_000));
    b.mock.clearFaults();
    const resume = (await prepJobsOn(s3.id)).at(-1)!;
    expect(resume).toMatchObject({ clientId: b.ids.A, status: "failed", payload: { clientState: "active" } });
    await releaseSucceeds(s3);
    s3 = await assignTo(s3, b.ids.A, "Caisse");
    putAContentOn(s3);
    const link = [{ href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" }];

    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    // La préparation réussie du retour ne passe pas pour un nettoyage réussi.
    const st = await stateOf(b.ids.A, true);
    expect(st).toMatchObject({ kind: "resumeFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_ONE);
    expect(await linksOf(b.ids.A, true)).toEqual(link);

    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumed" });
    expect(await linksOf(b.ids.A, true)).toEqual([]);
  });
});

describe("T33c QA tour 2 — limite (ii) de T33c, corrigée en T33d", () => {
  // Ancienne limite (ii) de la décision T33c, corrigée en T33d : la dernière
  // tâche de suivi de A sur l'écran a RÉUSSI (remise en route qui a remis le
  // « toujours »), puis la libération rate, puis désactivation. Depuis T33d,
  // cette remise en route (dernière tâche de A sur l'écran, qui n'est pas un
  // arrêt) est reprise tant que la libération n'a pas réussi.
  it("[corrigé T33d (ii)] remise en route réussie, libération ratée, désactivation : pas de « Tout est arrêté »", async () => {
    await setA(false, NOW);
    await setA(true, later(30_000));
    s3 = await screenRow(s3.id);
    expect(alwaysOf(s3)).toHaveLength(1);
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    expect(alwaysOf(await screenRow(s3.id))).toHaveLength(1);
    await setA(false, later(90_000));
    expect((await stateOf(b.ids.A)).kind).not.toBe("stopped");
  });
});
