// T33b : reprises de T33 sur la fiche d'un client (équipe Tevee), contre le
// Xibo simulé.
//   - client ACTIF dont la remise en route a raté sur un écran ensuite libéré
//     (libération ratée) : le texte ne parle pas de « Relancer l'arrêt »
//     (bouton qui n'existe pas pour un client actif) ;
//   - écran parti non nettoyé : le texte nomme « Réessayer » de la page de
//     l'écran, et la fiche donne un lien vers cette page (rien du nouveau
//     client de l'écran ; refus hors admin global) ;
//   - « plus récente » comparée en base (à la microseconde) ;
//   - `tallyClientStateJobs` / `summarizeClientStateJobs` : nettoyage obligatoire.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  CLIENT_STATE_KEY,
  createDataAccess,
  summarizeClientStateJobs,
  tallyClientStateJobs,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState, loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import { jobs, screens } from "@/server/db/schema";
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
let s3: ScreenRow;

/** A : écrans 1 et 3 (« Vitrine », « Caisse ») ; B : écran 2 (« Comptoir B »). */
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});

const stateOf = (clientId: string, active: boolean, locale: "fr" | "en" = "fr", ctx: AccessContext = b.ctx.admin) =>
  loadClientScreensStateWithLinks(ctx, { id: clientId, active }, NOW, { data, locale });
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);

/** Libération de l'écran, Xibo en panne pendant son nettoyage : la liste de A y reste. */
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

/** A désactivé (arrêt réussi), puis réactivé pendant une panne de Xibo : remise en route ratée sur ses deux écrans. */
async function resumeFailed() {
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
  await runAll();
  xiboDown();
  await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
  await runAll();
  b.mock.clearFaults();
  expect((await stateOf(b.ids.A, true)).view).toMatchObject({ kind: "resumeFailed", canRetryStop: false });
}

const alwaysOf = (s: ScreenRow) =>
  [...b.mock.state.events.values()].filter(
    (e) =>
      e.displayGroupIds.includes(s.xiboDisplayGroupId!) &&
      e.eventTypeId === XIBO_EVENT_TYPE.layout &&
      e.campaignId === s.xiboCampaignId &&
      e.isPriority === 0,
  );

/** Désactivation de A dont le retrait rate sur les écrans donnés (Xibo refuse la suppression de leur « toujours »). */
async function stopFailedOn(...failing: ScreenRow[]) {
  for (const s of failing) {
    putAContentOn(s);
    b.mock.control({
      type: "http",
      path: `/api/schedule/${alwaysOf(s)[0]!.eventId}`,
      method: "DELETE",
      status: 500,
      times: 10_000,
    });
  }
  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
  await runAll();
  b.mock.clearFaults();
  expect((await stateOf(b.ids.A, false)).view).toMatchObject({ kind: "stopFailed", canRetryStop: true });
}

const RESUME_ELSEWHERE_FR =
  "Remise en route incomplète (en échec\u00a0: 2/2). Une alerte a été ouverte. 1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».";
const RESUME_ELSEWHERE_EN =
  "Restart incomplete (failed: 2/2). An alert was opened. 1 screen that no longer belongs to this client wasn't cleaned up in Xibo: open its page (link below) and use “Try again”.";

describe("T33b — client actif, remise en route ratée sur un écran ensuite libéré", () => {
  it("le texte ne parle pas de « Relancer l'arrêt » (fr et en), nomme « Réessayer » et donne le lien vers la page de l'écran", async () => {
    await resumeFailed();
    putAContentOn(s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);

    const fr = await stateOf(b.ids.A, true);
    expect(fr.view).toMatchObject({ kind: "resumeFailed", active: false, canRetryStop: false });
    expect(fr.view.text).toBe(RESUME_ELSEWHERE_FR);
    expect(fr.view.text).not.toContain("Relancer l'arrêt");
    expect(fr.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);

    const en = await stateOf(b.ids.A, true, "en");
    expect(en.view.text).toBe(RESUME_ELSEWHERE_EN);
    expect(en.view.text).not.toContain("Retry the stop");
    expect(en.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Open the page of the screen to clean up" },
    ]);

    // Même vue que `loadClientScreensState` (la fiche et les tests T32/T33 lisent la même).
    expect(await loadClientScreensState(b.ctx.admin, { id: b.ids.A, active: true }, NOW, { data })).toEqual(fr.view);
  });

  it("libération refaite avec succès : plus de lien ni de phrase sur l'écran parti ; l'écran encore au client garde son échec", async () => {
    await resumeFailed();
    putAContentOn(s3);
    await releaseFails(s3);
    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    const st = await stateOf(b.ids.A, true);
    expect(st.view.text).toBe("Remise en route incomplète (en échec\u00a0: 1/2). Une alerte a été ouverte.");
    expect(st.screensToCleanUp).toEqual([]);
  });

  it("libération réussie du premier coup : aucun lien, aucune phrase sur un écran à nettoyer", async () => {
    await resumeFailed();
    await releaseSucceeds(s3);
    const st = await stateOf(b.ids.A, true);
    expect(st.view.text).not.toContain("n'est plus à ce client");
    expect(st.screensToCleanUp).toEqual([]);
  });
});

describe("T33b — client désactivé : liens vers les écrans partis à nettoyer", () => {
  it("deux écrans partis non nettoyés : deux liens numérotés, texte au pluriel avec « Réessayer » ; puis un seul, non numéroté", async () => {
    await stopFailedOn(s1, s3);
    await releaseFails(s1);
    await releaseFails(s3);
    let st = await stateOf(b.ids.A, false);
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.view.text).toContain(
      "2 écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo\u00a0: ouvrez leur page (liens ci-dessous) et utilisez « Réessayer ». « Relancer l'arrêt » ne peut plus les toucher\u00a0; il sera proposé ensuite si besoin.",
    );
    // Ordre des tâches du suivi (créées dans la même transaction) : pas fixé entre les deux écrans.
    expect(st.screensToCleanUp.map((l) => l.href).sort()).toEqual([`/admin/ecrans/${s1.id}`, `/admin/ecrans/${s3.id}`].sort());
    expect(st.screensToCleanUp.map((l) => l.label)).toEqual([
      "Ouvrir la page de l'écran à nettoyer n° 1",
      "Ouvrir la page de l'écran à nettoyer n° 2",
    ]);
    const en = await stateOf(b.ids.A, false, "en");
    expect(en.screensToCleanUp.map((l) => l.label)).toEqual([
      "Open the page of screen to clean up no. 1",
      "Open the page of screen to clean up no. 2",
    ]);

    await releaseSucceeds(s1);
    st = await stateOf(b.ids.A, false);
    expect(st.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);
    expect(st.view.text).toContain("1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous)");
  });

  it("arrêt raté sur un écran encore au client : pas de lien (le bouton « Relancer l'arrêt » suffit)", async () => {
    await stopFailedOn(s1);
    const st = await stateOf(b.ids.A, false);
    expect(st.view.canRetryStop).toBe(true);
    expect(st.screensToCleanUp).toEqual([]);
  });

  it("écran parti chez B dont la préparation a raté : lien vers sa page sur la fiche de A, sans rien de B ; aucun lien sur la fiche de B ; rien écrit", async () => {
    await stopFailedOn(s3);
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse secrète B", storage());
    await runAll();
    b.mock.clearFaults();
    const failedB = (await allJobs()).find(
      (j) => j.clientId === b.ids.B && j.payload.screenId === s3.id && j.status === "failed",
    )!;
    expect(failedB).toBeDefined();
    const before = await allJobs();

    for (const locale of ["fr", "en"] as const) {
      const st = await stateOf(b.ids.A, false, locale);
      expect(st.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s3.id}`]);
      const shown = JSON.stringify(st);
      expect(shown).not.toContain("Caisse secrète B");
      expect(shown).not.toContain("Comptoir B");
      expect(shown).not.toContain(b.ids.B);
      expect(shown).not.toContain(failedB.id);
      if (failedB.error) expect(shown).not.toContain(failedB.error);
    }
    // Fiche de B (actif, sans suivi de changement d'état) : aucun lien.
    expect((await stateOf(b.ids.B, true)).screensToCleanUp).toEqual([]);
    expect(await allJobs()).toEqual(before);
  });

  it("refusé hors admin global : utilisateur de A, utilisateur de B, admin dans l'espace d'un client", async () => {
    await stopFailedOn(s3);
    await releaseFails(s3);
    const acting = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
    for (const ctx of [b.ctx.a, b.ctx.b, acting(b.ids.A), acting(b.ids.B)]) {
      await expect(stateOf(b.ids.A, false, "fr", ctx)).rejects.toThrow();
      await expect(stateOf(b.ids.B, true, "fr", ctx)).rejects.toThrow();
    }
  });
});

describe("T33b — « plus récente » comparée en base, à la microseconde", () => {
  async function sameMillisecond(offsetMicroseconds: number, releaseStatus: "failed" | "succeeded") {
    await stopFailedOn(s3);
    if (releaseStatus === "failed") await releaseFails(s3);
    else await releaseSucceeds(s3);
    const stop = (await allJobs()).filter(
      (j) => j.clientId === b.ids.A && j.payload.screenId === s3.id && j.payload[CLIENT_STATE_KEY] === "inactive",
    )[0]!;
    const release = (await allJobs()).filter((j) => j.clientId === null && j.payload.screenId === s3.id)[0]!;
    expect(release.status).toBe(releaseStatus);
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = date_trunc('milliseconds', created_at) + interval '500 microseconds' WHERE id = ${stop.id}`,
    );
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${stop.id}) + make_interval(secs => ${offsetMicroseconds} / 1000000.0) WHERE id = ${release.id}`,
    );
    // Même milliseconde vue de JavaScript.
    const [stopRow] = await b.handle.db.select().from(jobs).where(eq(jobs.id, stop.id));
    const [releaseRow] = await b.handle.db.select().from(jobs).where(eq(jobs.id, release.id));
    expect(releaseRow!.createdAt.getTime()).toBe(stopRow!.createdAt.getTime());
    return stateOf(b.ids.A, false);
  }

  it("libération réussie 300 µs APRÈS la tâche de retrait : « Tout est arrêté »", async () => {
    const st = await sameMillisecond(300, "succeeded");
    expect(st.view.kind).toBe("stopped");
    expect(st.screensToCleanUp).toEqual([]);
  });

  it("libération ratée 300 µs APRÈS : « Arrêt incomplet », sans bouton, avec le lien vers l'écran", async () => {
    const st = await sameMillisecond(300, "failed");
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s3.id}`]);
  });

  it("libération ratée 300 µs AVANT la tâche de retrait : pas « plus récente » (aucune tâche plus récente → compte comme nettoyé, règle T33)", async () => {
    const st = await sameMillisecond(-300, "failed");
    expect(st.view.kind).toBe("stopped");
    expect(st.screensToCleanUp).toEqual([]);
  });
});

describe("T33b — nettoyage obligatoire dans le décompte", () => {
  it("`tallyClientStateJobs` et `summarizeClientStateJobs` exigent le nettoyage des écrans partis (type)", () => {
    const list = [{ type: "prepare_screen" as const, status: "failed" as const, error: "x", payload: { screenId: "s-gone" } }];
    // Vérifié par le typecheck (jamais exécuté) : appel sans le nettoyage refusé.
    const typeOnly = () => {
      // @ts-expect-error -- T33b : le nettoyage (`cleanup`) est obligatoire.
      tallyClientStateJobs(list, []);
      // @ts-expect-error -- T33b : le nettoyage (`cleanup`) est obligatoire.
      summarizeClientStateJobs(list, []);
    };
    expect(typeof typeOnly).toBe("function");
    expect(tallyClientStateJobs(list, [], new Map([["s-gone", "failed"]]))).toEqual({
      total: 1,
      done: 0,
      failed: 1,
      running: 0,
      elsewhere: 1,
    });
    expect(summarizeClientStateJobs(list, [], new Map([["s-gone", "running"]]))).toEqual({
      total: 1,
      done: 0,
      failed: 0,
      running: 1,
    });
  });
});
