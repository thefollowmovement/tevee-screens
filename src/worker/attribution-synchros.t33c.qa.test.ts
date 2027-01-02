// T33c QA — une nouvelle attribution / préparation d'écran ne marque plus
// « remplacées » les synchros de campagne / diffusion express en attente.
// Cas limites contre le Xibo simulé (base PGlite, worker réel) :
//   - repréparation pour le MÊME client (renommer l'écran, « Réessayer ») pendant
//     qu'une diffusion express part, s'arrête, ou attend une nouvelle tentative
//     après une panne Xibo ; idem avec une campagne ;
//   - les autres tâches (publication, préparation) restent annulées (règle T06a) ;
//   - écran encore dans une campagne / diffusion (même terminée, même arrêtée) :
//     attribution à un autre client ou libération refusées, rien ne change ;
//   - synchros de B jamais touchées par une attribution d'un écran de A.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import { createCampaign, deleteCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
const HOUR = 3_600_000;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  at(NOW);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

function at(date: Date) {
  b.shift(date.getTime() - Date.now());
}

type ScreenRow = typeof screens.$inferSelect;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const allJobs = async () => b.handle.db.select().from(jobs).orderBy(jobs.createdAt, jobs.id);
const g = (s: ScreenRow) => s.xiboDisplayGroupId!;

async function runAll(maxRuns = 120) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

const eventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
const campaignEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign);
const expressEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && Number(e.isPriority) > 0);
const syncJobs = async () =>
  (await allJobs()).filter((j) => j.type === "sync_campaign" || j.type === "sync_express");
const replacedTypes = async () =>
  (await allJobs()).filter((j) => j.error === JOB_REPLACED_BY_ASSIGNMENT).map((j) => j.type);
const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const xiboDown = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, storage());
  await runAll();
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const form = (mediaId: string, screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-12-01",
  endDate: "2027-01-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
  ...patch,
});

let s1: ScreenRow;
let s2: ScreenRow;
let s3: ScreenRow;
let mA: typeof media.$inferSelect;
let mB: typeof media.$inferSelect;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  mA = await makeMedia("Promo café", b.ids.A);
  mB = await makeMedia("Baguette", b.ids.B);
});

const express = (screenIds: string[], ctx = b.ctx.a, mediaId = mA.id) =>
  createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(NOW.getTime() + HOUR) }, { data, now: NOW });
/** « Réessayer » / renommage depuis la page de l'écran : nouvelle préparation pour le même client. */
const reprepare = (s: ScreenRow, clientId: string, name: string) =>
  assignScreen(b.ctx.admin, s.id, clientId, name, storage());

describe("T33c QA — diffusion express et repréparation pour le même client", () => {
  it("« Arrêter » une diffusion express, puis « Réessayer » sur l'écran avant que le worker passe : la diffusion est bien retirée des deux écrans", async () => {
    const { broadcast } = await express([s1.id, s3.id]);
    await runAll();
    expect(expressEventsOn(s1)).toHaveLength(1);
    expect(expressEventsOn(s3)).toHaveLength(1);

    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: NOW });
    expect(stop.status).toBe("pending");
    await reprepare(s3, b.ids.A, "Caisse");
    expect((await job(stop.id)).status).toBe("pending");
    expect((await job(stop.id)).error).toBeNull();

    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(expressEventsOn(s1)).toEqual([]);
    expect(expressEventsOn(s3)).toEqual([]);
    expect(await replacedTypes()).not.toContain("sync_express");
  });

  it("synchro express en attente d'une nouvelle tentative après une panne Xibo, puis renommage de l'écran : la synchro n'est pas « remplacée » et la diffusion arrive sur les deux écrans", async () => {
    const { broadcast } = await express([s1.id, s3.id]);
    const [sync] = (await syncJobs()).filter((j) => j.status === "pending");
    expect(sync!.payload.broadcastId).toBe(broadcast.id);
    xiboDown();
    await runNextJob(b.deps, JOB_HANDLERS);
    b.mock.clearFaults();
    const afterFailure = await job(sync!.id);
    expect(afterFailure.status).toBe("pending");
    expect(afterFailure.attempts).toBe(1);

    await reprepare(s3, b.ids.A, "Caisse bis");
    const kept = await job(sync!.id);
    expect(kept.status).toBe("pending");
    expect(kept.error).not.toBe(JOB_REPLACED_BY_ASSIGNMENT);

    await runAll();
    expect((await job(sync!.id)).status).toBe("succeeded");
    expect(expressEventsOn(s1)).toHaveLength(1);
    expect(expressEventsOn(s3)).toHaveLength(1);
    expect((await screenRow(s3.id)).name).toBe("Caisse bis");
  });

  it("la préparation relancée ne retire pas la diffusion express déjà envoyée (ordre : synchro puis préparation)", async () => {
    await express([s3.id]);
    await reprepare(s3, b.ids.A, "Caisse");
    await runAll();
    expect(expressEventsOn(s3)).toHaveLength(1);
    // Encore une fois, après coup : la diffusion reste.
    await reprepare(s3, b.ids.A, "Caisse");
    await runAll();
    expect(expressEventsOn(s3)).toHaveLength(1);
  });

  it("isolation : diffusion express de B en attente sur son écran ; repréparation d'un écran de A → la synchro de B n'est pas touchée et part normalement", async () => {
    const { broadcast } = await express([s2.id], b.ctx.b, mB.id);
    const [syncB] = (await syncJobs()).filter((j) => j.clientId === b.ids.B && j.status === "pending");
    expect(syncB!.payload.broadcastId).toBe(broadcast.id);
    const before = await job(syncB!.id);
    await reprepare(s3, b.ids.A, "Caisse");
    expect(await job(syncB!.id)).toEqual(before);
    await runAll();
    expect((await job(syncB!.id)).status).toBe("succeeded");
    expect(expressEventsOn(s2)).toHaveLength(1);
    expect(expressEventsOn(s3)).toEqual([]);
  });
});

describe("T33c QA — campagne et repréparation pour le même client", () => {
  it("campagne créée sur les deux écrans de A, « Réessayer » sur l'écran 3 avant que le worker passe : la campagne arrive sur les deux écrans", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id]), { data, now: NOW });
    const [sync] = (await syncJobs()).filter((j) => j.status === "pending");
    expect(sync!.payload.campaignId).toBe(campaign.id);
    await reprepare(s3, b.ids.A, "Caisse");
    expect((await job(sync!.id)).status).toBe("pending");
    await runAll();
    expect((await job(sync!.id)).status).toBe("succeeded");
    expect(campaignEventsOn(s1)).toHaveLength(1);
    expect(campaignEventsOn(s3)).toHaveLength(1);
  });
});

describe("T33c QA — les autres tâches restent annulées (règle T06a)", () => {
  it("publication en attente sur l'écran 3 + repréparation pour le même client : la publication est « remplacée », la synchro express voisine ne l'est pas", async () => {
    await addScreenItem(b.ctx.a, s3.id, { mediaId: mA.id }, data);
    const { job: publish } = await requestPublish(b.ctx.a, s3.id, data);
    const { broadcast } = await express([s1.id, s3.id]);
    const [sync] = (await syncJobs()).filter((j) => j.payload.broadcastId === broadcast.id);
    const { job: prep } = await reprepare(s3, b.ids.A, "Caisse");

    expect((await job(publish.id)).status).toBe("failed");
    expect((await job(publish.id)).error).toBe(JOB_REPLACED_BY_ASSIGNMENT);
    expect((await job(sync!.id)).status).toBe("pending");
    expect((await job(prep.id)).status).toBe("pending");
  });

  it("deux « Réessayer » de suite : la première préparation est « remplacée », pas la synchro express", async () => {
    const { broadcast } = await express([s3.id]);
    const { job: first } = await reprepare(s3, b.ids.A, "Caisse");
    const { job: second } = await reprepare(s3, b.ids.A, "Caisse");
    expect((await job(first.id)).error).toBe(JOB_REPLACED_BY_ASSIGNMENT);
    expect((await job(second.id)).status).toBe("pending");
    const [sync] = (await syncJobs()).filter((j) => j.payload.broadcastId === broadcast.id);
    expect(sync!.status).toBe("pending");
    await runAll();
    expect(expressEventsOn(s3)).toHaveLength(1);
  });
});

describe("T33c QA — écran encore dans une campagne / diffusion : pas de changement de client", () => {
  it("diffusion express terminée : attribution à B et libération refusées, rien ne change", async () => {
    await express([s3.id]);
    await runAll();
    at(new Date(NOW.getTime() + 2 * HOUR));
    const before = await allJobs();
    await expect(reprepare(s3, b.ids.B, "Caisse B")).rejects.toThrow();
    await expect(unassignScreen(b.ctx.admin, s3.id, storage())).rejects.toThrow();
    expect((await screenRow(s3.id)).clientId).toBe(b.ids.A);
    expect(await allJobs()).toEqual(before);
  });

  it("diffusion express arrêtée, retrait en attente : attribution à B refusée, le retrait n'est pas « remplacé » et a bien lieu", async () => {
    const { broadcast } = await express([s3.id]);
    await runAll();
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: NOW });
    await expect(reprepare(s3, b.ids.B, "Caisse B")).rejects.toThrow();
    expect((await screenRow(s3.id)).clientId).toBe(b.ids.A);
    expect((await job(stop.id)).status).toBe("pending");
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(expressEventsOn(s3)).toEqual([]);
    const row = (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, broadcast.id)))[0]!;
    expect(row.status).toBe("cancelled");
  });

  it("campagne en suppression, retrait en attente : libération refusée, le retrait a lieu", async () => {
    const { campaign } = await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id]), { data, now: NOW });
    await runAll();
    expect(campaignEventsOn(s3)).toHaveLength(1);
    await deleteCampaign(b.ctx.a, campaign.id, { data, now: NOW });
    const pending = (await syncJobs()).filter((j) => j.status === "pending");
    expect(pending).toHaveLength(1);
    await expect(unassignScreen(b.ctx.admin, s3.id, storage())).rejects.toThrow();
    expect((await job(pending[0]!.id)).status).toBe("pending");
    await runAll();
    expect(campaignEventsOn(s1)).toEqual([]);
    expect(campaignEventsOn(s3)).toEqual([]);
  });
});
