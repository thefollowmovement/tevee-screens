// T92 : client réactivé pendant qu'une diffusion express « en échec » au
// lancement (réponse de Xibo perdue : son passage existe quand même) n'est pas
// encore retirée de Xibo. Avant T92, la préparation des écrans échouait
// (« l'équipe Tevee doit intervenir ») et le commerçant ne pouvait plus lancer
// de diffusion. Maintenant la préparation laisse ce passage au retrait
// automatique, qui le retire dès que Xibo l'accepte. Jamais un passage d'un
// autre client. Aussi deux reprises du relecteur de T89 : relance de l'arrêt
// pendant un essai automatique (alerte « traitée » récente), et retrait créé
// par le worker au même instant que la désactivation. Banc repris de
// arret-diffusion-echec.t89.qa.test.ts.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;
const LAUNCH_ERROR = EXPRESS_MESSAGES.mediaNotReady;

let b: Bench;
let data: DataAccess;
let offset = 0;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 300) throw new Error("boucle ?");
  return n;
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    if ((await runAll()) === 0 && created === 0) return;
  }
  throw new Error("boucle ?");
}

beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  for (const key of ["A", "B"] as const) {
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id,
      name: `tevee-media-${key}`,
      mediaType: "image",
      storedAs: `${id}.bin`,
      fileName: "promo.png",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
    });
    const [row] = await db()
      .insert(media)
      .values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
      .returning();
    visuel[key] = row!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const groupOf = async (screenId: string) => (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
/** Diffusions express (événements prioritaires) sur ces écrans dans le Xibo simulé. */
async function flashOn(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
const flashOfA = () => flashOn(b.ids.screen1, b.ids.screen3);
/** Xibo refuse de retirer les diffusions express présentes (le reste se retire). */
async function flashDown() {
  for (const e of [...(await flashOfA()), ...(await flashOn(b.ids.screen2))]) {
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${e.eventId}`, status: 500, times: 1_000_000 });
  }
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
async function seen(id: string, key: "a" | "b" = "a") {
  const all = await expressOverview(b.ctx[key], { data, now: now(), locale: "fr" });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id);
}
const launch = (key: "A" | "B", screenIds: string[], hours = 6) =>
  createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds, endsAt: new Date(now().getTime() + hours * HOUR) },
    { data, now: now() },
  );
/** Lancement en échec définitif dont le dernier essai a créé le passage (réponse perdue). */
async function lostLaunch(key: "A" | "B", screenIds: string[]) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast, job } = await launch(key, screenIds);
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  await db().update(jobs).set({ error: LAUNCH_ERROR }).where(eq(jobs.id, job.id));
  return { id: broadcast.id, launchJob: job.id };
}
/** Dernière préparation de l'écran. */
async function lastPrepare(screenId: string) {
  const [j] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return j!;
}
const prepareAlerts = async () =>
  (await db().select().from(alerts).where(eq(alerts.resolved, false))).filter(
    (a) => a.type === PREPARE_SCREEN_ALERT || (a.details?.jobType === "prepare_screen"),
  );
const removalAlerts = async (e: { id: string; launchJob: string }) =>
  (await db().select().from(alerts).where(eq(alerts.resolved, false))).filter((a) => a.details?.broadcastId === e.id && a.targetId !== e.launchJob);

/** Texte vu par le commerçant : jamais de jargon Xibo, de chemin d'API ni de code HTTP. */
function expectPlain(text: string | null | undefined) {
  expect(text ?? "").not.toMatch(/xibo|\/api\/|schedule|\b[45]\d\d\b|événement/i);
}

describe("T92 : réactivation pendant qu'une diffusion « en échec » n'est pas encore retirée", () => {
  it.each([
    ["deux écrans", true],
    ["un seul écran", false],
  ])("%s : la préparation réussit, le commerçant peut relancer, puis le retrait automatique nettoie", async (_, both) => {
    const screenIds = both ? [b.ids.screen1, b.ids.screen3] : [b.ids.screen1];
    const old = await lostLaunch("A", screenIds);
    const [lost] = await flashOfA();
    expect(lost!.displayGroupIds.toSorted()).toEqual((await Promise.all(screenIds.map(groupOf))).toSorted());
    await flashDown();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();

    // Préparations réussies (avant T92 : « l'équipe Tevee doit intervenir » à deux écrans).
    for (const screenId of [b.ids.screen1, b.ids.screen3]) {
      const prep = await lastPrepare(screenId);
      expect(prep.payload.clientState).toBe("active");
      expect(prep.error).not.toBe(PREPARATION_BLOCKED);
      expect(prep).toMatchObject({ status: "succeeded" });
    }
    expect(await prepareAlerts()).toEqual([]);
    // Le passage resté dans Xibo n'est pas touché par la préparation (le retrait automatique s'en charge).
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([lost!.eventId]);
    // Le commerçant : rien de faux (elle passe peut-être, T72), sans jargon.
    const view = await seen(old.id);
    expect(view).toMatchObject({ status: "uncertain", message: translate("fr", "express.uncertain") });
    expectPlain(view!.message);

    // Il peut relancer une diffusion sur les mêmes écrans.
    b.mock.clearFaults();
    await flashDown();
    const { broadcast } = await launch("A", screenIds);
    await runAll();
    expect(await seen(broadcast.id)).toMatchObject({ status: "live" });
    const fresh = (await row(broadcast.id)).xiboEventId;
    expect(fresh).not.toBeNull();

    // Xibo accepte de nouveau : le retrait automatique enlève l'ancien passage, pas le nouveau.
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([fresh]);
    expect(await row(old.id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(await removalAlerts(old)).toEqual([]);
    expect(await seen(old.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
    expect(await prepareAlerts()).toEqual([]);
  });

  it("préparation refaite après le retrait : elle repart seule, toujours réussie", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    await flashDown();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOfA()).toEqual([]);
    // Nouvelle désactivation / réactivation : rien ne bloque.
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    const { broadcast } = await launch("A", [b.ids.screen1, b.ids.screen3]);
    await runAll();
    expect(await seen(broadcast.id)).toMatchObject({ status: "live" });
  });
});

describe("T92 : isolation des clients", () => {
  it("le passage perdu d'un autre client sur son écran n'est jamais touché", async () => {
    const theirs = await lostLaunch("B", [b.ids.screen2]);
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [their] = await flashOn(b.ids.screen2);
    await flashDown();
    await setActive(false);
    await setActive(false, b.ids.B);
    await settle();
    const theirJobs = await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B));
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    expect(await flashOn(b.ids.screen2)).toEqual([their]);
    expect(await db().select().from(jobs).where(eq(jobs.clientId, b.ids.B))).toEqual(theirJobs);
    expect(await seen(theirs.id, "a")).toBeUndefined();
  });

  it("un passage express d'un autre client qui vise aussi l'écran : la préparation reste bloquée, rien n'est supprimé", async () => {
    await lostLaunch("B", [b.ids.screen2]);
    const [their] = await flashOn(b.ids.screen2);
    // Le même passage de B vise aussi un écran de A (ajout à la main dans Xibo).
    const groupA = await groupOf(b.ids.screen1);
    b.mock.state.events.set(their!.eventId, { ...their!, displayGroupIds: [...their!.displayGroupIds, groupA] });
    await flashDown();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    const prep = await lastPrepare(b.ids.screen1);
    expect(prep).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.get(their!.eventId)?.displayGroupIds).toContain(groupA);
    expect(await lastPrepare(b.ids.screen3)).toMatchObject({ status: "succeeded" });
  });
});

const show = () =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.A, active: false }, now(), { data, locale: "fr" }).then((r) => r.view);
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
const expressJobs = (id: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`)).orderBy(jobs.createdAt, jobs.id);

describe("T92 : reprises du relecteur de T89", () => {
  it("relance de l'arrêt pendant un essai automatique, alerte « traitée » il y a 1 h : la relance ratée a son alerte", async () => {
    const e = await lostLaunch("A", [b.ids.screen1]);
    await flashDown();
    await setActive(false);
    await settle();
    const [first] = await removalAlerts(e);
    expect(first).toBeDefined();
    await data.alerts.markHandled(b.ctx.admin, first!.id);
    await db().update(alerts).set({ resolvedAt: now() }).where(eq(alerts.id, first!.id));
    advance(HOUR);
    // Essai automatique seul, sans relance : pas de nouvelle alerte (moins de 24 h, T88).
    await settle();
    expect(await removalAlerts(e)).toEqual([]);
    advance(STEP);
    // Cette fois, « Relancer l'arrêt » pendant que l'essai automatique retire le passage.
    let answer: unknown;
    let clicked = false;
    const original = b.deps.xibo.deleteScheduleEvent.bind(b.deps.xibo);
    b.deps.xibo.deleteScheduleEvent = async (id: number) => {
      if (!clicked) {
        clicked = true;
        answer = await retry();
      }
      return original(id);
    };
    await settle();
    expect(clicked).toBe(true);
    expect(answer).toMatchObject({ status: "requested", express: 1 });
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    const open = await removalAlerts(e);
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first!.id);
    // Xibo revient : retrait fait, alerte fermée, une seule à la fois entre-temps.
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await removalAlerts(e)).toEqual([]);
  });

  it("retrait créé par le worker au même instant que la désactivation : la désactivation réussit et le reprend", async () => {
    const e = await lostLaunch("A", [b.ids.screen1]);
    await flashDown();
    // Le worker crée son retrait juste avant la création de celui de la désactivation (même transaction ici).
    await db().execute(sql.raw(`CREATE TABLE t92_once (done boolean)`));
    await db().execute(
      sql.raw(`CREATE FUNCTION t92_worker_first() RETURNS trigger AS $$
      BEGIN
        IF NEW.type = 'sync_express' AND NEW.created_by_role = 'admin' AND NOT EXISTS (SELECT 1 FROM t92_once) THEN
          INSERT INTO t92_once VALUES (true);
          INSERT INTO jobs (id, type, client_id, created_by_role, payload)
          VALUES ('t92-worker', 'sync_express', NEW.client_id, 'system',
            jsonb_build_object('broadcastId', NEW.payload ->> 'broadcastId', 'syncRequests', 0, 'afterFailure', true));
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`),
    );
    await db().execute(sql.raw(`CREATE TRIGGER t92_worker_first BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION t92_worker_first()`));
    try {
      await expect(setActive(false)).resolves.toMatchObject({ active: false });
    } finally {
      await db().execute(sql.raw(`DROP TRIGGER t92_worker_first ON jobs`));
      await db().execute(sql.raw(`DROP FUNCTION t92_worker_first()`));
      await db().execute(sql.raw(`DROP TABLE t92_once`));
    }
    // Le retrait du worker suffit : il porte la demande de la désactivation, aucun doublon.
    const active = (await expressJobs(e.id)).filter((j) => j.status === "pending");
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ id: "t92-worker" });
    expect(active[0]!.payload).toMatchObject({ afterFailure: true, clientState: "inactive", syncRequests: 1 });
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested" });
    await settle();
    expect(await flashOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await seen(e.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
  });
});
