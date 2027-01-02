// T24 : après chaque écriture de campagne qui change ce que des écrans doivent
// diffuser (création, horaire, écrans, designs, pause, reprise, suppression,
// passage au plein écran T22), la tâche sync_campaign envoie collectNow aux
// groupes d'écrans concernés — anciens ET nouveaux —, une seule fois par groupe
// et par passage, jamais à un groupe d'un autre client ; un échec du signal ne
// fait pas échouer la campagne (journal du worker). Xibo simulé.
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
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { assignScreen } from "@/server/screens/assignment";
import { campaignObjectPrefix, FORMAT_MIGRATION_KEY, scheduleCampaignFormatMigrations } from "./jobs/campaign";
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

/** Groupes d'écrans prévenus (collectNow) depuis la requête n° `from`, dans l'ordre. */
const collected = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .flatMap((r) => {
      const m = r.method === "POST" ? /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/.exec(r.path) : null;
      return m ? [Number(m[1])] : [];
    });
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
  // T38 : worker et base au 1er octobre 2026, comme les formulaires (sinon la campagne est terminée en 2027).
  b.shift(NOW.getTime() - Date.now());
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  // Écran du client B : jamais prévenu par une campagne de A.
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

async function expectSucceeded(jobId: string) {
  await runAll();
  expect((await job(jobId)).status).toBe("succeeded");
}

describe("T24 — collectNow après chaque changement de campagne", () => {
  it("création : chaque écran de la campagne est prévenu, une seule fois", async () => {
    const before = mark();
    await createAndSync();
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("collectNow arrive APRÈS l'écriture des événements (l'écran voit le nouvel horaire)", async () => {
    const before = mark();
    await createAndSync();
    const reqs = b.mock.requests().slice(before);
    const lastEvent = reqs.map((r) => r.method === "POST" && r.path === "/api/schedule").lastIndexOf(true);
    const firstCollect = reqs.findIndex((r) => /\/action\/collectNow$/.test(r.path));
    expect(lastEvent).toBeGreaterThanOrEqual(0);
    expect(firstCollect).toBeGreaterThan(lastEvent);
  });

  it("modification de l'horaire : les mêmes écrans sont prévenus, sans doublon", async () => {
    const c = await createAndSync();
    const before = mark();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "11:10", endTime: "11:15" }), opts());
    await expectSucceeded(j.id);
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("modification des écrans : l'ancien écran (retiré) ET le nouveau sont prévenus", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const before = mark();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s3.id] }), opts());
    await expectSucceeded(j.id);
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("modification des designs (nouveau contenu) : les écrans sont prévenus une fois chacun", async () => {
    const c = await createAndSync();
    const before = mark();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id, setup.m1.id] }), opts());
    await expectSucceeded(j.id);
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("pause puis reprise : les écrans sont prévenus à chaque fois", async () => {
    const c = await createAndSync();
    let before = mark();
    const { job: pause } = await pauseCampaign(b.ctx.a, c.id, opts());
    await expectSucceeded(pause.id);
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));

    before = mark();
    const { job: resume } = await resumeCampaign(b.ctx.a, c.id, opts());
    await expectSucceeded(resume.id);
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("suppression : les écrans sont prévenus (la campagne disparaît de leur programme)", async () => {
    const c = await createAndSync();
    const before = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    await expectSucceeded(j.id);
    expect(await campaignRow(c.id)).toBeUndefined();
    expect(sorted(collected(before))).toEqual(sorted([g(setup.s1), g(setup.s3)]));
  });

  it("passage au plein écran (migration T22) : les écrans de la campagne sont prévenus", async () => {
    b.mock.state.hideFullscreenLayouts = true;
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    // Remet la campagne dans l'état d'avant T22 (layout type=media, clé sans forme), mêmes événements.
    const current = (await campaignRow(c.id))!;
    const prefix = campaignObjectPrefix(c.id);
    const folderId = [...b.mock.state.campaigns.values()].find((x) => x.campaignId === current.xiboCampaignId)!.folderId!;
    const legacyLayout = await b.xibo.createFullscreenLayout({ id: setup.m1.xiboMediaId!, type: "media", backgroundColor: "#000000" });
    await b.xibo.editLayout(legacyLayout.layoutId, { name: `${prefix}0123456789-1`, folderId });
    await b.xibo.publishLayout(legacyLayout.layoutId);
    const legacy = await b.xibo.createCampaign({ name: `${prefix}0123456789`, folderId, layoutIds: [legacyLayout.layoutId] });
    for (const e of b.mock.state.events.values()) if (e.campaignId === current.xiboCampaignId) e.campaignId = legacy.campaignId;
    await b.xibo.deleteCampaign(current.xiboCampaignId!);
    for (const id of current.xiboLayoutIds) await b.xibo.deleteLayout(id);
    for (const p of [...b.mock.state.playlists.values()].filter((x) => x.name.startsWith(prefix))) await b.xibo.deletePlaylist(p.playlistId);
    await b.handle.db
      .update(campaigns)
      .set({ xiboCampaignId: legacy.campaignId, xiboLayoutIds: [legacyLayout.layoutId], xiboContentKey: String(setup.m1.xiboMediaId) })
      .where(eq(campaigns.id, c.id));

    const before = mark();
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    await runAll();
    const [migration] = (await b.handle.db.select().from(jobs)).filter((x) => x.payload[FORMAT_MIGRATION_KEY] === true);
    expect((await job(migration!.id)).status).toBe("succeeded");
    expect(collected(before)).toEqual([g(setup.s1)]);
  });

  it("collectNow en panne : la campagne est quand même enregistrée, l'échec est au journal du worker", async () => {
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await campaignRow(campaign.id))!.xiboCampaignId).not.toBeNull();
    const events = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaign.id));
    expect(events).toHaveLength(2);
    const warnings = b.logs.filter((l) => l.level === "warn" && /collectNow/.test(l.message));
    expect(warnings.map((l) => l.message).join("\n")).toContain(String(g(setup.s1)));
    expect(warnings.map((l) => l.message).join("\n")).toContain(String(g(setup.s3)));
  });

  it("collectNow coupé (erreur réseau) : la suppression va quand même jusqu'au bout", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", network: true });
    const { job: j } = await deleteCampaign(b.ctx.a, c.id, opts());
    await expectSucceeded(j.id);
    expect(await campaignRow(c.id)).toBeUndefined();
    expect(b.logs.some((l) => l.level === "warn" && /collectNow/.test(l.message))).toBe(true);
  });

  it("passage interrompu après le retrait d'un écran : l'écran retiré est quand même prévenu", async () => {
    const c = await createAndSync();
    const before = mark();
    // Le retrait de l'écran s3 réussit, puis la mise à jour de l'événement de s1 tombe en panne.
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500 });
    await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id], startTime: "09:00" }), opts());
    await runAll();
    expect(collected(before)).toContain(g(setup.s3));
  });

  it("isolation : un ancien événement sur le groupe d'un écran d'un AUTRE client est retiré sans prévenir cet écran", async () => {
    const c = await createAndSync({ screenIds: [setup.s1.id] });
    const row = (await campaignRow(c.id))!;
    // Événement enregistré (ex. écran passé depuis au client B) et événement non enregistré, tous deux sur le groupe de B.
    const recorded = nextId(b.mock.state, "event");
    const unrecorded = nextId(b.mock.state, "event");
    for (const eventId of [recorded, unrecorded]) {
      b.mock.state.events.set(eventId, {
        eventId,
        eventTypeId: XIBO_EVENT_TYPE.campaign,
        campaignId: row.xiboCampaignId,
        displayGroupIds: [g(setup.s2)],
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
    }
    await b.handle.db.insert(campaignXiboEvents).values({ campaignId: c.id, xiboEventId: recorded, displayGroupId: g(setup.s2) });

    const before = mark();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ screenIds: [setup.s1.id], startTime: "08:00" }), opts());
    await expectSucceeded(j.id);
    expect(b.mock.state.events.has(recorded)).toBe(false);
    expect(b.mock.state.events.has(unrecorded)).toBe(false);
    expect(collected(before)).toEqual([g(setup.s1)]);
    expect(collected(before)).not.toContain(g(setup.s2));
    expect(b.logs.some((l) => l.level === "warn" && l.message.includes(`groupe d'écrans n° ${g(setup.s2)}`))).toBe(true);
  });

  it("isolation : la campagne du client B ne prévient que l'écran de B", async () => {
    const mB = await makeMedia("Pain", b.ids.B);
    const before = mark();
    const { job: j } = await createCampaign(b.ctx.b, form({ mediaIds: [mB.id], screenIds: [setup.s2.id] }), opts());
    await expectSucceeded(j.id);
    expect(collected(before)).toEqual([g(setup.s2)]);
  });

  it("campagne en pause enregistrée de nouveau (aucun événement) : rien n'est envoyé", async () => {
    const c = await createAndSync();
    const { job: pause } = await pauseCampaign(b.ctx.a, c.id, opts());
    await expectSucceeded(pause.id);
    const before = mark();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "08:00" }), opts());
    await expectSucceeded(j.id);
    expect(collected(before)).toEqual([]);
  });
});
