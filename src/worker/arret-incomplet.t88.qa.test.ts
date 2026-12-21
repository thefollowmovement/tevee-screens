// QA T88 : fiche d'un client désactivé. Suppression de campagne et arrêt qui se
// croisent (rien ne ressuscite), double clic, essai automatique déjà actif,
// jeton expiré, tâches trompeuses d'un autre client, réactivation inchangée, et
// suites d'actions tirées au sort (graine fixe) : la fiche ne dit JAMAIS « Tout
// est arrêté » s'il reste un passage du client dans Xibo.
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign } from "@/server/campaigns/service";
import { campaigns, campaignXiboEvents, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const ACTIVE = ["pending", "running", "waiting"] as const;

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

const down = (path: string) => b.mock.control({ type: "http", method: "DELETE", path, status: 500, times: 1_000_000 });
const show = (clientId = b.ids.A) =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active: false }, now(), { data, locale: "fr" }).then((r) => r.view);
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
/** Change l'état du client ; rend le nombre de tâches suivies demandées par ce changement, par objet. */
async function setActive(active: boolean, clientId = b.ids.A) {
  await setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
  const rows = (await db().select().from(jobs).where(eq(jobs.clientId, clientId))).filter((j) => typeof j.payload.clientStateAt === "string");
  const last = rows.map((j) => String(j.payload.clientStateAt)).toSorted().at(-1);
  const count = (type: string) => rows.filter((j) => j.type === type && j.payload.clientStateAt === last).length;
  return { screens: count("prepare_screen"), campaigns: count("sync_campaign"), express: count("sync_express") };
}
async function eventsOf(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.some((g) => groups.includes(g)));
}
const eventsOfA = () => eventsOf(b.ids.screen1, b.ids.screen3);
const day = (d: number) => new Date(now().getTime() + d * DAY).toISOString().slice(0, 10);
async function campaign(name: string, key: "A" | "B" = "A") {
  const { campaign: c } = await createCampaign(
    key === "A" ? b.ctx.a : b.ctx.b,
    {
      name,
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: day(-1),
      endDate: day(30),
      mode: "replace",
      mediaIds: [visuel[key]],
      screenIds: [key === "A" ? b.ids.screen1 : b.ids.screen2],
    },
    { data, now: now() },
  );
  await runAll();
  const [event] = await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, c.id));
  return { id: c.id, eventId: event!.xiboEventId };
}
async function launch(screenId = b.ids.screen3) {
  const { broadcast } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: visuel.A, screenIds: [screenId], endsAt: new Date(now().getTime() + 3 * HOUR) },
    { data, now: now() },
  );
  await runAll();
  const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
  return { id: broadcast.id, eventId: row!.xiboEventId! };
}
const campaignJobs = async (id: string) =>
  (await db().select().from(jobs).where(eq(jobs.type, "sync_campaign")).orderBy(asc(jobs.createdAt), asc(jobs.id))).filter(
    (j) => j.payload.campaignId === id,
  );
const exists = async (id: string) => (await db().select().from(campaigns).where(eq(campaigns.id, id))).length === 1;

describe("QA T88 : suppression de campagne et arrêt du client", () => {
  it("client désactivé pendant que la suppression attend : une seule tâche, campagne supprimée, elle ne revient pas à la réactivation", async () => {
    const c = await campaign("Midi");
    await deleteCampaign(b.ctx.a, c.id, { data });
    expect(await setActive(false)).toMatchObject({ campaigns: 1 });
    const active = (await campaignJobs(c.id)).filter((j) => (ACTIVE as readonly string[]).includes(j.status));
    expect(active).toHaveLength(1);
    expect(await show()).toMatchObject({ kind: "stopping", canRetryStop: false });
    await settle();
    expect(await exists(c.id)).toBe(false);
    expect(await eventsOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });

    await setActive(true);
    await settle();
    expect(b.mock.state.events.has(c.eventId)).toBe(false);
    expect((await eventsOf(b.ids.screen1)).filter((e) => e.eventTypeId === 5)).toEqual([]);
    expect(await exists(c.id)).toBe(false);
  });

  it("client désactivé PENDANT l'exécution de la suppression : la tâche finit, rien ne ressuscite, la fiche finit « Tout est arrêté »", async () => {
    const c = await campaign("Midi");
    await deleteCampaign(b.ctx.a, c.id, { data });
    let clicked = false;
    const original = b.deps.xibo.deleteScheduleEvent.bind(b.deps.xibo);
    b.deps.xibo.deleteScheduleEvent = async (id: number) => {
      if (!clicked) {
        clicked = true;
        await setActive(false);
      }
      return original(id);
    };
    await settle();
    expect(clicked).toBe(true);
    expect(await exists(c.id)).toBe(false);
    expect(await eventsOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect((await campaignJobs(c.id)).every((j) => j.status === "succeeded")).toBe(true);
  });

  it("double clic sur « Relancer l'arrêt » : une seule demande, une seule tâche pour la campagne en suppression", async () => {
    const c = await campaign("Midi");
    down(`/api/schedule/${c.eventId}`);
    await deleteCampaign(b.ctx.a, c.id, { data });
    await setActive(false);
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    const before = (await campaignJobs(c.id)).length;
    const results = await Promise.all([retry(), retry(), retry()]);
    expect(results.map((r) => r.status).toSorted()).toEqual(["requested", "running", "running"]);
    expect(await campaignJobs(c.id)).toHaveLength(before + 1);
    b.mock.clearFaults();
    await settle();
    expect(await exists(c.id)).toBe(false);
    expect(await show()).toMatchObject({ kind: "stopped" });
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("réactivation : une suppression ratée n'est pas redemandée et la campagne ne redevient jamais active", async () => {
    const c = await campaign("Midi");
    down(`/api/schedule/${c.eventId}`);
    await deleteCampaign(b.ctx.a, c.id, { data });
    await setActive(false);
    await settle();
    const before = (await campaignJobs(c.id)).length;
    expect(await setActive(true)).toMatchObject({ campaigns: 0, express: 0, screens: 2 });
    await settle();
    expect(await campaignJobs(c.id)).toHaveLength(before);
    const [row] = await db().select().from(campaigns).where(eq(campaigns.id, c.id));
    expect(row!.deletingAt).not.toBeNull();
    // Nouvelle désactivation, Xibo revenu : cette fois elle part.
    b.mock.clearFaults();
    expect(await setActive(false)).toMatchObject({ campaigns: 1 });
    await settle();
    expect(await exists(c.id)).toBe(false);
    expect(await eventsOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
  });

  it("jeton Xibo expiré au moment de la relance : renouvelé, l'arrêt aboutit", async () => {
    const c = await campaign("Midi");
    down(`/api/schedule/${c.eventId}`);
    await deleteCampaign(b.ctx.a, c.id, { data });
    await setActive(false);
    await settle();
    b.mock.clearFaults();
    b.mock.control({ type: "expireTokens" });
    expect(await retry()).toMatchObject({ status: "requested" });
    await settle();
    expect(await eventsOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
  });

  it("dernière tâche jugée client par client : une tâche d'un autre client sur le même identifiant ne cache ni n'ajoute rien", async () => {
    const mine = await campaign("Midi");
    const theirs = await campaign("Goûter", "B");
    down(`/api/schedule/${mine.eventId}`);
    await pauseCampaign(b.ctx.a, mine.id, { data });
    await runAll();
    await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, mine.id));
    b.mock.clearFaults();
    await pauseCampaign(b.ctx.b, theirs.id, { data });
    await runAll();
    // Plus récentes et trompeuses : B « réussit » la campagne de A, A « rate » celle de B.
    const later = new Date(now().getTime() + 1_000);
    await db().insert(jobs).values([
      { type: "sync_campaign", clientId: b.ids.B, status: "succeeded", payload: { campaignId: mine.id }, createdAt: later, finishedAt: later },
      { type: "sync_campaign", clientId: b.ids.A, status: "failed", payload: { campaignId: theirs.id }, createdAt: later, finishedAt: later },
    ]);
    advance(2_000);
    expect(await setActive(false, b.ids.B)).toMatchObject({ screens: 1, campaigns: 0, express: 0 });
    expect(await setActive(false)).toMatchObject({ screens: 2, campaigns: 1, express: 0 });
    await settle();
    expect(b.mock.state.events.has(mine.eventId)).toBe(false);
    expect(await exists(theirs.id)).toBe(true);
  });
});

describe("QA T88 : diffusion express arrêtée dont le retrait n'a pas réussi", () => {
  it("relance pendant un essai automatique déjà prévu : même tâche, redevenue une demande normale et suivie par la fiche", async () => {
    const e = await launch();
    down(`/api/schedule/${e.eventId}`);
    await setActive(false);
    await settle();
    await db().update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, e.id));
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    // La fiche ne dit pas « Tout est arrêté » pendant l'essai.
    expect((await show())!.kind).not.toBe("stopped");
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    const active = await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "sync_express"), inArray(jobs.status, [...ACTIVE])));
    expect(active).toHaveLength(1);
    expect(active[0]!.payload).toMatchObject({ broadcastId: e.id, clientState: "inactive" });
    expect(active[0]!.payload).not.toHaveProperty("autoRetry");
    expect(await show()).toMatchObject({ kind: "stopping" });
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    b.mock.clearFaults();
    expect(await retry()).toMatchObject({ status: "requested", express: 1 });
    await settle();
    expect(await eventsOfA()).toEqual([]);
    expect(await show()).toMatchObject({ kind: "stopped" });
  });

  it("diffusion arrêtée par le commerçant, retrait raté AVANT la désactivation : suivie ; retrait réussi : pas redemandée", async () => {
    const [bad, good] = [await launch(b.ids.screen1), await launch(b.ids.screen3)];
    down(`/api/schedule/${bad.eventId}`);
    for (const e of [bad, good]) await cancelExpressBroadcast(b.ctx.a, e.id, { data, now: now() });
    await runAll();
    await db().update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, bad.id));
    expect(await setActive(false)).toMatchObject({ express: 1 });
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    expect((await eventsOfA()).map((x) => x.eventId)).toEqual([bad.eventId]);
  });
});

describe("QA T88 : suites d'actions tirées au sort", () => {
  /** Générateur à graine (mulberry32) : même suite à chaque lancement. */
  const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const SEEDS = [1, 2, 3];

  it.each(SEEDS)("graine %i : jamais « Tout est arrêté » avec un passage du client dans Xibo, et tout finit arrêté", async (seed) => {
    const rnd = random(seed);
    const pick = <T>(items: T[]): T | undefined => items[Math.floor(rnd() * items.length)];
    const ids: string[] = [];
    const express: string[] = [];
    const log: string[] = [];
    let active = true;
    const check = async () => {
      if (active) return;
      const view = await show();
      const left = await eventsOfA();
      if (view?.kind === "stopped") expect(left.map((e) => e.eventId), log.join(" > ")).toEqual([]);
    };
    // Contenu créé sans panne (la réponse perdue au lancement est la limite connue, T89).
    for (const name of ["Matin", "Midi", "Soir"]) ids.push((await campaign(name)).id);
    for (const s of [b.ids.screen1, b.ids.screen3]) express.push((await launch(s)).id);
    const neutral = (e: unknown) => {
      // Refus normal de l'application (déjà supprimée, plus à arrêter) ; toute autre erreur est un vrai problème.
      if (!(e instanceof Error) || !/NotFound|Validation|Conflict|Denied/.test(e.name + e.constructor.name)) throw e;
    };
    const actions: [string, () => Promise<unknown>][] = [
      ["panne", async () => down(`/api/schedule/${pick([...b.mock.state.events.keys()]) ?? 0}`)],
      ["panne totale", async () => down("/api/schedule/*")],
      ["Xibo revenu", async () => b.mock.clearFaults()],
      ["pause", async () => pauseCampaign(b.ctx.admin, pick(ids)!, { data })],
      ["suppression", async () => deleteCampaign(b.ctx.admin, pick(ids)!, { data })],
      ["arrêt express", async () => cancelExpressBroadcast(b.ctx.admin, pick(express)!, { data, now: now() })],
      ["passage oublié", async () => {
        // Seulement si le retrait vient d'échouer : c'est le cas « réponse perdue ».
        const [last] = await db().select().from(jobs).where(eq(jobs.type, "sync_campaign")).orderBy(desc(jobs.createdAt), desc(jobs.id)).limit(1);
        if (last?.status === "failed") await db().delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, String(last.payload.campaignId)));
      }],
      ["désactivation", async () => { await setActive(false); active = false; }],
      ["relance", async () => { if (!active) await retry(); }],
      ["worker", settle],
      ["worker", runAll],
      ["10 min", async () => { advance(EXPRESS_RETRY_DELAY_MS + 1_000); await settle(); }],
    ];
    for (let i = 0; i < 25; i++) {
      const [name, act] = pick(actions)!;
      log.push(name);
      advance(1_000);
      await act().catch(neutral);
      await check();
    }
    if (active) await setActive(false);
    active = false;
    await settle();
    await check();
    b.mock.clearFaults();
    for (let i = 0; i < 3 && (await show())!.kind !== "stopped"; i++) {
      advance(EXPRESS_RETRY_DELAY_MS + 1_000);
      await retry();
      await settle();
      await check();
    }
    expect(await show(), log.join(" > ")).toMatchObject({ kind: "stopped" });
    expect(await eventsOfA(), log.join(" > ")).toEqual([]);
  });
});
