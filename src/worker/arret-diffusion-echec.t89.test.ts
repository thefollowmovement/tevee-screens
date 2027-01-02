// T89 : diffusion express « en échec » au lancement alors que Xibo a créé son
// passage (réponse perdue). La désactivation du client et « Relancer l'arrêt »
// la suivent : jamais « Tout est arrêté » tant qu'elle peut passer. Ce que voit
// le commerçant et l'alerte du lancement ne changent pas. Et la dernière tâche
// d'une campagne, lue en une seule fois pour tout le client. Banc repris de
// arret-incomplet.t88.test.ts.
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, auditLog, campaigns, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
/** Visuel prêt de chaque client. */
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));
async function runAll(max = 200) {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > max) throw new Error("boucle ?");
  return n;
}
/** Le worker, jusqu'à ce qu'il n'y ait plus rien à prévoir ni à exécuter tout de suite. */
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
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await db().update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen3));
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
    visuel[key] = (
      await db().insert(media).values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id }).returning()
    )[0]!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobsOf = (id: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`)).orderBy(jobs.createdAt, jobs.id);
/** Alertes ouvertes de la diffusion, par tâche. */
const openAlerts = async (id: string) =>
  (await db().select().from(alerts).where(eq(alerts.resolved, false)).orderBy(alerts.createdAt, alerts.id))
    .filter((a) => a.details?.broadcastId === id)
    .map((a) => a.targetId);
/** Passages de diffusion express de l'écran dans le Xibo simulé. */
async function flashOn(screenId: string) {
  const [s] = await db().select().from(screens).where(eq(screens.id, screenId));
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.includes(s!.xiboDisplayGroupId!));
}
/** Xibo refuse de retirer le passage de la diffusion (le retrait des écrans, lui, réussit). */
async function removalFails() {
  const [event] = await flashOn(b.ids.screen1);
  b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${event!.eventId}`, status: 500, times: 1_000_000 });
}
const show = (clientId = b.ids.A) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active: false }, now(), { data, locale: "fr" }).then((r) => r.view);
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
/** Ce que voit le commerçant. */
async function seen(id: string) {
  const all = await expressOverview(b.ctx.a, { data, now: now(), locale: "fr" });
  const { status, statusLabel, message, warning, canCancel } = [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id)!;
  return { status, statusLabel, message, warning, canCancel };
}
/** Lancement en échec définitif : les essais échouent, mais le dernier a créé le passage dans Xibo (réponse perdue). */
async function lostLaunch(key: "A" | "B" = "A") {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const screenId = key === "A" ? b.ids.screen1 : b.ids.screen2;
  const { broadcast, job } = await createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds: [screenId], endsAt: new Date(now().getTime() + 6 * HOUR) },
    { data, now: now() },
  );
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  expect(await flashOn(screenId)).toHaveLength(1);
  expect(await openAlerts(broadcast.id)).toEqual([job.id]);
  // Message propre au lancement, différent de celui d'un retrait raté.
  await db().update(jobs).set({ error: EXPRESS_MESSAGES.mediaNotReady }).where(eq(jobs.id, job.id));
  return { id: broadcast.id, launchJob: job.id };
}
/** Le message d'échec retenu pour le commerçant est toujours celui du lancement. */
const launchMessage = async (id: string) =>
  (await jobsOf(id)).filter((j) => j.status === "failed" && j.payload.afterFailure !== true).at(-1)?.error;

const INCOMPLETE = { kind: "stopFailed", canRetryStop: true };
const STOPPED = { kind: "stopped", canRetryStop: false, active: false };

describe("T89 : client désactivé, diffusion « en échec » encore à l'antenne", () => {
  it("jamais « Tout est arrêté » tant qu'elle passe ; l'essai automatique qui réussit y mène", async () => {
    const { id, launchJob } = await lostLaunch();
    const before = await seen(id);
    await removalFails();
    await setActive(false);
    expect(await show()).toMatchObject({ kind: "stopping" });
    await runAll();
    expect(await flashOn(b.ids.screen1)).toHaveLength(1);
    expect(await show()).toMatchObject(INCOMPLETE);
    // Une seule tâche de retrait : le worker n'en ajoute pas une deuxième tout de suite.
    await settle();
    const [, removal, ...others] = await jobsOf(id);
    expect(others).toEqual([]);
    expect(removal!.payload).toMatchObject({ clientState: "inactive", afterFailure: true });
    expect(await openAlerts(id)).toEqual([launchJob, removal!.id]);

    // Essais automatiques ratés : rien ne bouge, ni la fiche, ni les alertes, ni le commerçant.
    for (let i = 0; i < 2; i++) {
      advance(STEP);
      expect(await scheduleExpressCleanups(b.deps)).toBe(1);
      expect(await show()).toMatchObject(INCOMPLETE);
      await settle();
      expect(await show()).toMatchObject(INCOMPLETE);
      expect(await openAlerts(id)).toEqual([launchJob, removal!.id]);
      expect(await seen(id)).toEqual(before);
    }
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
    expect(await retry()).toEqual({ status: "notNeeded" });
    // Toujours « en échec », avec le message et l'alerte du lancement.
    expect(await row(id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(await seen(id)).toMatchObject({ status: "failed", message: EXPRESS_MESSAGES.mediaNotReady, canCancel: false });
    expect(await openAlerts(id)).toEqual([launchJob]);
    expect(await db().select().from(auditLog).where(eq(auditLog.action, "express.cancel"))).toEqual([]);
  });

  it("« Relancer l'arrêt » : retrait redemandé, pas de deuxième alerte s'il échoue, toutes celles des retraits fermées s'il réussit", async () => {
    const { id, launchJob } = await lostLaunch();
    await removalFails();
    // Le retrait habituel a déjà échoué, et ouvert son alerte, AVANT la désactivation.
    await settle();
    const [, first] = await jobsOf(id);
    expect(await openAlerts(id)).toEqual([launchJob, first!.id]);
    await setActive(false);
    await settle();
    expect(await show()).toMatchObject(INCOMPLETE);
    expect(await openAlerts(id)).toEqual([launchJob, first!.id]);
    expect(await retry()).toEqual({ status: "requested", screens: 1, campaigns: 0, express: 1 });
    expect(await show()).toMatchObject({ kind: "stopping" });
    await settle();
    expect(await show()).toMatchObject(INCOMPLETE);
    expect(await openAlerts(id)).toEqual([launchJob, first!.id]);
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    await settle();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
    expect(await openAlerts(id)).toEqual([launchJob]);
    expect(await launchMessage(id)).toBe(EXPRESS_MESSAGES.mediaNotReady);
    advance(3 * STEP);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("alerte du retrait déjà « traitée » : une relance qui échoue en ouvre une nouvelle", async () => {
    const { id, launchJob } = await lostLaunch();
    await removalFails();
    await setActive(false);
    await settle();
    for (const a of await db().select().from(alerts).where(eq(alerts.resolved, false))) await data.alerts.markHandled(b.ctx.admin, a.id);
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    await settle();
    const last = (await jobsOf(id)).at(-1)!;
    expect(last.id).not.toBe(launchJob);
    expect(await openAlerts(id)).toEqual([last.id]);
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await openAlerts(id)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
  });

  it("relance pendant un essai automatique : même tâche, elle reste un retrait après échec (le message du lancement ne change pas)", async () => {
    const { id } = await lostLaunch();
    await removalFails();
    await setActive(false);
    await settle();
    advance(STEP);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    const auto = (await jobsOf(id)).at(-1)!;
    expect(auto).toMatchObject({ status: "pending", payload: { autoRetry: true, afterFailure: true } });
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    const reused = (await jobsOf(id)).at(-1)!;
    expect(reused).toMatchObject({ id: auto.id, attempts: 0, payload: { afterFailure: true, clientState: "inactive" } });
    expect(reused.payload).not.toHaveProperty("autoRetry");
    await settle();
    expect((await jobsOf(id)).at(-1)).toMatchObject({ id: auto.id, status: "failed" });
    expect(await launchMessage(id)).toBe(EXPRESS_MESSAGES.mediaNotReady);
    // L'essai suivant n'efface pas la tâche suivie par la fiche.
    advance(STEP);
    await settle();
    expect(await show()).toMatchObject(INCOMPLETE);
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await show()).toMatchObject(STOPPED);
  });

  it("désactivé juste avant que la tâche du lancement soit notée en échec : elle garde son message, le retrait suit", async () => {
    const { id, launchJob } = await lostLaunch();
    await db().update(jobs).set({ status: "running", finishedAt: null }).where(eq(jobs.id, launchJob));
    await setActive(false);
    const [only, ...others] = await jobsOf(id);
    expect(others).toEqual([]);
    expect(only!.payload).toMatchObject({ clientState: "inactive" });
    expect(only!.payload).not.toHaveProperty("afterFailure");
    await db().update(jobs).set({ status: "failed", finishedAt: now() }).where(eq(jobs.id, launchJob));
    await runAll();
    expect(await show()).toMatchObject(INCOMPLETE);
    await settle();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
    expect(await launchMessage(id)).toBe(EXPRESS_MESSAGES.mediaNotReady);
  });

  it("client réactivé avant la fin du retrait : il se fait quand même, la diffusion reste « en échec » et ne revient pas", async () => {
    const { id, launchJob } = await lostLaunch();
    await removalFails();
    await setActive(false);
    await settle();
    await setActive(true);
    const count = (await jobsOf(id)).length;
    await settle();
    expect(await jobsOf(id)).toHaveLength(count);
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect((await row(id)).status).toBe("failed");
    expect(await seen(id)).toMatchObject({ status: "failed", message: EXPRESS_MESSAGES.mediaNotReady });
    expect(await openAlerts(id)).toEqual([launchJob]);
    // Désactivé de nouveau : retrait déjà réussi, rien à redemander.
    const total = (await jobsOf(id)).length;
    await setActive(false);
    await settle();
    expect(await jobsOf(id)).toHaveLength(total);
    expect(await show()).toMatchObject(STOPPED);
  });

  it("deux clients : seule la diffusion du client désactivé est touchée", async () => {
    const [mine, theirs] = [await lostLaunch("A"), await lostLaunch("B")];
    const before = await jobsOf(theirs.id);
    await setActive(false);
    await runAll();
    expect(await flashOn(b.ids.screen1)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
    expect((await jobsOf(mine.id)).at(-1)).toMatchObject({ clientId: b.ids.A, status: "succeeded" });
    expect(await jobsOf(theirs.id)).toEqual(before);
    expect(await flashOn(b.ids.screen2)).toHaveLength(1);
    expect(await openAlerts(theirs.id)).toEqual([theirs.launchJob]);
  });

  it("suivie seulement si elle peut encore passer : dernière tâche pas réussie ou passage enregistré, et fin à venir", async () => {
    const at = now().getTime();
    const cases: { name: string; followed: boolean; statuses: ("failed" | "pending" | "waiting" | "succeeded")[]; eventId?: number; ended?: boolean; foreign?: boolean }[] = [
      { name: "lancement seul", followed: true, statuses: ["failed"] },
      { name: "retrait raté", followed: true, statuses: ["failed", "failed"] },
      { name: "retrait à faire", followed: true, statuses: ["failed", "pending"] },
      { name: "retrait qui attend", followed: true, statuses: ["failed", "waiting"] },
      { name: "passage encore enregistré", followed: true, statuses: ["failed", "succeeded"], eventId: 41 },
      { name: "retrait réussi", followed: false, statuses: ["failed", "succeeded"] },
      { name: "retrait réussi, puis tâche trompeuse d'un autre client", followed: false, statuses: ["failed", "succeeded"], foreign: true },
      { name: "fin passée, retrait raté", followed: false, statuses: ["failed", "failed"], ended: true },
      { name: "fin passée, passage enregistré", followed: false, statuses: ["failed"], eventId: 42, ended: true },
    ];
    const ids = new Map<string, string>();
    for (const [i, c] of cases.entries()) {
      const [e] = await db()
        .insert(expressBroadcasts)
        .values({ clientId: b.ids.A, mediaId: visuel.A, status: "failed", startsAt: new Date(at - 2 * HOUR), endsAt: new Date(c.ended ? at - i - 1 : at + HOUR), xiboEventId: c.eventId ?? null })
        .returning();
      ids.set(c.name, e!.id);
      await db().insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: b.ids.screen1 });
      await db().insert(jobs).values([
        ...c.statuses.map((status, n) => ({
          type: "sync_express" as const,
          clientId: b.ids.A,
          status,
          payload: { broadcastId: e!.id, ...(n > 0 ? { afterFailure: true } : {}) },
          createdAt: new Date(at - HOUR + n * MIN),
        })),
        ...(c.foreign ? [{ type: "sync_express" as const, clientId: b.ids.B, status: "failed" as const, payload: { broadcastId: e!.id }, createdAt: new Date(at - MIN) }] : []),
      ]);
    }
    await setActive(false);
    for (const c of cases) {
      const tracked = (await jobsOf(ids.get(c.name)!)).filter((j) => j.payload.clientState === "inactive");
      expect(tracked, c.name).toHaveLength(c.followed ? 1 : 0);
      expect((await row(ids.get(c.name)!)).status, c.name).toBe("failed");
    }
  });
});

describe("T89 : dernière tâche de chaque campagne, lue en une fois", () => {
  it("suivie seulement si la dernière tâche de SON client n'a pas réussi (date, puis identifiant)", async () => {
    const at = now().getTime();
    type Row = [status: "failed" | "pending" | "waiting" | "running" | "succeeded", minute: number, id?: string, clientId?: "B"];
    const cases: { name: string; followed: boolean; rows: Row[] }[] = [
      { name: "aucune tâche", followed: false, rows: [] },
      { name: "réussie", followed: false, rows: [["succeeded", 1]] },
      { name: "ratée puis réussie", followed: false, rows: [["failed", 1], ["succeeded", 2]] },
      { name: "réussie puis ratée", followed: true, rows: [["failed", 2], ["succeeded", 1]] },
      { name: "à faire", followed: true, rows: [["succeeded", 1], ["pending", 2]] },
      { name: "en attente", followed: true, rows: [["succeeded", 1], ["waiting", 2]] },
      { name: "en cours", followed: true, rows: [["succeeded", 1], ["running", 2]] },
      { name: "même date, dernier identifiant raté", followed: true, rows: [["failed", 1, "t89-1-b"], ["succeeded", 1, "t89-1-a"]] },
      { name: "même date, dernier identifiant réussi", followed: false, rows: [["succeeded", 1, "t89-2-b"], ["failed", 1, "t89-2-a"]] },
      { name: "seulement une tâche ratée d'un autre client", followed: false, rows: [["failed", 1, undefined, "B"]] },
      { name: "réussie, puis ratée d'un autre client", followed: false, rows: [["succeeded", 1], ["failed", 2, undefined, "B"]] },
      { name: "ratée, puis réussie d'un autre client", followed: true, rows: [["failed", 1], ["succeeded", 2, undefined, "B"]] },
    ];
    const day = new Date(at).toISOString().slice(0, 10);
    const ids = new Map<string, string>();
    for (const c of cases) {
      const [row] = await db()
        .insert(campaigns)
        .values({ clientId: b.ids.A, name: c.name, status: "paused", frequency: "daily", allDay: true, startDate: day, mode: "replace" })
        .returning();
      ids.set(c.name, row!.id);
      if (c.rows.length > 0) {
        await db().insert(jobs).values(
          c.rows.map(([status, minute, id, client]) => ({
            ...(id ? { id } : {}),
            type: "sync_campaign" as const,
            clientId: client === "B" ? b.ids.B : b.ids.A,
            status,
            payload: { campaignId: row!.id },
            createdAt: new Date(at - HOUR + minute * MIN),
          })),
        );
      }
    }
    // Tâche sans campagne lisible : sans effet sur les autres.
    await db().insert(jobs).values({ type: "sync_campaign", clientId: b.ids.A, status: "failed", payload: {}, createdAt: new Date(at) });
    await setActive(false);
    const tracked = await db()
      .select({ campaignId: sql<string>`${jobs.payload} ->> 'campaignId'` })
      .from(jobs)
      .where(and(eq(jobs.type, "sync_campaign"), inArray(sql`${jobs.payload} ->> 'clientState'`, ["inactive"])));
    const names = new Map([...ids].map(([name, id]) => [id, name]));
    expect(tracked.map((t) => names.get(t.campaignId)).toSorted()).toEqual(cases.filter((c) => c.followed).map((c) => c.name).toSorted());
  });
});
