// QA T24 : cas limites du signal collectNow après un changement de campagne.
// Campagne déplacée entre écrans du même client, panne Xibo pendant une
// suppression puis reprise, réponse perdue, deux tâches à la suite, demandes
// groupées, collectNow qui expire, token expiré, écran hors ligne, ancien
// événement qui vise plusieurs groupes (dont celui d'un autre client),
// campagne en pause modifiée / supprimée / reprise. Xibo simulé.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
const opts = () => ({ data, now: NOW });
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];

const COLLECT = /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/;
/** Groupes prévenus (collectNow) depuis la requête n° `from`, dans l'ordre. */
const collected = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .flatMap((r) => {
      const m = r.method === "POST" ? COLLECT.exec(r.path) : null;
      return m ? [Number(m[1])] : [];
    });
const count = (ids: number[], id: number) => ids.filter((x) => x === id).length;
const mark = () => b.mock.requests().length;

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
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

interface Setup {
  s1: typeof screens.$inferSelect;
  s2: typeof screens.$inferSelect;
  s3: typeof screens.$inferSelect;
  m1: typeof media.$inferSelect;
  m2: typeof media.$inferSelect;
}
let setup: Setup;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  setup = { s1, s2, s3, m1: await makeMedia("Promo café", b.ids.A), m2: await makeMedia("Croissants", b.ids.A) };
});

const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [setup.m1.id],
  screenIds: [setup.s1.id, setup.s3.id],
  ...patch,
});
const g = (s: typeof screens.$inferSelect) => s.xiboDisplayGroupId!;
const sorted = (ids: number[]) => [...ids].sort((x, y) => x - y);

async function createAndSync(patch: Partial<CampaignFormInput> = {}) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(patch), opts());
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return campaign;
}

/** Indice de la dernière écriture d'événement (POST/PUT/DELETE /api/schedule…) depuis `from`. */
const lastScheduleWrite = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .map((r) => r.method !== "GET" && /^\/api\/schedule(\/|$)/.test(r.path))
    .lastIndexOf(true);
const lastCollectOf = (from: number, groupId: number) =>
  b.mock
    .requests()
    .slice(from)
    .map((r) => r.method === "POST" && COLLECT.exec(r.path)?.[1] === String(groupId))
    .lastIndexOf(true);

describe("QA T24 — campagne déplacée entre écrans du même client", () => {
  it("écran 1 → écran 3, avec nouveau design et nouvel horaire : les deux groupes sont prévenus une fois chacun, jamais B", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const before = mark();
    const { job: j } = await updateCampaign(
      b.ctx.a,
      c.id,
      form({ screenIds: [setup.s3.id], mediaIds: [setup.m2.id], startTime: "08:00", endTime: "09:00" }),
      opts(),
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const ids = collected(before);
    expect(sorted(ids)).toEqual(sorted([g(setup.s1), g(setup.s3)]));
    expect(ids).not.toContain(g(setup.s2));
    // Le signal de chaque groupe part après la dernière écriture d'événement.
    expect(lastCollectOf(before, g(setup.s1))).toBeGreaterThan(lastScheduleWrite(before));
    expect(lastCollectOf(before, g(setup.s3))).toBeGreaterThan(lastScheduleWrite(before));
  });

  it("aller-retour écran 1 → 3 → 1 en deux tâches : chaque tâche prévient les deux écrans, une fois chacun", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    let before = mark();
    const { job: j1 } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s3.id] }), opts());
    await runAll();
    expect((await job(j1.id)).status).toBe("succeeded");
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
    before = mark();
    const { job: j2 } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });
});

describe("QA T24 — pannes Xibo", () => {
  it("suppression pendant une panne (DELETE /schedule en 500), puis reprise : les deux écrans sont prévenus au passage qui réussit", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 1 });
    const before = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await campaignRow(c.id)).toBeUndefined();
    const ids = collected(before);
    expect(new Set(ids)).toEqual(new Set([g(setup.s1), g(setup.s3)]));
    // Le dernier signal de chaque écran suit la dernière écriture d'événement.
    expect(lastCollectOf(before, g(setup.s1))).toBeGreaterThan(lastScheduleWrite(before));
    expect(lastCollectOf(before, g(setup.s3))).toBeGreaterThan(lastScheduleWrite(before));
    // Au plus un signal par groupe et par passage (2 passages ici).
    expect(count(ids, g(setup.s1))).toBeLessThanOrEqual(2);
    expect(count(ids, g(setup.s3))).toBeLessThanOrEqual(2);
  });

  it("Xibo entièrement coupé au premier essai de suppression, puis revenu : campagne supprimée, écrans prévenus", async () => {
    const c = await createAndSync();
    // T31b : le premier essai commence par des lectures (le nombre de requêtes
    // coupées ne dit plus combien d'essais échouent) : Xibo coupé pendant tout
    // le premier essai, puis revenu.
    b.mock.control({ type: "http", path: "/api/*", network: true });
    const before = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    b.mock.clearFaults();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await campaignRow(c.id)).toBeUndefined();
    expect(new Set(collected(before))).toEqual(new Set([g(setup.s1), g(setup.s3)]));
    expect([...b.mock.state.events.values()].filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign)).toHaveLength(0);
  });

  it("suppression faite par Xibo mais réponse perdue : au nouvel essai (404 ignoré), les écrans sont quand même prévenus", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 1, afterHandler: true });
    const before = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(await campaignRow(c.id)).toBeUndefined();
    expect(new Set(collected(before))).toEqual(new Set([g(setup.s1), g(setup.s3)]));
  });

  it("collectNow qui expire (Xibo ne répond pas à temps) : campagne réussie, délai écrit au journal du worker", async () => {
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", delayMs: 2500 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form({ screenIds: [setup.s1.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await campaignRow(campaign.id))!.xiboCampaignId).not.toBeNull();
    const warn = b.logs.filter((l) => l.level === "warn" && /collectNow/.test(l.message)).map((l) => l.message);
    expect(warn.join("\n")).toContain(String(g(setup.s1)));
    // Pas de nouvel essai de la tâche à cause du signal.
    expect((await job(j.id)).attempts).toBeLessThanOrEqual(1);
  }, 20_000);

  it("token expiré juste avant la tâche : collectNow part quand même (nouveau token)", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "expireTokens" });
    const before = mark();
    const { job: j } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("collectNow en 500 sur un seul groupe : l'autre écran est quand même prévenu", async () => {
    b.mock.control({ type: "http", path: `/api/displaygroup/${g(setup.s1)}/action/collectNow`, method: "POST", status: 500 });
    const before = mark();
    const { job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(collected(before)).toContain(g(setup.s3));
  });

  it("écran hors ligne : le signal est envoyé sans erreur, la campagne réussit", async () => {
    b.mock.control({ type: "displayOffline", displayId: 1 });
    b.mock.control({ type: "displayOffline", displayId: 3 });
    const before = mark();
    const { job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });
});

describe("QA T24 — tâches à la suite et demandes groupées", () => {
  it("deux modifications enregistrées avant que le worker passe : au plus un signal par groupe et par passage, le dernier après la dernière écriture", async () => {
    const c = await createAndSync();
    const before = mark();
    await updateCampaign(b.ctx.a, c.id, form({ startTime: "10:00" }), opts());
    await updateCampaign(b.ctx.a, c.id, form({ startTime: "11:00" }), opts());
    await runAll();
    const ids = collected(before);
    const sync = (await b.handle.db.select().from(jobs)).filter((x) => x.type === "sync_campaign");
    expect(sync.every((x) => x.status === "succeeded")).toBe(true);
    // Le nombre de passages est celui des PUT de l'événement de s1 (un par passage).
    const puts = b.mock
      .requests()
      .slice(before)
      .filter((r) => r.method === "PUT" && /^\/api\/schedule\/\d+$/.test(r.path)).length;
    const passes = puts / 2;
    expect(passes).toBeGreaterThanOrEqual(1);
    expect(count(ids, g(setup.s1))).toBe(passes);
    expect(count(ids, g(setup.s3))).toBe(passes);
    expect(lastCollectOf(before, g(setup.s1))).toBeGreaterThan(lastScheduleWrite(before));
    expect(lastCollectOf(before, g(setup.s3))).toBeGreaterThan(lastScheduleWrite(before));
  });

  it("deux campagnes du même client sur le même écran, modifiées à la suite : chaque tâche prévient l'écran une fois", async () => {
    const c1 = await createAndSync({ name: "Midi", screenIds: [setup.s1.id] });
    const c2 = await createAndSync({ name: "Soir", screenIds: [setup.s1.id], startTime: "19:00", endTime: "22:00" });
    const before = mark();
    const { job: j1 } = await updateCampaign(b.ctx.a, c1.id, form({ name: "Midi", screenIds: [setup.s1.id], startTime: "12:00", endTime: "14:00" }), opts());
    const { job: j2 } = await updateCampaign(
      b.ctx.a,
      c2.id,
      form({ name: "Soir", screenIds: [setup.s1.id], startTime: "20:00", endTime: "23:00" }),
      opts(),
    );
    await runAll();
    expect((await job(j1.id)).status).toBe("succeeded");
    expect((await job(j2.id)).status).toBe("succeeded");
    expect(collected(before)).toEqual([g(setup.s1), g(setup.s1)]);
  });
});

describe("QA T24 — isolation", () => {
  it("ancien événement non enregistré visant à la fois un écran de A et un écran de B : seul l'écran de A est prévenu", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const row = (await campaignRow(c.id))!;
    const eventId = nextId(b.mock.state, "event");
    b.mock.state.events.set(eventId, {
      eventId,
      eventTypeId: XIBO_EVENT_TYPE.campaign,
      campaignId: row.xiboCampaignId,
      displayGroupIds: [g(setup.s2), g(setup.s3)],
      fromDt: null,
      toDt: null,
      isPriority: 1,
      displayOrder: 0,
      dayPartId: 2,
      syncTimezone: 0,
      recurrenceType: null,
      recurrenceDetail: null,
      recurrenceRange: null,
      recurrenceRepeatsOn: null,
    });
    const before = mark();
    const { job: j } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(eventId)).toBe(false);
    const ids = collected(before);
    expect(sorted(ids)).toEqual(sorted([g(setup.s1), g(setup.s3)]));
    expect(ids).not.toContain(g(setup.s2));
  });

  it("campagne du client A : le groupe d'écrans du client B n'est jamais prévenu, sur tout un cycle de vie", async () => {
    const before = mark();
    const c = await createAndSync();
    for (const step of [
      () => updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s3.id] }), opts()),
      () => pauseCampaign(b.ctx.a, c.id, opts()),
      () => resumeCampaign(b.ctx.a, c.id, opts()),
      () => deleteCampaign(b.ctx.a, c.id, opts()),
    ]) {
      const { job: j } = await step();
      await runAll();
      expect((await job(j.id)).status).toBe("succeeded");
    }
    expect(collected(before)).not.toContain(g(setup.s2));
  });

  it("client B ne peut pas faire prévenir les écrans de A en modifiant une campagne de A", async () => {
    const c = await createAndSync();
    const before = mark();
    await expect(updateCampaign(b.ctx.b, c.id, form({ screenIds: [setup.s1.id] }), opts())).rejects.toThrow();
    await expect(pauseCampaign(b.ctx.b, c.id, opts())).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, c.id, opts())).rejects.toThrow();
    await runAll();
    expect(collected(before)).toEqual([]);
  });
});

describe("QA T24 — campagne en pause", () => {
  it("en pause, écrans changés (1 → 3) puis reprise : seul l'écran de la reprise (3) est prévenu", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    let before = mark();
    const { job: u } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s3.id] }), opts());
    await runAll();
    expect((await job(u.id)).status).toBe("succeeded");
    expect(collected(before)).toEqual([]);
    before = mark();
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    expect(collected(before)).toEqual([g(setup.s3)]);
  });

  it("campagne en pause supprimée : rien à retirer des écrans, aucun signal", async () => {
    const c = await createAndSync();
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    const before = mark();
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await campaignRow(c.id)).toBeUndefined();
    expect(collected(before)).toEqual([]);
  });
});

describe("QA T24 — parcours de Mehdi (campagne courte qui démarre tout de suite)", () => {
  it("créée à 12:00 pour 12:01–12:06 : jamais refusée, tâche réussie, les écrans sont prévenus après l'écriture des événements", async () => {
    const before = mark();
    const { campaign, job: j } = await createCampaign(
      b.ctx.a,
      form({ frequency: "once", startDate: "2026-10-01", endDate: "2026-10-01", startTime: "12:01", endTime: "12:06" }),
      opts(),
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await campaignRow(campaign.id))!.xiboCampaignId).not.toBeNull();
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
    expect(lastCollectOf(before, g(setup.s1))).toBeGreaterThan(lastScheduleWrite(before));
  });
});
