// T58a : fiche d'un client désactivé (équipe Tevee). Une diffusion express ou
// une campagne dont l'arrêt avait raté, retirée de Xibo ENSUITE (essai
// automatique de T53, suppression), ne laisse plus « Arrêt incomplet » ; tant
// qu'une chose reste dans Xibo, la fiche le dit. Xibo simulé, aucune date fixe.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign } from "@/server/campaigns/service";
import { campaignXiboEvents, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

let b: Bench;
let data: DataAccess;
let offset = 0;
/** Visuel prêt de chaque client. */
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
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
  b = await createBench({ jobRetryBaseMs: 0 });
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
    visuel[key] = (
      await db().insert(media).values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id }).returning()
    )[0]!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const down = (path: string) => b.mock.control({ type: "http", method: path === "/api/*" ? undefined : "DELETE", path, status: 500, times: 1_000_000 });
const show = (clientId = b.ids.A, locale: "fr" | "en" = "fr") =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: clientId, active: false }, now(), { data, locale }).then((r) => r.view);
const retry = () => retryClientStop(b.ctx.admin, b.ids.A, { data, now: now() });
const eventsOf = async (screenId: string) => {
  const group = (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
};
async function launch(ctx = b.ctx.a, screenId = b.ids.screen1, mediaId = visuel.A) {
  const { broadcast } = await createExpressBroadcast(ctx, { mediaId, screenIds: [screenId], endsAt: new Date(now().getTime() + HOUR) }, { data, now: now() });
  await runAll();
  const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id));
  return { id: broadcast.id, eventId: row!.xiboEventId! };
}
async function campaign(name: string) {
  const day = (d: number) => new Date(now().getTime() + d * DAY).toISOString().slice(0, 10);
  const { campaign: c } = await createCampaign(
    b.ctx.a,
    { name, frequency: "daily", allDay: true, startTime: null, endTime: null, startDate: day(-1), endDate: day(30), mode: "replace", mediaIds: [visuel.A], screenIds: [b.ids.screen1] },
    { data, now: now() },
  );
  await runAll();
  const [event] = await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, c.id));
  return { id: c.id, eventId: event!.xiboEventId };
}
async function deactivate(clientId = b.ids.A) {
  await setClientActive(b.ctx.admin, clientId, false, { data, now: now() });
  await settle();
}
const INCOMPLETE = { kind: "stopFailed", canRetryStop: true };
const STOPPED = { kind: "stopped", canRetryStop: false, active: false };

describe("T58a : « Arrêt incomplet » d'un client désactivé", () => {
  it("diffusion express retirée par l'essai automatique : « Arrêt incomplet » jusque-là, puis « Tout est arrêté » (FR, EN), même une fois les écrans partis", async () => {
    const { eventId } = await launch();
    down(`/api/schedule/${eventId}`);
    await deactivate();
    const incomplete = await show();
    expect(incomplete).toMatchObject(INCOMPLETE);
    expect(incomplete.text).toContain("(en échec\u00a0: 1/3)");

    // La panne dure : la fiche ne change pas, ni pendant ni après un essai automatique.
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    expect(await show()).toEqual(incomplete);
    await runAll();
    expect(await show()).toEqual(incomplete);
    expect((await eventsOf(b.ids.screen1)).map((e) => e.eventId)).toEqual([eventId]);

    b.mock.clearFaults();
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    expect(await eventsOf(b.ids.screen1)).toEqual([]);
    expect(await show()).toMatchObject(STOPPED);
    expect((await show()).text).toMatch(/^Tout est arrêté/);
    expect((await show(b.ids.A, "en")).kind).toBe("stopped");
    expect(await retry()).toEqual({ status: "notNeeded" });

    for (const id of [b.ids.screen1, b.ids.screen3]) await unassignScreen(b.ctx.admin, id, storage());
    await runAll();
    expect(await show()).toMatchObject(STOPPED);
    expect(await retry()).toEqual({ status: "notNeeded" });
  });

  it("panne complète : la diffusion retirée ne compte plus, les écrans encore programmés si ; la relance finit l'arrêt", async () => {
    await launch();
    down("/api/*");
    await deactivate();
    expect((await show()).text).toContain("(en échec\u00a0: 3/3)");
    b.mock.clearFaults();
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    const left = await show();
    expect(left).toMatchObject(INCOMPLETE);
    expect(left.text).toContain("(en échec\u00a0: 2/3)");
    expect(await eventsOf(b.ids.screen1)).not.toEqual([]);

    expect(await retry()).toMatchObject({ status: "requested", screens: 2 });
    await settle();
    expect(await show()).toMatchObject(STOPPED);
    for (const id of [b.ids.screen1, b.ids.screen3]) expect(await eventsOf(id)).toEqual([]);
  });

  it("deux campagnes ratées : l'une supprimée, il reste l'autre ; les deux supprimées et les écrans partis : « Tout est arrêté »", async () => {
    const [first, second] = [await campaign("Midi"), await campaign("Soir")];
    for (const c of [first, second]) down(`/api/schedule/${c.eventId}`);
    await deactivate();
    expect((await show()).text).toContain("(en échec\u00a0: 2/4)");
    b.mock.clearFaults();

    await deleteCampaign(b.ctx.admin, first.id, { data });
    await settle();
    expect(await show()).toMatchObject(INCOMPLETE);
    expect((await show()).text).toContain("(en échec\u00a0: 1/4)");
    expect((await eventsOf(b.ids.screen1)).map((e) => e.eventId)).toEqual([second.eventId]);

    await deleteCampaign(b.ctx.admin, second.id, { data });
    await settle();
    for (const id of [b.ids.screen1, b.ids.screen3]) await unassignScreen(b.ctx.admin, id, storage());
    await runAll();
    expect(await show()).toMatchObject(STOPPED);
  });

  it("jamais de faux « Tout est arrêté » : événement encore enregistré, dernier essai raté, ou tâche d'un autre client", async () => {
    const { id, eventId } = await launch();
    down(`/api/schedule/${eventId}`);
    await deactivate();
    const ofBroadcast = and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${id}`);
    const add = (clientId: string, status: "succeeded" | "failed", minutes: number) =>
      db().insert(jobs).values({ type: "sync_express", clientId, status, payload: { broadcastId: id }, createdAt: new Date(Date.now() + minutes * 60_000) });
    const set = (xiboEventId: number | null) => db().update(expressBroadcasts).set({ xiboEventId }).where(eq(expressBroadcasts.id, id));

    // Tâche réussie mais d'un autre client : ne compte pas.
    await set(null);
    await add(b.ids.B, "succeeded", 1);
    expect(await show()).toMatchObject(INCOMPLETE);
    // Tâche réussie de ce client, mais un événement est encore enregistré.
    await add(b.ids.A, "succeeded", 2);
    await set(eventId);
    expect(await show()).toMatchObject(INCOMPLETE);
    await set(null);
    expect(await show()).toMatchObject(STOPPED);
    // Un essai plus récent a raté.
    await add(b.ids.A, "failed", 3);
    expect(await show()).toMatchObject(INCOMPLETE);
    expect((await db().select().from(jobs).where(ofBroadcast)).length).toBeGreaterThan(3);
  });

  it("deux clients désactivés : le retrait de l'un ne change pas la fiche de l'autre", async () => {
    const a = await launch();
    const other = await launch(b.ctx.b, b.ids.screen2, visuel.B);
    for (const e of [a, other]) down(`/api/schedule/${e.eventId}`);
    await deactivate();
    await deactivate(b.ids.B);
    b.mock.clearFaults();
    down(`/api/schedule/${other.eventId}`);
    advance(EXPRESS_RETRY_DELAY_MS + 1_000);
    await settle();
    expect(await show()).toMatchObject(STOPPED);
    expect(await show(b.ids.B)).toMatchObject(INCOMPLETE);
    expect(await eventsOf(b.ids.screen2)).toHaveLength(1);
  });
});
