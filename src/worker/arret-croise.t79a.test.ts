// T79a (point 3) : écran libéré dans l'instant même où son client est
// désactivé (les deux demandes se croisent). La tâche d'arrêt de l'écran voit
// l'écran parti et réussit sans rien retirer (arrêt « sauté ») ; si la
// libération échoue, la liste du client reste sur l'écran. La fiche du client
// ne doit jamais dire « Tout est arrêté » tant que la libération n'a pas
// réussi, quel que soit l'ordre de création des deux tâches en base. Et rien
// du client suivant de l'écran n'apparaît sur la fiche de l'ancien.
// Vrai worker, Xibo simulé, aucune date fixe.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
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
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const step = () => runNextJob(b.deps, JOB_HANDLERS);
async function runAll() {
  for (let i = 0; i < 200; i++) if (!(await step())) return;
  throw new Error("La file ne se vide pas.");
}
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const allJobs = () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const later = (ms: number) => new Date(b.deps.now().getTime() + ms);

/** Contenu de la liste habituelle du client sur l'écran (dans le Xibo simulé). */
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
/** A : écrans 1 et 3 (« Vitrine », « Caisse ») ; B : écran 2. */
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});

const show = (clientId = b.ids.A, active = false) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, b.deps.now(), { data });
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: later(600_000) });
const link = (s: ScreenRow) => ({ href: `/admin/ecrans/${s.id}`, label: "Ouvrir la page de l'écran à nettoyer" });
const ELSEWHERE_ONE = "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo";

/**
 * Désactivation de A et libération de l'écran 3 qui se croisent : la tâche
 * d'arrêt de l'écran 3 a été créée (écran lu encore à A) sans que la
 * libération la voie. Simulé comme en T33e : la tâche, marquée « remplacée »
 * par la libération, est remise en attente. `stopAfterRelease` : la tâche
 * d'arrêt est créée APRÈS la libération en base (transaction commencée plus tard).
 * L'arrêt de l'écran 1 réussit ; la libération de l'écran 3 échoue.
 */
async function crossedRelease(stopAfterRelease: boolean) {
  putContentOn(s3, "Promo A");
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
  const tracked = (await allJobs()).filter(
    (j) => j.clientId === b.ids.A && j.type === "prepare_screen" && j.payload[CLIENT_STATE_KEY] === "inactive",
  );
  const stop1 = tracked.find((j) => j.payload.screenId === s1.id)!;
  const stop3 = tracked.find((j) => j.payload.screenId === s3.id)!;
  await unassignScreen(b.ctx.admin, s3.id, storage());
  const release = (await allJobs()).filter((j) => j.clientId === null && j.payload.screenId === s3.id).at(-1)!;
  await b.handle.db
    .update(jobs)
    .set({ status: "pending", error: null, finishedAt: null, runAfter: null })
    .where(and(eq(jobs.id, stop3.id), eq(jobs.clientId, b.ids.A)));
  if (stopAfterRelease) {
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${release.id}) + interval '1 millisecond' WHERE id = ${stop3.id}`,
    );
  }
  // L'arrêt de l'écran 1 passe d'abord (c'est la plus ancienne), puis Xibo tombe : la libération échoue.
  while ((await job(stop1.id)).status !== "succeeded") {
    if (!(await step())) throw new Error("arrêt de l'écran 1 pas exécuté");
  }
  xiboDown();
  await runAll();
  b.mock.clearFaults();

  expect((await job(stop3.id)).status).toBe("succeeded");
  expect((await job(stop3.id)).steps).toEqual([{ key: SUSPEND_STEP_KEY, label: SUSPEND_NOT_CONCERNED, status: "skipped" }]);
  expect((await job(release.id)).status).toBe("failed");
  expect(contentOn(s3, "Promo A")).toBe(true);
  return { stop3, release };
}

describe.each([
  ["libération créée après l'arrêt", false],
  ["arrêt créé après la libération", true],
])("T79a — %s, libération ratée", (_titre, stopAfterRelease) => {
  it("la fiche dit « Arrêt incomplet » avec le lien vers l'écran, pas « Tout est arrêté » ; libération refaite et réussie : « Tout est arrêté »", async () => {
    await crossedRelease(stopAfterRelease);
    const { view, screensToCleanUp } = await show();
    expect(view).toMatchObject({ kind: "stopFailed", canRetryStop: false, active: false });
    expect(view.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: 1\/2\)/);
    expect(view.text).toContain(ELSEWHERE_ONE);
    expect(view.text).not.toContain("Tout est arrêté");
    expect(screensToCleanUp).toEqual([link(s3)]);
    expect(await retry()).toEqual({ status: "screenElsewhere" });

    // « Réessayer » sur la page de l'écran : en cours, puis réussi.
    await unassignScreen(b.ctx.admin, s3.id, storage());
    expect((await show()).view).toMatchObject({ kind: "stopping", active: true });
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    const done = await show();
    expect(done.view).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(done.view.text).toMatch(/^Tout est arrêté sur les écrans du client/);
    expect(done.screensToCleanUp).toEqual([]);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("isolation : écran attribué ensuite à B (préparation ratée puis réussie) ; la fiche de A ne révèle rien de B", async () => {
    await crossedRelease(stopAfterRelease);
    const [clientB] = await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B));
    const secretName = "Comptoir secret de B";
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, secretName, storage());
    await runAll();
    b.mock.clearFaults();
    const lastOfB = (await allJobs()).filter((j) => j.clientId === b.ids.B && j.payload.screenId === s3.id).at(-1)!;
    expect(lastOfB.status).toBe("failed");

    const failed = await show();
    expect(failed.view.kind).toBe("stopFailed");
    expect(failed.view.text).toContain(ELSEWHERE_ONE);
    expect(failed.screensToCleanUp).toEqual([link(s3)]);
    const shown = JSON.stringify(failed);
    for (const secret of [secretName, clientB!.name, b.ids.B, lastOfB.id, lastOfB.error ?? "aucune erreur"]) {
      expect(shown).not.toContain(secret);
    }

    // Préparation pour B refaite et réussie : l'écran n'a plus la liste de A.
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, secretName, storage());
    await runAll();
    expect(contentOn(s3, "Promo A")).toBe(false);
    const ok = await show();
    expect(ok.view).toMatchObject({ kind: "stopped" });
    expect(JSON.stringify(ok)).not.toContain(secretName);
    // Et la fiche de B (client actif) ne montre rien de l'arrêt de A.
    expect((await show(b.ids.B, true)).view.kind).toBeNull();
  });
});

it("T79a — libération croisée qui réussit : « Tout est arrêté » tout de suite (pas de faux « incomplet »)", async () => {
  putContentOn(s3, "Promo A");
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
  const stop3 = (await allJobs()).find(
    (j) => j.clientId === b.ids.A && j.payload.screenId === s3.id && j.payload[CLIENT_STATE_KEY] === "inactive",
  )!;
  await unassignScreen(b.ctx.admin, s3.id, storage());
  await b.handle.db.update(jobs).set({ status: "pending", error: null, finishedAt: null, runAfter: null }).where(eq(jobs.id, stop3.id));
  await runAll();
  expect((await job(stop3.id)).steps).toEqual([{ key: SUSPEND_STEP_KEY, label: SUSPEND_NOT_CONCERNED, status: "skipped" }]);
  expect(contentOn(s3, "Promo A")).toBe(false);
  expect((await show()).view).toMatchObject({ kind: "stopped", canRetryStop: false });
});
