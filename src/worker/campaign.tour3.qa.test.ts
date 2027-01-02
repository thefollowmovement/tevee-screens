// QA T09b (tour 3) : retrait des événements non enregistrés sur TOUS les contenus
// Xibo d'une campagne (actuel + anciens pas encore nettoyés).
//  - identifiants de campagne préfixes l'un de l'autre (« 1 » et « 12 »), clients différents ;
//  - deux campagnes du même client sur les mêmes écrans ;
//  - pannes (500, réponse coupée) pendant la lecture du calendrier / des contenus → jamais « réussi » à tort ;
//  - suppression, reprise et modification après un événement perdu sur un ancien contenu.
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
import { assignScreen } from "@/server/screens/assignment";
import { campaignObjectPrefix } from "./jobs/campaign";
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
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recorded = async (id: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(clientId: string, name: string, type: "image" | "video" = "image") {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: type === "video" ? 30 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: type === "video" ? "video/mp4" : "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type, sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const allEvents = () => [...b.mock.state.events.values()];
const ourXiboCampaignIds = (campaignId: string) =>
  new Set(
    [...b.mock.state.campaigns.values()]
      .filter((c) => (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)))
      .map((c) => c.campaignId),
  );
const ourLayouts = (campaignId: string) =>
  [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));
/** Événements diffusés qui visent l'un des contenus (actuel ou ancien) de la campagne. */
const onScreen = (campaignId: string) => {
  const ours = ourXiboCampaignIds(campaignId);
  return allEvents().filter((e) => e.campaignId !== null && ours.has(e.campaignId));
};
/** Instantané de tous les événements qui ne sont PAS à cette campagne (autres campagnes, « toujours »). */
const othersSnapshot = (campaignId: string) => {
  const ours = ourXiboCampaignIds(campaignId);
  return allEvents()
    .filter((e) => e.campaignId === null || !ours.has(e.campaignId))
    .map((e) => JSON.stringify(e))
    .sort();
};

interface Setup {
  s1: typeof screens.$inferSelect;
  s3: typeof screens.$inferSelect;
  m1: typeof media.$inferSelect;
  m2: typeof media.$inferSelect;
}
let setup: Setup;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  setup = { s1, s3, m1: await makeMedia(b.ids.A, "Promo café"), m2: await makeMedia(b.ids.A, "Croissants", "video") };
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
  mediaIds: [setup.m1.id, setup.m2.id],
  screenIds: [setup.s1.id, setup.s3.id],
  ...patch,
});

/** Campagne au identifiant imposé (« 1 », « 12 »…), puis synchronisée par une modification. */
async function campaignWithId(id: string, clientId: string, ctx: typeof b.ctx.a, input: CampaignFormInput) {
  await b.handle.db.insert(campaigns).values({
    id,
    clientId,
    name: input.name,
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
  });
  const { job: j } = await updateCampaign(ctx, id, input, opts());
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await row(id))!;
}

async function createAndSync(patch: Partial<CampaignFormInput> = {}) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(patch), opts());
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await row(campaign.id))!;
}

/**
 * Reproduit le scénario du test n° 6 du tour 2 : événement créé dans Xibo mais
 * non enregistré (réponse perdue) sur le contenu A, puis changement de designs
 * pendant une panne : le contenu B est construit mais la synchro s'arrête avant
 * le nettoyage. Résultat : l'ancien contenu A existe encore et un événement non
 * enregistré le vise.
 */
async function lostEventOnOldContent(campaignId: string, ctx = b.ctx.a, formFor = form) {
  const c0 = (await row(campaignId))!;
  // Un événement enregistré a été supprimé à la main dans Xibo : la prochaine
  // synchro le recrée (POST)… et la réponse de création se perd.
  const [gone] = await recorded(campaignId);
  b.mock.state.events.delete(gone!.xiboEventId);
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 503, skip: 1 });
  const { job: j1 } = await updateCampaign(ctx, campaignId, formFor(), opts());
  await runAll();
  expect((await job(j1.id)).status).toBe("failed");
  b.mock.clearFaults();
  const known = new Set((await recorded(campaignId)).map((e) => e.xiboEventId));
  const lost = allEvents().filter((e) => e.campaignId === c0.xiboCampaignId && !known.has(e.eventId));
  expect(lost).toHaveLength(1);

  b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 503 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503 });
  const { job: j2 } = await updateCampaign(ctx, campaignId, formFor({ mediaIds: formFor().mediaIds.slice(1) }), opts());
  await runAll();
  expect((await job(j2.id)).status).toBe("failed");
  b.mock.clearFaults();
  const c1 = (await row(campaignId))!;
  expect(c1.xiboCampaignId).not.toBe(c0.xiboCampaignId);
  expect(b.mock.state.campaigns.has(c0.xiboCampaignId!)).toBe(true);
  return { oldXiboCampaignId: c0.xiboCampaignId!, newXiboCampaignId: c1.xiboCampaignId!, lost: lost[0]! };
}

describe("QA T09b tour 3 — identifiants préfixes l'un de l'autre (« 1 » et « 12 »)", () => {
  let s2: typeof screens.$inferSelect;
  let mb: typeof media.$inferSelect;
  const formB = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    ...form(),
    name: "Pain chaud",
    mediaIds: [mb.id],
    screenIds: [s2.id],
    ...patch,
  });
  beforeEach(async () => {
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    mb = await makeMedia(b.ids.B, "Baguette");
  });

  it("préfixes bien distincts : « tevee-campagne-1- » ne commence pas « tevee-campagne-12-… »", () => {
    expect(`${campaignObjectPrefix("12")}abc`.startsWith(campaignObjectPrefix("1"))).toBe(false);
  });

  it("campagne « 1 » (A) : événement perdu sur l'ancien contenu, Pause → la campagne « 12 » (B) et les « toujours » intacts", async () => {
    await campaignWithId("1", b.ids.A, b.ctx.a, form());
    const c12 = await campaignWithId("12", b.ids.B, b.ctx.b, formB());
    const { lost } = await lostEventOnOldContent("1");
    const before12 = onScreen("12").map((e) => JSON.stringify(e)).sort();
    expect(before12).toHaveLength(1);
    const others = othersSnapshot("1");
    const layouts12 = ourLayouts("12").map((l) => l.layoutId).sort();

    const { job: p } = await pauseCampaign(b.ctx.a, "1", opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect(onScreen("1")).toHaveLength(0);
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    expect(othersSnapshot("1")).toEqual(others);
    expect(onScreen("12").map((e) => JSON.stringify(e)).sort()).toEqual(before12);
    expect(b.mock.state.campaigns.has(c12.xiboCampaignId!)).toBe(true);
    expect(ourLayouts("12").map((l) => l.layoutId).sort()).toEqual(layouts12);
  });

  it("campagne « 1 » (A) supprimée avec un événement perdu sur l'ancien contenu → rien de « 12 » (B) n'est touché", async () => {
    await campaignWithId("1", b.ids.A, b.ctx.a, form());
    const c12 = await campaignWithId("12", b.ids.B, b.ctx.b, formB());
    await lostEventOnOldContent("1");
    const others = othersSnapshot("1");
    const layouts12 = ourLayouts("12").map((l) => l.layoutId).sort();

    const { job: d } = await deleteCampaign(b.ctx.a, "1", opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row("1")).toBeUndefined();
    expect(onScreen("1")).toHaveLength(0);
    expect(ourXiboCampaignIds("1").size).toBe(0);
    expect(ourLayouts("1")).toHaveLength(0);
    expect(othersSnapshot("1")).toEqual(others);
    expect(b.mock.state.campaigns.has(c12.xiboCampaignId!)).toBe(true);
    expect(ourLayouts("12").map((l) => l.layoutId).sort()).toEqual(layouts12);
    expect(await recorded("12")).toHaveLength(1);
  });

  it("sens inverse : campagne « 12 » (B) avec événement perdu sur l'ancien contenu, Pause puis suppression → « 1 » (A) intacte", async () => {
    const c1 = await campaignWithId("1", b.ids.A, b.ctx.a, form());
    const mb2 = await makeMedia(b.ids.B, "Viennoiserie");
    await campaignWithId("12", b.ids.B, b.ctx.b, formB({ mediaIds: [mb2.id, mb.id] }));
    await lostEventOnOldContent("12", b.ctx.b, (patch = {}) => formB({ mediaIds: [mb2.id, mb.id], ...patch }));
    const before1 = onScreen("1").map((e) => JSON.stringify(e)).sort();
    expect(before1).toHaveLength(2);
    const layouts1 = ourLayouts("1").map((l) => l.layoutId).sort();
    const others = othersSnapshot("12");

    await pauseCampaign(b.ctx.b, "12", opts());
    await runAll();
    expect(onScreen("12")).toHaveLength(0);
    await deleteCampaign(b.ctx.b, "12", opts());
    await runAll();
    expect(await row("12")).toBeUndefined();
    expect(othersSnapshot("12")).toEqual(others);
    expect(onScreen("1").map((e) => JSON.stringify(e)).sort()).toEqual(before1);
    expect(b.mock.state.campaigns.has(c1.xiboCampaignId!)).toBe(true);
    expect(ourLayouts("1").map((l) => l.layoutId).sort()).toEqual(layouts1);
  });

  it("le client B ne peut ni mettre en pause ni supprimer la campagne « 1 » de A", async () => {
    await campaignWithId("1", b.ids.A, b.ctx.a, form());
    await expect(pauseCampaign(b.ctx.b, "1", opts())).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.b, "1", opts())).rejects.toThrow();
    expect((await row("1"))?.status).toBe("active");
    expect(onScreen("1")).toHaveLength(2);
  });
});

describe("QA T09b tour 3 — deux campagnes du même client sur les mêmes écrans", () => {
  it("événement perdu sur l'ancien contenu de X, Pause puis Reprendre de X → Y et les « toujours » ne bougent pas", async () => {
    const x = await createAndSync({ name: "Happy hour" });
    const y = await createAndSync({ name: "Petit-déj", startTime: "07:00", endTime: "09:00", mediaIds: [setup.m1.id] });
    await lostEventOnOldContent(x.id);
    const others = othersSnapshot(x.id);
    expect(onScreen(y.id)).toHaveLength(2);

    await pauseCampaign(b.ctx.a, x.id, opts());
    await runAll();
    expect(onScreen(x.id)).toHaveLength(0);
    expect(othersSnapshot(x.id)).toEqual(others);

    const { job: r } = await resumeCampaign(b.ctx.a, x.id, opts());
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    expect(othersSnapshot(x.id)).toEqual(others);
    expect(onScreen(y.id)).toHaveLength(2);
    expect(await recorded(y.id)).toHaveLength(2);
  });
});

describe("QA T09b tour 3 — pannes pendant la lecture des anciens contenus", () => {
  it("Pause : GET /schedule en 500 sur le 2e contenu → la tâche ne se déclare pas réussie ; Xibo revenu → plus rien à l'écran", async () => {
    const c = await createAndSync();
    const { lost } = await lostEventOnOldContent(c.id);
    // 1re lecture du calendrier (un des contenus) laissée passer, les suivantes en panne.
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500, skip: 1 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const failed = await job(p.id);
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((s) => s.key === "events")?.status).not.toBe("succeeded");
    b.mock.clearFaults();
    const again = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(again.job.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    expect(onScreen(c.id)).toHaveLength(0);
  });

  it("Pause : réponse de GET /schedule coupée au milieu → pas de faux « réussi »", async () => {
    const c = await createAndSync();
    await lostEventOnOldContent(c.id);
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", truncateBody: true });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("failed");
    b.mock.clearFaults();
    expect(onScreen(c.id).length).toBeGreaterThan(0);
  });

  it("Pause : liste des campagnes Xibo (GET /campaign) en panne → pas de faux « réussi »", async () => {
    const c = await createAndSync();
    await lostEventOnOldContent(c.id);
    b.mock.control({ type: "http", path: "/api/campaign", method: "GET", status: 500 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("failed");
    b.mock.clearFaults();
    // L'événement perdu de l'ancien contenu est toujours diffusé : la tâche ne l'a pas caché.
    expect(onScreen(c.id).length).toBeGreaterThan(0);
  });

  it("Pause : suppression de l'événement perdu en 500 → échec ; nouveau clic, Xibo revenu → plus rien", async () => {
    const c = await createAndSync();
    const { lost } = await lostEventOnOldContent(c.id);
    b.mock.control({ type: "http", path: `/api/schedule/${lost.eventId}`, method: "DELETE", status: 500 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("failed");
    expect(b.mock.state.events.has(lost.eventId)).toBe(true);
    b.mock.clearFaults();
    const again = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(again.job.id)).status).toBe("succeeded");
    expect(onScreen(c.id)).toHaveLength(0);
  });

  it("Pause : suppression de l'événement perdu faite mais réponse perdue (afterHandler) → relance, réussite, rien à l'écran", async () => {
    const c = await createAndSync();
    const { lost } = await lostEventOnOldContent(c.id);
    b.mock.control({
      type: "http",
      path: `/api/schedule/${lost.eventId}`,
      method: "DELETE",
      status: 500,
      afterHandler: true,
      times: 1,
    });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect(onScreen(c.id)).toHaveLength(0);
  });
});

describe("QA T09b tour 3 — suppression / reprise / modification après un événement perdu sur l'ancien contenu", () => {
  it("suppression : l'événement perdu est supprimé AVANT l'ancien contenu ; tout est retiré, la ligne disparaît", async () => {
    const c = await createAndSync();
    const { lost, oldXiboCampaignId } = await lostEventOnOldContent(c.id);
    const others = othersSnapshot(c.id);
    const from = b.mock.requests().length;
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    const calls = b.mock.requests().slice(from).map((r) => `${r.method} ${r.path}`);
    const delLost = calls.indexOf(`DELETE /api/schedule/${lost.eventId}`);
    const delOld = calls.indexOf(`DELETE /api/campaign/${oldXiboCampaignId}`);
    expect(delLost).toBeGreaterThanOrEqual(0);
    expect(delOld).toBeGreaterThan(delLost);
    expect(await row(c.id)).toBeUndefined();
    expect(onScreen(c.id)).toHaveLength(0);
    expect(ourXiboCampaignIds(c.id).size).toBe(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
    expect(othersSnapshot(c.id)).toEqual(others);
  });

  it("suppression : GET /schedule en panne → pas de faux « supprimée », la ligne reste ; Xibo revenu → tout est retiré", async () => {
    const c = await createAndSync();
    await lostEventOnOldContent(c.id);
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 503, skip: 1 });
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("failed");
    expect(await row(c.id)).toBeDefined();
    b.mock.clearFaults();
    const again = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(again.job.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
    expect(onScreen(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
  });

  it("Pause puis Reprendre : un seul événement par écran, tous sur le nouveau contenu, ancien contenu retiré", async () => {
    const c = await createAndSync();
    const { lost, oldXiboCampaignId, newXiboCampaignId } = await lostEventOnOldContent(c.id);
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    const events = onScreen(c.id);
    expect(events.map((e) => e.displayGroupIds[0]).sort()).toEqual(
      [setup.s1.xiboDisplayGroupId, setup.s3.xiboDisplayGroupId].sort(),
    );
    for (const e of events) expect(e.campaignId).toBe(newXiboCampaignId);
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    expect(b.mock.state.campaigns.has(oldXiboCampaignId)).toBe(false);
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(events.map((e) => e.eventId).sort());
  });

  it("nouvelle modification (sans pause) une fois Xibo revenu : un seul événement par écran, l'événement perdu de l'ancien contenu retiré", async () => {
    const c = await createAndSync();
    const { lost, oldXiboCampaignId, newXiboCampaignId } = await lostEventOnOldContent(c.id);
    const { job: u } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id], startTime: "18:00" }), opts());
    await runAll();
    expect((await job(u.id)).status).toBe("succeeded");
    const events = onScreen(c.id);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.displayGroupIds[0])).size).toBe(2);
    for (const e of events) expect(e).toMatchObject({ campaignId: newXiboCampaignId, fromDt: "2026-12-01 18:00:00" });
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    expect(b.mock.state.campaigns.has(oldXiboCampaignId)).toBe(false);
  });

  it("retour aux anciens designs (même signature que l'ancien contenu) : contenu réutilisé, un seul événement par écran", async () => {
    const c = await createAndSync();
    const { oldXiboCampaignId } = await lostEventOnOldContent(c.id);
    // Le commerçant remet les deux designs d'origine : la signature redevient celle de l'ancien contenu.
    const { job: u } = await updateCampaign(b.ctx.a, c.id, form(), opts());
    await runAll();
    expect((await job(u.id)).status).toBe("succeeded");
    const events = onScreen(c.id);
    expect(events.map((e) => e.displayGroupIds[0]).sort()).toEqual(
      [setup.s1.xiboDisplayGroupId, setup.s3.xiboDisplayGroupId].sort(),
    );
    for (const e of events) expect(e.campaignId).toBe(oldXiboCampaignId);
    expect(ourXiboCampaignIds(c.id)).toEqual(new Set([oldXiboCampaignId]));
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(events.map((e) => e.eventId).sort());
  });
});
