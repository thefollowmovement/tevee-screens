// T33b QA (tour 1) : cas limites des reprises de « Relancer l'arrêt », contre
// le Xibo simulé.
//   - dates : égalité exacte à la microseconde, 1 µs d'écart, référence
//     propre à CHAQUE écran (pas la date la plus récente toutes confondues) ;
//   - écran nettoyé entre-temps (« Réessayer » de sa page, libération ou
//     préparation chez B) → le lien disparaît ; puis « Relancer l'arrêt »
//     revient et termine l'arrêt (parcours complet) ;
//   - écran redonné au même client → ni lien, ni phrase « n'est plus à ce client » ;
//   - libération encore en attente → pas de lien ;
//   - « Réessayer » qui rate encore → un seul lien, « 1 écran » ;
//   - isolation A / B : chacun ne voit que ses écrans à nettoyer ;
//   - client actif, deux écrans partis : pluriel fr + en, sans « Relancer l'arrêt ».
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { CLIENT_STATE_KEY, createDataAccess, type DataAccess } from "@/server/auth";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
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

/** A : écrans 1 et 3 ; B : écran 2. */
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});

const stateOf = (clientId: string, active: boolean, locale: "fr" | "en" = "fr") =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active }, NOW, { data, locale });
const hrefs = async (clientId: string, active: boolean) => (await stateOf(clientId, active)).screensToCleanUp.map((l) => l.href);
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);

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

const alwaysOf = (s: ScreenRow) =>
  [...b.mock.state.events.values()].filter(
    (e) =>
      e.displayGroupIds.includes(s.xiboDisplayGroupId!) &&
      e.eventTypeId === XIBO_EVENT_TYPE.layout &&
      e.campaignId === s.xiboCampaignId &&
      e.isPriority === 0,
  );

/** Désactivation d'un client dont le retrait rate sur les écrans donnés. */
async function stopFailedOn(clientId: string, ...failing: ScreenRow[]) {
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
  await setClientActive(b.ctx.admin, clientId, false, { data, now: NOW });
  await runAll();
  b.mock.clearFaults();
  expect((await stateOf(clientId, false)).view).toMatchObject({ kind: "stopFailed", canRetryStop: true });
}

const stopJobOn = async (s: ScreenRow) =>
  (await allJobs()).find(
    (j) => j.clientId === b.ids.A && j.payload.screenId === s.id && j.payload[CLIENT_STATE_KEY] === "inactive",
  )!;
const releaseJobsOn = async (s: ScreenRow) =>
  (await allJobs()).filter((j) => j.type === "prepare_screen" && j.clientId === null && j.payload.screenId === s.id);

/** Place la tâche `id` à `ref` + `micro` microsecondes (dates gardées à la microseconde en base). */
async function placeAt(id: string, refId: string, micro: number) {
  await b.handle.db.execute(
    sql`UPDATE jobs SET created_at = (SELECT created_at FROM jobs WHERE id = ${refId}) + make_interval(secs => ${micro} / 1000000.0) WHERE id = ${id}`,
  );
}

describe("T33b QA — dates à la microseconde", () => {
  it("libération ratée à la MÊME microseconde que la tâche de retrait : pas « plus récente » (règle écrite dans docs/decisions.md)", async () => {
    await stopFailedOn(b.ids.A, s3);
    await releaseFails(s3);
    const stop = await stopJobOn(s3);
    const [release] = await releaseJobsOn(s3);
    expect(release!.status).toBe("failed");
    await placeAt(release!.id, stop.id, 0);
    const st = await stateOf(b.ids.A, false);
    expect(st.view.kind).toBe("stopped");
    expect(st.screensToCleanUp).toEqual([]);
  });

  it("libération ratée 1 µs après la tâche de retrait : « plus récente » → arrêt incomplet, lien vers l'écran", async () => {
    await stopFailedOn(b.ids.A, s3);
    await releaseFails(s3);
    const stop = await stopJobOn(s3);
    await b.handle.db.execute(
      sql`UPDATE jobs SET created_at = date_trunc('milliseconds', created_at) + interval '123 microseconds' WHERE id = ${stop.id}`,
    );
    const [release] = await releaseJobsOn(s3);
    await placeAt(release!.id, stop.id, 1);
    const st = await stateOf(b.ids.A, false);
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s3.id}`]);
  });

  it("référence propre à chaque écran : la libération de l'écran 1, après SA tâche de retrait mais avant celle de l'écran 3, compte bien", async () => {
    await stopFailedOn(b.ids.A, s1, s3);
    await releaseFails(s1);
    await releaseFails(s3);
    const stop1 = await stopJobOn(s1);
    const stop3 = await stopJobOn(s3);
    const [release1] = await releaseJobsOn(s1);
    const [release3] = await releaseJobsOn(s3);
    // Retrait de l'écran 3 enregistré 10 ms après celui de l'écran 1.
    await placeAt(stop3.id, stop1.id, 10_000);
    // Libération de l'écran 1 : 5 ms après son retrait (donc avant le retrait de l'écran 3).
    await placeAt(release1!.id, stop1.id, 5_000);
    // Libération de l'écran 3 : AVANT son propre retrait → pas « plus récente » (règle T33).
    await placeAt(release3!.id, stop1.id, 6_000);
    const st = await stateOf(b.ids.A, false);
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.view.text).toContain("(en échec\u00a0: 1/2)");
    expect(st.view.text).toContain("1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo");
    expect(st.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s1.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);
  });
});

describe("T33b QA — écran nettoyé entre-temps : le lien disparaît", () => {
  it("parcours complet : arrêt raté sur 2 écrans, l'un libéré sans nettoyage → lien ; « Réessayer » sur sa page → plus de lien, « Relancer l'arrêt » revient et termine l'arrêt", async () => {
    await stopFailedOn(b.ids.A, s1, s3);
    await releaseFails(s3);
    expect(aListOn(s3)).toBe(true);
    let st = await stateOf(b.ids.A, false);
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: false });
    expect(st.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s3.id}`]);
    expect(await retryClientStop(b.ctx.admin, b.ids.A, { data, now: later(1_000) })).toEqual({ status: "screenElsewhere" });

    // « Réessayer » de la page d'un écran libre = nouvelle libération (voir `relancerPreparation`).
    await releaseSucceeds(s3);
    expect(aListOn(s3)).toBe(false);
    st = await stateOf(b.ids.A, false);
    expect(st.screensToCleanUp).toEqual([]);
    expect(st.view).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(st.view.text).not.toContain("n'est plus à ce client");

    expect(await retryClientStop(b.ctx.admin, b.ids.A, { data, now: later(2_000) })).toMatchObject({ status: "requested" });
    await runAll();
    st = await stateOf(b.ids.A, false);
    expect(st.view.kind).toBe("stopped");
    expect(st.screensToCleanUp).toEqual([]);
    expect(alwaysOf(s1)).toEqual([]);
  });

  it("écran passé chez B, préparation ratée puis « Réessayer » réussi chez B : le lien disparaît de la fiche de A", async () => {
    await stopFailedOn(b.ids.A, s3);
    xiboDown();
    await unassignScreen(b.ctx.admin, s3.id, storage());
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    b.mock.clearFaults();
    expect(await hrefs(b.ids.A, false)).toEqual([`/admin/ecrans/${s3.id}`]);
    expect(await hrefs(b.ids.B, true)).toEqual([]);

    // « Réessayer » de la page d'un écran attribué = nouvelle préparation pour son client.
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage());
    await runAll();
    expect(aListOn(s3)).toBe(false);
    const st = await stateOf(b.ids.A, false);
    expect(st.screensToCleanUp).toEqual([]);
    expect(st.view.kind).toBe("stopped");
    expect(await hrefs(b.ids.B, true)).toEqual([]);
  });

  it("libération encore en attente (pas encore passée) : pas de lien, pas de relance", async () => {
    await stopFailedOn(b.ids.A, s3);
    await unassignScreen(b.ctx.admin, s3.id, storage());
    const st = await stateOf(b.ids.A, false);
    expect(st.screensToCleanUp).toEqual([]);
    expect(st.view.canRetryStop).toBe(false);
    expect(st.view.text ?? "").not.toContain("n'a pas été nettoyé");
  });

  it("« Réessayer » qui rate encore : un seul lien (pas de doublon), toujours « 1 écran »", async () => {
    await stopFailedOn(b.ids.A, s3);
    await releaseFails(s3);
    await releaseFails(s3);
    expect((await releaseJobsOn(s3)).filter((j) => j.status === "failed").length).toBeGreaterThanOrEqual(1);
    const st = await stateOf(b.ids.A, false);
    expect(st.screensToCleanUp).toEqual([
      { href: `/admin/ecrans/${s3.id}`, label: "Ouvrir la page de l'écran à nettoyer" },
    ]);
    expect(st.view.text).toContain("1 écran qui n'est plus à ce client");
  });
});

describe("T33b QA — écran redonné au même client", () => {
  it("client actif, remise en route ratée, écran libéré sans nettoyage puis redonné à A avec succès : ni lien ni phrase « n'est plus à ce client »", async () => {
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    xiboDown();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    b.mock.clearFaults();
    putAContentOn(s3);
    await releaseFails(s3);
    expect(await hrefs(b.ids.A, true)).toEqual([`/admin/ecrans/${s3.id}`]);

    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", storage());
    await runAll();
    const st = await stateOf(b.ids.A, true);
    expect(st.screensToCleanUp).toEqual([]);
    expect(st.view.text ?? "").not.toContain("n'est plus à ce client");
    expect(st.view.canRetryStop).toBe(false);
  });
});

describe("T33b QA — client actif, deux écrans partis non nettoyés (fr + en)", () => {
  it("pluriel, « Réessayer » / « Try again », jamais « Relancer l'arrêt » / « Retry the stop » ; deux liens numérotés", async () => {
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await runAll();
    xiboDown();
    await setClientActive(b.ctx.admin, b.ids.A, true, { data, now: later(30_000) });
    await runAll();
    b.mock.clearFaults();
    await releaseFails(s1);
    await releaseFails(s3);
    const fr = await stateOf(b.ids.A, true);
    expect(fr.view.kind).toBe("resumeFailed");
    expect(fr.view.text).toContain(
      "2 écrans qui ne sont plus à ce client n'ont pas été nettoyés dans Xibo\u00a0: ouvrez leur page (liens ci-dessous) et utilisez « Réessayer ».",
    );
    expect(fr.view.text).not.toContain("Relancer l'arrêt");
    expect(fr.screensToCleanUp.map((l) => l.label)).toEqual([
      "Ouvrir la page de l'écran à nettoyer n° 1",
      "Ouvrir la page de l'écran à nettoyer n° 2",
    ]);
    expect(fr.screensToCleanUp.map((l) => l.href).sort()).toEqual([`/admin/ecrans/${s1.id}`, `/admin/ecrans/${s3.id}`].sort());
    const en = await stateOf(b.ids.A, true, "en");
    expect(en.view.text).toContain(
      "2 screens that no longer belong to this client weren't cleaned up in Xibo: open their pages (links below) and use “Try again”.",
    );
    expect(en.view.text).not.toContain("Retry the stop");
    expect(en.view.text).not.toMatch(/[àéèêç«»]/);
    expect(en.screensToCleanUp.map((l) => l.href)).toEqual(fr.screensToCleanUp.map((l) => l.href));
  });
});

describe("T33b QA — isolation A / B", () => {
  it("A et B désactivés, chacun avec un arrêt raté : chaque fiche ne montre que SES écrans à nettoyer, jamais l'identifiant de l'autre", async () => {
    await stopFailedOn(b.ids.A, s3);
    await stopFailedOn(b.ids.B, s2);
    await releaseFails(s3);
    await releaseFails(s2);
    const a = await stateOf(b.ids.A, false);
    const bb = await stateOf(b.ids.B, false);
    expect(a.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s3.id}`]);
    expect(bb.screensToCleanUp.map((l) => l.href)).toEqual([`/admin/ecrans/${s2.id}`]);
    expect(JSON.stringify(a)).not.toContain(s2.id);
    expect(JSON.stringify(bb)).not.toContain(s3.id);
    expect(JSON.stringify(a)).not.toContain("Comptoir B");

    // L'écran de A libéré puis attribué à B (préparation ratée) : toujours pas sur la fiche de B.
    xiboDown();
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", storage()).catch(() => undefined);
    await runAll();
    b.mock.clearFaults();
    expect(await hrefs(b.ids.B, false)).not.toContain(`/admin/ecrans/${s3.id}`);
  });
});
