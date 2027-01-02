// T33 (tour 3) : une tâche d'arrêt ratée sur un écran qui n'est plus au client
// ne compte comme faite que si une `prepare_screen` PLUS RÉCENTE sur cet écran
// (libération, ou préparation pour le nouveau client) a réussi. En attente →
// « Arrêt en cours » ; en échec → « Arrêt incomplet » qui renvoie vers la page
// de l'écran, sans bouton (la relance refuse, sans rien écrire). Isolation :
// la fiche de A ne montre rien de B, et le suivi de B n'est pas touché.
// Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  createDataAccess,
  summarizeClientStateJobs,
  tallyClientStateJobs,
  type DataAccess,
} from "@/server/auth";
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

async function runAll(maxRuns = 150) {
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

/** La liste publiée de A sur l'écran 3 : un widget dans la playlist dédiée de l'écran. */
function putAContentOnScreen3() {
  const st = b.mock.state;
  const widgetId = nextId(st, "widget");
  st.widgets.set(widgetId, {
    widgetId,
    playlistId: s3.xiboPlaylistId!,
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
/** Liste de A encore dans la playlist de l'écran 3 (la libération la vide). */
const aListOnScreen3 = () =>
  [...b.mock.state.widgets.values()].some((x) => x.playlistId === s3.xiboPlaylistId && x.name === "Promo café");

const storage = () => ({ data, storageDir: b.deps.config.storageDir });

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
}

let s1: ScreenRow;
let s3: ScreenRow;

/** A : écrans 1 et 3 (« Vitrine », « Caisse ») ; B : écran 2. */
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  expect(alwaysOf(s3)).toHaveLength(1);
});

const stateOf = (clientId: string, locale: "fr" | "en" = "fr") =>
  loadClientScreensState(b.ctx.admin, { id: clientId, active: false }, NOW, { data, locale });
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const jobsOf = async (clientId: string) =>
  b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId)).orderBy(jobs.createdAt, jobs.id);
const stopRetryAudit = async () =>
  (await b.handle.db.select().from(auditLog)).filter((l) => l.action === "client.stop_retry");
const retry = (clientId = b.ids.A) => retryClientStop(b.ctx.admin, clientId, { data, now: later(60_000) });

/** Arrêt de A raté sur l'écran 3 seulement (Xibo refuse la suppression de son « toujours »). */
async function stopFailedOnScreen3() {
  putAContentOnScreen3();
  const always3 = alwaysOf(s3)[0]!;
  b.mock.control({ type: "http", path: `/api/schedule/${always3.eventId}`, method: "DELETE", status: 500, times: 10_000 });
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
  await runAll();
  expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopFailed", canRetryStop: true });
  expect(alwaysOf(s1)).toEqual([]);
}
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

describe("T33 tour 3 — écran libéré : le décompte suit son nettoyage dans Xibo", () => {
  it("libération en attente : « Arrêt en cours », pas de bouton, relance « déjà en cours » sans rien écrire ; puis réussie : « Tout est arrêté »", async () => {
    await stopFailedOnScreen3();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, s3.id, storage());

    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopping", active: true, canRetryStop: false });
    expect(st.text).toBe("Arrêt en cours sur les écrans (avancement\u00a0: 1/2).");
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "running" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);

    await runAll();
    expect(aListOnScreen3()).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("libération en échec : « Arrêt incomplet » qui renvoie vers la page de l'écran, pas de bouton ; relance refusée (« écran ailleurs ») sans rien écrire", async () => {
    await stopFailedOnScreen3();
    b.mock.clearFaults();
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await runAll();
    expect(alwaysOf(s3)).toHaveLength(1);
    expect(aListOnScreen3()).toBe(true);

    const st = await stateOf(b.ids.A);
    expect(st).toMatchObject({ kind: "stopFailed", active: false, canRetryStop: false });
    expect(st.text).toBe(
      "Arrêt incomplet (en échec\u00a0: 1/2). Une alerte a été ouverte. 1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ». « Relancer l'arrêt » ne peut plus le toucher\u00a0; il sera proposé ensuite si besoin.",
    );
    const en = await stateOf(b.ids.A, "en");
    expect(en.text).toMatch(/^Stop incomplete \(failed: 1\/2\)\. An alert was opened\. 1 screen that no longer belongs/);

    b.mock.clearFaults();
    const count = (await allJobs()).length;
    expect(await retry()).toEqual({ status: "screenElsewhere" });
    expect((await allJobs()).length).toBe(count);
    expect(await stopRetryAudit()).toEqual([]);
  });

  it("libération remplacée par une attribution à B, puis préparation pour B réussie : « Tout est arrêté » pour A", async () => {
    await stopFailedOnScreen3();
    b.mock.clearFaults();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    // La libération, pas commencée, est remplacée : elle ne compte ni comme réussie ni comme en cours.
    expect((await allJobs()).filter((j) => j.error === JOB_REPLACED_BY_ASSIGNMENT && j.clientId === null)).toHaveLength(1);
    expect((await stateOf(b.ids.A)).kind).toBe("stopping");
    await runAll();
    expect(aListOnScreen3()).toBe(false);
    expect(await stateOf(b.ids.A)).toMatchObject({ kind: "stopped", canRetryStop: false });
  });

  it("une libération plus ANCIENNE que la tâche ratée ne compte pas : seule une tâche plus récente nettoie l'écran", async () => {
    await stopFailedOnScreen3();
    b.mock.clearFaults();
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await runAll();
    // Les préparations réussies de l'écran 3 avant l'arrêt (attribution à A) existent, mais sont plus anciennes.
    const older = (await allJobs()).filter(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id && j.status === "succeeded",
    );
    expect(older.length).toBeGreaterThan(0);
    expect((await stateOf(b.ids.A)).kind).toBe("stopFailed");
  });
});

describe("T33 tour 3 — isolation A / B", () => {
  it("écran 3 passé à B, préparation pour B en échec : la fiche de A ne montre rien de B ; ni l'état ni les tâches de B ne changent", async () => {
    await stopFailedOnScreen3();
    b.mock.clearFaults();
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    b.mock.clearFaults();

    const jobsB = await jobsOf(b.ids.B);
    const failedForB = jobsB.find((j) => j.type === "prepare_screen" && j.payload.screenId === s3.id)!;
    expect(failedForB.status).toBe("failed");
    const stateB = await loadClientScreensState(b.ctx.admin, { id: b.ids.B, active: true }, NOW, { data });

    const st = await stateOf(b.ids.A);
    expect(st.kind).toBe("stopFailed");
    expect(st.canRetryStop).toBe(false);
    // Rien de B sur la fiche de A : ni son nom d'écran, ni son erreur, ni ses identifiants.
    const shown = JSON.stringify(st);
    expect(shown).not.toContain("Caisse B");
    expect(shown).not.toContain(failedForB.id);
    expect(shown).not.toContain(b.ids.B);
    if (failedForB.error) expect(shown).not.toContain(failedForB.error);

    expect(await retry()).toEqual({ status: "screenElsewhere" });
    expect(await jobsOf(b.ids.B)).toEqual(jobsB);
    expect(await loadClientScreensState(b.ctx.admin, { id: b.ids.B, active: true }, NOW, { data })).toEqual(stateB);
    expect((await screenRow(s3.id)).clientId).toBe(b.ids.B);
  });

  it("un client (A ou B) ne peut pas lire le suivi de l'autre", async () => {
    await stopFailedOnScreen3();
    await expect(loadClientScreensState(b.ctx.b, { id: b.ids.A, active: false }, NOW, { data })).rejects.toThrow();
    await expect(loadClientScreensState(b.ctx.a, { id: b.ids.A, active: false }, NOW, { data })).rejects.toThrow();
  });
});

describe("T33 tour 3 — décompte (fonction pure)", () => {
  const failed = (screenId: string, error = "Service indisponible.") => ({
    type: "prepare_screen" as const,
    status: "failed" as const,
    error,
    payload: { screenId },
  });

  it("écran parti ailleurs : nettoyé → fait ; en cours → en cours ; en échec → en échec (compté à part) ; inconnu → fait", () => {
    const list = [failed("s-done"), failed("s-run"), failed("s-ko"), failed("s-unknown"), failed("s-own")];
    const cleanup = new Map([
      ["s-done", "done"],
      ["s-run", "running"],
      ["s-ko", "failed"],
    ] as const);
    expect(tallyClientStateJobs(list, ["s-own"], cleanup)).toEqual({
      total: 5,
      done: 2,
      failed: 2,
      running: 1,
      elsewhere: 1,
    });
    expect(summarizeClientStateJobs(list, ["s-own"], cleanup)).toEqual({ total: 5, done: 2, failed: 2, running: 1 });
  });

  it("tâche remplacée : écran parti ailleurs → suit son nettoyage ; autre tâche remplacée → faite", () => {
    const replaced = failed("s-ko", JOB_REPLACED_BY_ASSIGNMENT);
    const campaign = { type: "sync_campaign" as const, status: "failed" as const, error: JOB_REPLACED_BY_ASSIGNMENT, payload: {} };
    expect(tallyClientStateJobs([replaced, campaign], [], new Map([["s-ko", "failed"]]))).toEqual({
      total: 2,
      done: 1,
      failed: 1,
      running: 0,
      elsewhere: 1,
    });
  });
});
