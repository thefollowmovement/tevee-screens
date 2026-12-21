// QA T89 : diffusion express « en échec » (réponse perdue au lancement) et arrêt
// du client. Relance pendant qu'un essai automatique s'exécute, relances
// répétées et double clic, jeton expiré, Xibo lent, tâches à la même date,
// diffusion à venir, fin qui passe, réactivation avec une nouvelle diffusion,
// restaurant voisin, et suites d'actions tirées au sort (graine fixe) : la fiche ne dit
// JAMAIS « Tout est arrêté » s'il reste un passage du client dans Xibo, et le
// commerçant garde toujours le message du lancement.
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast, ExpressFormError } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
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
const jobsOf = (id: string) =>
  db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`)).orderBy(jobs.createdAt, jobs.id);
const openAlerts = async (id: string) =>
  (await db().select().from(alerts).where(eq(alerts.resolved, false)).orderBy(alerts.createdAt, alerts.id)).filter((a) => a.details?.broadcastId === id);
/** Diffusions express (événements prioritaires) sur ces écrans dans le Xibo simulé. */
async function flashOn(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
const flashOfA = () => flashOn(b.ids.screen1, b.ids.screen3);
const down = (path = "/api/schedule/*") => b.mock.control({ type: "http", method: "DELETE", path, status: 500, times: 1_000_000 });
/** Xibo refuse de retirer les diffusions express présentes (la liste habituelle des écrans, elle, se retire). */
async function flashDown() {
  for (const e of [...(await flashOfA()), ...(await flashOn(b.ids.screen2))]) down(`/api/schedule/${e.eventId}`);
}
const show = (clientId = b.ids.A) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active: false }, now(), { data, locale: "fr" }).then((r) => r.view);
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
async function seen(id: string, key: "a" | "b" = "a") {
  const all = await expressOverview(b.ctx[key], { data, now: now(), locale: "fr" });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id)!;
}
const launch = (key: "A" | "B" = "A", screenIds = [key === "A" ? b.ids.screen1 : b.ids.screen2], hours = 6) =>
  createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds, endsAt: new Date(now().getTime() + hours * HOUR) },
    { data, now: now() },
  );
/** Lancement en échec définitif dont le dernier essai a créé le passage (réponse perdue). */
async function lostLaunch(key: "A" | "B" = "A", screenIds?: string[], hours?: number) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast, job } = await launch(key, screenIds, hours);
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  await db().update(jobs).set({ error: LAUNCH_ERROR }).where(eq(jobs.id, job.id));
  return { id: broadcast.id, launchJob: job.id };
}
/** Alertes ouvertes d'un retrait (pas celle du lancement). */
const removalAlerts = async (e: { id: string; launchJob: string }) => (await openAlerts(e.id)).filter((a) => a.targetId !== e.launchJob);
const launchAlerts = async (e: { id: string; launchJob: string }) => (await openAlerts(e.id)).filter((a) => a.targetId === e.launchJob);
/** Exécute `act` une fois, pendant que le worker retire un passage dans Xibo. */
function duringRemoval(act: () => Promise<unknown>) {
  let done = false;
  const original = b.deps.xibo.deleteScheduleEvent.bind(b.deps.xibo);
  b.deps.xibo.deleteScheduleEvent = async (id: number) => {
    if (!done) {
      done = true;
      await act();
    }
    return original(id);
  };
  return () => done;
}

describe("QA T89 : relance pendant qu'un essai automatique s'exécute", () => {
  it.each([true, false])("retrait qui réussit : %s ; la fiche dit vrai, une seule alerte, message du lancement gardé", async (ok) => {
    const e = await lostLaunch();
    await flashDown();
    await setActive(false);
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    expect(await removalAlerts(e)).toHaveLength(1);
    if (ok) b.mock.clearFaults();
    advance(STEP);
    let answer: unknown;
    const clicked = duringRemoval(async () => (answer = await retry()));
    await settle();
    expect(clicked()).toBe(true);
    expect(answer).toMatchObject({ status: "requested", express: 1 });
    expect(await launchAlerts(e)).toHaveLength(1);
    if (ok) {
      expect(await flashOfA()).toEqual([]);
      expect(await show()).toMatchObject({ kind: "stopped" });
      expect(await removalAlerts(e)).toEqual([]);
    } else {
      expect(await flashOfA()).toHaveLength(1);
      expect(await show()).toMatchObject({ kind: "stopFailed", canRetryStop: true });
      expect(await removalAlerts(e)).toHaveLength(1);
      // Toujours réessayé tout seul ensuite.
      b.mock.clearFaults();
      advance(STEP);
      await settle();
      expect(await flashOfA()).toEqual([]);
      expect(await show()).toMatchObject({ kind: "stopped" });
      expect(await removalAlerts(e)).toEqual([]);
    }
    expect(await row(e.id)).toMatchObject({ status: "failed", xiboEventId: null });
    advance(7 * HOUR);
    expect(await seen(e.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
  });
});

describe("QA T89 : relances répétées", () => {
  it("triple clic : une seule demande ; huit relances ratées : une seule alerte de retrait, puis zéro quand Xibo revient", async () => {
    const e = await lostLaunch();
    await flashDown();
    await setActive(false);
    await settle();
    const before = (await jobsOf(e.id)).length;
    const results = await Promise.all([retry(), retry(), retry()]);
    expect(results.map((r) => r.status).toSorted()).toEqual(["requested", "running", "running"]);
    expect(await jobsOf(e.id)).toHaveLength(before + 1);
    await settle();
    for (let i = 0; i < 8; i++) {
      advance(i % 2 === 0 ? 1_000 : STEP);
      expect(await retry()).toMatchObject({ status: "requested", express: 1 });
      expect(await seen(e.id)).toMatchObject({ canCancel: false });
      await settle();
      expect(await show()).toMatchObject({ kind: "stopFailed" });
      expect(await removalAlerts(e)).toHaveLength(1);
      expect(await launchAlerts(e)).toHaveLength(1);
    }
    b.mock.clearFaults();
    b.mock.control({ type: "expireTokens" });
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    await settle();
    expect(await flashOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await removalAlerts(e)).toEqual([]);
    expect(await launchAlerts(e)).toHaveLength(1);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("Xibo lent (réponse au-delà du délai) et retrait appliqué quand même : jamais « Tout est arrêté » avant la preuve", async () => {
    const e = await lostLaunch();
    b.mock.control({ type: "http", method: "DELETE", path: "/api/schedule/*", status: 500, delayMs: 1_300, times: 1_000_000 });
    await setActive(false);
    await runAll();
    expect(await flashOfA()).toHaveLength(1);
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    b.mock.clearFaults();
    b.mock.control({ type: "http", method: "DELETE", path: "/api/schedule/*", status: 500, afterHandler: true, times: 1 });
    expect(await retry()).toMatchObject({ status: "requested" });
    await settle();
    expect(await flashOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect((await row(e.id)).status).toBe("failed");
  }, 30_000);
});

describe("QA T89 : dates", () => {
  it("tâches créées à la même date : la fiche, la relance et l'essai automatique désignent la même dernière tâche", async () => {
    const at = new Date(now().getTime() - HOUR);
    const make = async (rows: { id: string; status: "failed" | "succeeded" }[]) => {
      const [e] = await db()
        .insert(expressBroadcasts)
        .values({ clientId: b.ids.A, mediaId: visuel.A, status: "failed", startsAt: at, endsAt: new Date(now().getTime() + HOUR) })
        .returning();
      await db().insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: b.ids.screen1 });
      await db().insert(jobs).values(
        rows.map((r, i) => ({
          id: r.id,
          type: "sync_express" as const,
          clientId: b.ids.A,
          status: r.status,
          createdAt: at,
          finishedAt: at,
          payload: { broadcastId: e!.id, ...(i > 0 ? { afterFailure: true } : {}) },
        })),
      );
      return e!.id;
    };
    const failedLast = await make([{ id: "qa89-a-2", status: "failed" }, { id: "qa89-a-1", status: "succeeded" }]);
    const doneLast = await make([{ id: "qa89-b-1", status: "failed" }, { id: "qa89-b-2", status: "succeeded" }]);
    await setActive(false);
    expect(await jobsOf(failedLast)).toHaveLength(3);
    expect(await jobsOf(doneLast)).toHaveLength(2);
    await settle();
    expect(await show()).toMatchObject({ kind: "stopped" });
    advance(STEP);
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
  });

  it("fin exactement maintenant : pas suivie ; une milliseconde après : suivie", async () => {
    // Heure figée : la garde reçoit `now`, le test ne dépend pas de la vitesse de la machine.
    const at = now();
    const ids: string[] = [];
    for (const ms of [0, 1]) {
      const [e] = await db()
        .insert(expressBroadcasts)
        .values({ clientId: b.ids.A, mediaId: visuel.A, status: "failed", startsAt: new Date(at.getTime() - HOUR), endsAt: new Date(at.getTime() + ms), xiboEventId: 900_000 + ms })
        .returning();
      ids.push(e!.id);
    }
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: at });
    expect(await jobsOf(ids[0]!)).toHaveLength(0);
    expect(await jobsOf(ids[1]!)).toHaveLength(1);
  });

  it("la fin passe pendant un « Arrêt incomplet » : le worker retire quand même, la fiche finit « Tout est arrêté »", async () => {
    const e = await lostLaunch("A", undefined, 1);
    await flashDown();
    await setActive(false);
    await settle();
    advance(2 * HOUR);
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    expect(await seen(e.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await removalAlerts(e)).toEqual([]);
  });
});

describe("QA T89 : réactivation, plusieurs écrans, second client", () => {
  it("réactivé pendant l'arrêt incomplet, puis nouvelle diffusion réussie : le vieux retrait n'enlève que l'ancienne", async () => {
    const old = await lostLaunch();
    await flashDown();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    const before = new Set((await flashOfA()).map((x) => x.eventId));
    expect(before.size).toBe(1);
    const { broadcast } = await launch("A", [b.ids.screen3]);
    await runAll();
    const fresh = (await row(broadcast.id)).xiboEventId;
    expect(await seen(broadcast.id)).toMatchObject({ status: "live" });
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect((await flashOfA()).map((x) => x.eventId)).toEqual([fresh]);
    expect(await row(broadcast.id)).toMatchObject({ status: "active", xiboEventId: fresh });
    expect((await row(old.id)).status).toBe("failed");
    expect(await removalAlerts(old)).toEqual([]);
    expect(await launchAlerts(old)).toHaveLength(1);
  });

  it("deux clients désactivés, un seul relancé : tâches, alertes et passages de l'autre inchangés", async () => {
    const [mine, theirs] = [await lostLaunch("A"), await lostLaunch("B")];
    await flashDown();
    await setActive(false);
    await setActive(false, b.ids.B);
    await settle();
    const before = { jobs: await jobsOf(theirs.id), alerts: await openAlerts(theirs.id), view: await show(b.ids.B) };
    expect(before.view).toMatchObject({ kind: "stopFailed" });
    expect(before.alerts).toHaveLength(2);
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    await runAll();
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await removalAlerts(mine)).toEqual([]);
    expect(await jobsOf(theirs.id)).toEqual(before.jobs);
    expect(await openAlerts(theirs.id)).toEqual(before.alerts);
    expect(await show(b.ids.B)).toEqual(before.view);
    expect(await flashOn(b.ids.screen2)).toHaveLength(1);
    // Le commerçant A ne peut ni voir ni arrêter celle de B.
    expect(await seen(theirs.id)).toBeUndefined();
    await expect(cancelExpressBroadcast(b.ctx.a, theirs.id, { data, now: now() })).rejects.toThrow();
  });
});

describe("QA T89 : suites d'actions tirées au sort", () => {
  /** Générateur à graine (mulberry32) : même suite à chaque lancement. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const SEEDS = (process.env.QA_T89_GRAINES ?? "1,2,3,4").split(",").map(Number);

  it.each(SEEDS)("graine %i : la fiche ne ment jamais, une alerte de retrait au plus, message du lancement gardé", async (seed) => {
    const rnd = random(seed);
    const pick = <T>(items: T[]): T => items[Math.floor(rnd() * items.length)]!;
    const log: string[] = [];
    const lost: { id: string; launchJob: string }[] = [];
    let active = true;
    const theirs = await lostLaunch("B");
    const theirJobs = await jobsOf(theirs.id);
    await runAll();
    const check = async () => {
      const trace = `graine ${seed} : ${log.join(" > ")}`;
      if (!active && (await show()).kind === "stopped") expect((await flashOfA()).map((x) => x.eventId), trace).toEqual([]);
      for (const e of lost) {
        expect((await row(e.id)).status, trace).toBe("failed");
        expect((await removalAlerts(e)).length, trace).toBeLessThanOrEqual(1);
        expect(await launchAlerts(e), trace).toHaveLength(1);
        const kept = (await jobsOf(e.id)).filter((j) => j.status === "failed" && j.payload.afterFailure !== true).at(-1);
        expect(kept, trace).toMatchObject({ id: e.launchJob, error: LAUNCH_ERROR });
      }
      expect((await jobsOf(theirs.id)).slice(0, theirJobs.length).map((j) => j.payload.clientState), trace).toEqual(theirJobs.map(() => undefined));
    };
    const tryLaunch = async (screenIds: string[]) => {
      if (!active || lost.length >= 4) return;
      // Pannes en attente retirées : les trois essais du lancement doivent tomber sur celles de `lostLaunch`.
      b.mock.clearFaults();
      try {
        lost.push(await lostLaunch("A", screenIds));
      } catch (error) {
        // Refus normal : préparation de l'écran ratée ou pas finie après une réactivation.
        if (!(error instanceof ExpressFormError)) throw error;
        b.mock.clearFaults();
      }
    };
    const actions: [string, () => Promise<unknown>][] = [
      ["lancement perdu", () => tryLaunch([pick([b.ids.screen1, b.ids.screen3])])],
      ["lancement perdu, deux écrans", () => tryLaunch([b.ids.screen1, b.ids.screen3])],
      ["express bloquées", flashDown],
      ["retraits en panne", async () => down()],
      ["lectures en panne", async () => b.mock.control({ type: "http", method: "GET", path: "/api/schedule", status: 500, times: 2 })],
      ["jeton expiré", async () => b.mock.control({ type: "expireTokens" })],
      ["Xibo revenu", async () => b.mock.clearFaults()],
      ["désactivation", async () => { if (active) await setActive(false); active = false; }],
      ["réactivation", async () => { if (!active && rnd() < 0.5) { await setActive(true); active = true; } }],
      ["relance", async () => { if (!active) await retry(); }],
      ["relance pendant l'exécution", async () => { duringRemoval(async () => { if (!active) await retry(); }); await settle(); }],
      ["worker, une tâche", async () => runNextJob(b.deps, JOB_HANDLERS)],
      ["worker", settle],
      ["10 min", async () => { advance(STEP); await settle(); }],
      ["10 min, tâches prévues", async () => { advance(STEP); await scheduleExpressCleanups(b.deps); }],
    ];
    lost.push(await lostLaunch());
    for (let i = 0; i < 25; i++) {
      const [name, act] = pick(actions);
      log.push(name);
      advance(1_000);
      await act();
      await check();
    }
    if (active) await setActive(false);
    active = false;
    b.mock.clearFaults();
    await settle();
    await check();
    for (let i = 0; i < 3 && (await show()).kind !== "stopped"; i++) {
      advance(STEP);
      await retry();
      await settle();
      await check();
    }
    const trace = `graine ${seed} : ${log.join(" > ")}`;
    expect(await show(), trace).toMatchObject({ kind: "stopped" });
    expect(await flashOfA(), trace).toEqual([]);
    for (const e of lost) expect(await removalAlerts(e), trace).toEqual([]);
  }, 60_000);
});
