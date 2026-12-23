// T33 QA (tour 3) — « un écran parti ailleurs ne compte comme arrêté qu'une
// fois nettoyé dans Xibo » : cas limites contre le Xibo simulé.
//   - plusieurs tâches plus récentes sur l'écran (échec puis réussite,
//     réussite puis échec, en attente après un échec) ;
//   - chaîne de tâches « remplacées par une nouvelle attribution » ignorées ;
//   - préparation de B réussie, puis tentative de rendre l'écran à A ;
//   - deux écrans partis, l'un nettoyé, l'autre non ; écran parti non nettoyé
//     + écran encore à A en échec (le bouton revient après nettoyage) ;
//   - `screenElsewhere` : aucune écriture, aucun audit ; refus aux clients ;
//   - isolation A / B (rien de B sur la fiche de A, suivi de B inchangé) ;
//   - réactivation de A pendant qu'un écran parti n'est pas nettoyé ;
//   - dates égales à la milliseconde (corrigé en T33b : comparaison en base).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { CLIENT_STATE_KEY, createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { loadClientScreensState } from "@/server/admin/client-state";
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
  expect(alwaysOf(s1)).toHaveLength(1);
  expect(alwaysOf(s3)).toHaveLength(1);
});

const stateOf = (clientId: string, active = false, locale: "fr" | "en" = "fr") =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const jobsOf = async (clientId: string) =>
  b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId)).orderBy(jobs.createdAt, jobs.id);
const stopRetryAudit = async () =>
  (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
const retry = (clientId = b.ids.A) => retryClientStop(b.ctx.admin, clientId, { data, now: later(60_000) });
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const failAlwaysDelete = (s: ScreenRow) =>
  b.mock.control({
    type: "http",
    path: `/api/schedule/${alwaysOf(s)[0]!.eventId}`,
    method: "DELETE",
    status: 500,
    times: 10_000,
  });

/** Désactivation de A dont le retrait rate sur les écrans donnés (Xibo refuse la suppression de leur « toujours »). */
async function stopFailedOn(...failing: ScreenRow[]) {
  for (const s of failing) {
    putAContentOn(s);
    failAlwaysDelete(s);
  }
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
  await runAll();
  b.mock.clearFaults();
  expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
}

/** Libération de l'écran, Xibo en panne pendant son nettoyage : la liste de A y reste. */
async function releaseFails(s: ScreenRow) {
  xiboDown();
  await unassignScreen(b.ctx.admin, s.id, storage());
  await runAll();
  b.mock.clearFaults();
}
/** Libération (ou nouvelle libération) qui réussit. */
async function releaseSucceeds(s: ScreenRow) {
  await unassignScreen(b.ctx.admin, s.id, storage());
  await runAll();
}

/** Tâche de retrait du suivi de A sur l'écran donné. */
async function stopJobOn(s: ScreenRow) {
  const all = await jobsOf(b.ids.A);
  return all.filter((j) => j.type === "prepare_screen" && j.payload.screenId === s.id && j.payload[CLIENT_STATE_KEY] === "inactive").at(-1)!;
}
const releaseJobsOn = async (s: ScreenRow) =>
  (await allJobs()).filter((j) => j.type === "prepare_screen" && j.clientId === null && j.payload.screenId === s.id);

const ELSEWHERE_FR =
  "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».";

/** Aucune écriture et aucun audit : la relance refuse « écran ailleurs ». */
async function expectScreenElsewhereRefusal() {
  const before = await allJobs();
  const auditBefore = (await b.handle.db.select().from(auditLog)).length;
  expect(await retry()).toEqual({ status: "screenElsewhere" });
  expect(await allJobs()).toEqual(before);
  expect((await b.handle.db.select().from(auditLog)).length).toBe(auditBefore);
  expect(await stopRetryAudit()).toEqual([]);
}

describe("T33 QA tour 3 — plusieurs tâches plus récentes sur l'écran parti", () => {
  it("libération en échec puis refaite en échec puis refaite avec succès : « Arrêt incomplet » (sans bouton) jusqu'à la réussite, puis « Tout est arrêté »", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await releaseFails(s3);
    expect((await releaseJobsOn(s3)).map((j) => j.status)).toEqual(["failed", "failed"]);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_FR);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    // La libération vide la playlist de l'écran (son « toujours » reste, pour le prochain client).
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("libération en échec puis refaite, encore en attente : « Arrêt en cours » (pas « Tout est arrêté », pas de bouton), relance « déjà en cours »", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect((await releaseJobsOn(s3)).map((j) => j.status)).toEqual(["failed", "pending"]);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("libération réussie, puis refaite et ratée : la liste de A a bien été retirée, « Tout est arrêté » reste vrai", async () => {
    await stopFailedOn(s3);
    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
    await releaseFails(s3);
    expect((await releaseJobsOn(s3)).map((j) => j.status)).toEqual(["succeeded", "failed"]);
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("chaîne de remplacements (libération → B → libération), dernière libération ratée : les tâches « remplacées » ne comptent pas, « Arrêt incomplet » sans bouton", async () => {
    await stopFailedOn(s3);
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const chain = (await allJobs()).filter(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.error === JOB_REPLACED_BY_ASSIGNMENT,
    );
    expect(chain).toHaveLength(2);
    xiboDown();
    await runAll();
    b.mock.clearFaults();
    expect(aListOn(s3)).toBe(true);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_FR);
    await expectScreenElsewhereRefusal();
  });

  it("préparation pour B ratée puis relancée avec succès : « Tout est arrêté » pour A ; l'écran ne peut pas être rendu à A désactivé", async () => {
    await stopFailedOn(s3);
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    b.mock.clearFaults();
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
    // « Relancer la préparation » depuis la page de l'écran.
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });

    // Rendre l'écran à A tant qu'il est désactivé : refusé, rien ne change.
    const count = (await allJobs()).length;
    await expect(assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage())).rejects.toThrow();
    expect((await screenRow(s3.id)).clientId).toBe(b.ids.B);
    expect((await allJobs()).length).toBe(count);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped" });
  });
});

describe("T33 QA tour 3 — plusieurs écrans", () => {
  it("deux écrans partis : l'un nettoyé, l'autre non → « Arrêt incomplet (1/2) » avec 1 écran à nettoyer, sans bouton ; puis l'autre nettoyé → « Tout est arrêté »", async () => {
    await stopFailedOn(s1, s3);
    await releaseSucceeds(s1);
    await releaseFails(s3);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    expect(st.text).toContain(ELSEWHERE_FR);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("écran parti non nettoyé + écran encore à A en échec\u00a0: pas de bouton ; une fois l'écran parti nettoyé, le bouton revient et la relance ne touche que l'écran de A", async () => {
    await stopFailedOn(s1, s3);
    await releaseFails(s3);
    let st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 2\/2\)/);
    expect(st.text).toContain(ELSEWHERE_FR);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    expect(st.text).not.toContain("n'est plus à ce client");

    const r = await retry();
    expect(r).toMatchObject({ status: "requested", screens: 1 });
    const newStopJobs = (await jobsOf(b.ids.A)).filter((j) => j.status === "pending");
    expect(newStopJobs.map((j) => j.payload.screenId)).toEqual([s1.id]);
    expect(await stopRetryAudit()).toHaveLength(1);
    await runAll();
    // Arrêt : le « toujours » de l'écran de A est retiré (sa liste est gardée pour la réactivation).
    expect(alwaysOf(s1)).toEqual([]);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});

describe("T33 QA tour 3 — isolation A / B", () => {
  it("préparation pour B ratée avec une erreur détaillée : rien de B sur la fiche de A (fr et en) ; suivi et tâches de B inchangés par la fiche ou la relance de A", async () => {
    await stopFailedOn(s3);
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    b.mock.clearFaults();
    const jobsB = await jobsOf(b.ids.B);
    const failedB = jobsB.find((j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.status === "failed")!;
    expect(failedB).toBeDefined();
    const stateB = await stateOf(b.ids.B, true);

    for (const locale of ["fr", "en"] as const) {
      const shown = JSON.stringify(await stateOf(b.ids.A, false, locale));
      expect(shown).not.toContain("Caisse secrète B");
      expect(shown).not.toContain("Comptoir B");
      expect(shown).not.toContain(b.ids.B);
      expect(shown).not.toContain(failedB.id);
      expect(shown).not.toContain(s3.id);
      if (failedB.error) expect(shown).not.toContain(failedB.error);
    }
    await expectScreenElsewhereRefusal();
    expect(await jobsOf(b.ids.B)).toEqual(jobsB);
    expect(await stateOf(b.ids.B, true)).toEqual(stateB);
    // Le Xibo de B n'est pas touché : son écran 2 garde son « toujours ».
    expect(alwaysOf(s2)).toHaveLength(1);
  });

  it("un utilisateur de A ou de B ne peut pas relancer l'arrêt de A (ni de B) : refus, rien écrit", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    const before = await allJobs();
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      await expect(retryClientStop(ctx, b.ids.A, { data, now: later(60_000) })).rejects.toThrow();
      await expect(retryClientStop(ctx, b.ids.B, { data, now: later(60_000) })).rejects.toThrow();
    }
    expect(await allJobs()).toEqual(before);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("B désactivé lui aussi, son arrêt raté sur son écran : le décompte de A n'est pas influencé par le suivi de B, et inversement", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    // B : arrêt raté sur l'écran 2.
    failAlwaysDelete(s2);
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: later(1_000) });
    await runAll();
    b.mock.clearFaults();
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect((await stateOf(b.ids.B)).text).not.toContain("n'est plus à ce client");
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });

    // Relance de B possible ; elle ne touche pas l'écran parti de A.
    const r = await retryClientStop(b.ctx.admin, b.ids.B, { data, now: later(60_000) });
    expect(r).toMatchObject({ status: "requested", screens: 1 });
    const pending = (await allJobs()).filter((j) => j.status === "pending");
    expect(pending.map((j) => [j.clientId, j.payload.screenId])).toEqual([[b.ids.B, s2.id]]);
    await runAll();
    expect(await stateOf(b.ids.B)).toMatchObject({ kind: "stopped" });
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });
  });
});

describe("T33 QA tour 3 — réactivation pendant qu'un écran parti n'est pas nettoyé", () => {
  it("la réactivation de A est possible ; ensuite plus de bouton « Relancer l'arrêt », la relance répond « client actif » sans rien écrire", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    expect(alwaysOf(s1)).toHaveLength(1);
    const st = await stateOf(b.ids.A, true);
    expect(st.canRetryStop).toBe(false);
    expect(st.kind).toBe("resumed");
    const before = await allJobs();
    expect(await retry()).toEqual({ status: "clientActive" });
    expect(await allJobs()).toEqual(before);
    expect(await stopRetryAudit()).toEqual([]);
  });

  // Défaut T32 corrigé en T33c : la nouvelle désactivation ne suit que les
  // écrans de A à ce moment, mais l'écran libéré dont le nettoyage a échoué
  // est repris du suivi précédent tant qu'il n'a pas été nettoyé.
  it("[T32, non bloquant] réactivée puis désactivée de nouveau : pas de « Tout est arrêté » tant que l'écran libéré garde la liste de A", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(90_000) });
    await runAll();
    expect(aListOn(s3)).toBe(true);
    expect(alwaysOf(s3)).toHaveLength(1);
    expect((await stateOf(b.ids.A)).kind).not.toBe("stopped");
  });
});

describe("T33 QA tour 3 — dates égales à la milliseconde (non bloquant)", () => {
  // Avant T33b, les dates des tâches étaient comparées en JavaScript
  // (précision : la milliseconde) alors que la base les garde à la
  // microseconde : une libération créée dans la même milliseconde que la
  // tâche de retrait, mais APRÈS elle, n'était pas vue comme « plus récente ».
  // T33b : la comparaison se fait en base (à la microseconde).
  it("[non bloquant] libération ratée créée dans la même milliseconde que la tâche de retrait (mais après elle) : pas de « Tout est arrêté »", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    const stop = await stopJobOn(s3);
    const [release] = await releaseJobsOn(s3);
    // Même milliseconde, la libération 500 µs après la tâche de retrait.
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = date_trunc('milliseconds', created_at) + interval '100 microseconds' WHERE id = ${stop.id}`,
    );
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${stop.id}) + interval '500 microseconds' WHERE id = ${release!.id}`,
    );
    const order = await b.handle.db.execute(
      sql`SELECT (SELECT created_at FROM jobs WHERE id = ${release!.id}) > (SELECT created_at FROM jobs WHERE id = ${stop.id}) AS later`,
    );
    expect(JSON.stringify(order)).toContain("true");
    expect(aListOn(s3)).toBe(true);
    expect((await stateOf(b.ids.A)).kind).not.toBe("stopped");
  });

  it("contrôle : la même libération ratée 1 ms après la tâche de retrait est bien vue (« Arrêt incomplet »)", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    const stop = await stopJobOn(s3);
    const [release] = await releaseJobsOn(s3);
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = date_trunc('milliseconds', created_at) WHERE id = ${stop.id}`,
    );
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${stop.id}) + interval '1 millisecond' WHERE id = ${release!.id}`,
    );
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_FR);
  });
});

describe("T33c — écran libéré non nettoyé, repris d'un suivi précédent", () => {
  /** Arrêt raté sur l'écran 3, libération ratée, réactivation, nouvelle désactivation. */
  async function cycle() {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(90_000) });
    await runAll();
  }

  it("« Arrêt incomplet » avec le lien vers l'écran, relance refusée sans écriture, puis « Tout est arrêté » une fois la libération réussie", async () => {
    await cycle();
    expect(aListOn(s3)).toBe(true);
    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.text).toContain(ELSEWHERE_FR);
    await expectScreenElsewhereRefusal();

    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("libération refaite et encore en attente : « Arrêt en cours », relance « déjà en cours »", async () => {
    await cycle();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopping", canRetryStop: false });
    expect(await retry()).toEqual({ status: "running" });
  });

  it("contrôle : libération réussie avant la réactivation → la nouvelle désactivation dit bien « Tout est arrêté »", async () => {
    await stopFailedOn(s3);
    await releaseSucceeds(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(90_000) });
    await runAll();
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("client actif (réactivé) : pas de reprise des anciennes tâches d'arrêt sur sa fiche", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    expect(await stateOf(b.ids.A, true)).toMatchObject({ kind: "resumed", canRetryStop: false });
  });

  it("isolation : la fiche de B (désactivé) ne montre rien de l'écran libéré de A, et sa relance ne le touche pas", async () => {
    await cycle();
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: later(120_000) });
    await runAll();
    const stB = await stateOf(b.ids.B);
    expect(stB).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(stB.text).not.toContain("n'est plus à ce client");
    const latestB = await data.clients.screensState(b.ctx.admin, b.ids.B, NOW);
    expect(latestB.latest!.jobs.every((j) => j.clientId === b.ids.B)).toBe(true);
    expect(latestB.latest!.jobs.some((j) => j.payload.screenId === s3.id)).toBe(false);
    // L'écran libéré de A reste signalé sur la fiche de A seulement.
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed" });
  });
});

describe("T33c (tour 2) — écran rendu au même client : seul le nettoyage d'après son retour compte", () => {
  it("écran rendu à A pendant qu'il est actif (préparation réussie), libération ratée, désactivation : « Arrêt incomplet » tant que la libération n'a pas réussi", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage());
    await runAll();
    putAContentOn(await screenRow(s3.id));
    await releaseFails(s3);
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: later(90_000) });
    await runAll();
    expect(aListOn(s3)).toBe(true);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: false });

    await releaseSucceeds(s3);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });
});
