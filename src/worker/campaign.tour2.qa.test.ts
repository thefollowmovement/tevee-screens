// QA T09b (tour 2) : re-vérification des corrections du tour 2 et nouveaux cas
// limites de sync_campaign contre le Xibo simulé.
//  - événements dont la réponse s'est perdue et non enregistrés (pause, suppression, horaire changé) ;
//  - nouveau clic Pause / Reprendre après un échec ;
//  - messages d'échec (sans jargon, sans promesse de nouvel essai) ;
//  - deux campagnes qui se chevauchent sur les mêmes écrans ;
//  - événement supprimé à la main, médias réordonnés, panne pendant le nettoyage ;
//  - dates autour des changements d'heure et du Nouvel An envoyées à Xibo en heure murale de Paris.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { CAMPAIGN_MESSAGES, campaignObjectPrefix } from "./jobs/campaign";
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
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup|schedule|campaignId/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recorded = async (id: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, type: "image" | "video" = "image") {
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
    .values({ clientId: b.ids.A, name, type, sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const eventsOfCampaign = (xiboCampaignId: number | null) =>
  [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
const ourCampaigns = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
const ourLayouts = (campaignId: string) =>
  [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(campaignObjectPrefix(campaignId)));
/**
 * T22 : média diffusé par un layout de campagne. Depuis T22 le layout diffuse
 * une playlist dédiée (`type=playlist`) qui contient le média et lui seul.
 */
const mediaOfLayout = (l: { sourceType: string; sourceId: number }) => {
  if (l.sourceType !== "playlist") return undefined;
  const widgets = [...b.mock.state.widgets.values()].filter((w) => w.playlistId === l.sourceId);
  return widgets.length === 1 && widgets[0]!.mediaIds.length === 1 ? widgets[0]!.mediaIds[0] : undefined;
};
const syncJobsOf = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`));

interface Setup {
  s1: typeof screens.$inferSelect;
  s3: typeof screens.$inferSelect;
  m1: typeof media.$inferSelect;
  m2: typeof media.$inferSelect;
}
let setup: Setup;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, "Vitrine");
  const s3 = await prepare(b.ids.screen3, "Caisse");
  setup = { s1, s3, m1: await makeMedia("Promo café"), m2: await makeMedia("Croissants", "video") };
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

async function createAndSync(patch: Partial<CampaignFormInput> = {}) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form(patch), opts());
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return (await row(campaign.id))!;
}

/**
 * Laisse un événement Xibo créé mais NON enregistré en base, et la tâche en
 * échec définitif : la création réussit dans Xibo mais la réponse se perd, et
 * la relecture du calendrier (pour le retrouver) est en panne.
 */
async function leaveUnrecordedEvent() {
  const c = await createAndSync({ screenIds: [setup.s1.id] });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  // 1re lecture (avant la création) laissée passer ; les suivantes (relances) en panne.
  b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 503, skip: 1 });
  const { job: j } = await updateCampaign(b.ctx.a, c.id, form(), opts());
  await runAll();
  const failed = await job(j.id);
  expect(failed.status).toBe("failed");
  b.mock.clearFaults();
  const events = eventsOfCampaign(c.xiboCampaignId);
  expect(events).toHaveLength(2);
  const known = new Set((await recorded(c.id)).map((e) => e.xiboEventId));
  const lost = events.filter((e) => !known.has(e.eventId));
  expect(lost).toHaveLength(1);
  return { c, failed, lost: lost[0]! };
}

describe("QA T09b tour 2 — événements non enregistrés (réponse perdue)", () => {
  it("échec définitif avec un événement non enregistré : message clair, étape non cochée", async () => {
    const { failed } = await leaveUnrecordedEvent();
    expect(failed.error).toBe(CAMPAIGN_MESSAGES.failed);
    expect(failed.error).not.toMatch(JARGON);
    expect(failed.error).not.toMatch(/nouvel essai/i);
    // Jamais de faux « c'est fait » : l'étape des horaires n'est pas marquée réussie.
    expect(failed.steps.find((s) => s.key === "events")?.status).not.toBe("succeeded");
  });

  it("puis Pause : l'événement non enregistré est retiré aussi, plus rien à l'écran", async () => {
    const { c } = await leaveUnrecordedEvent();
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(await recorded(c.id)).toHaveLength(0);
    // Contenu conservé (reprise rapide).
    expect(ourCampaigns(c.id)).toHaveLength(1);
  });

  it("puis Pause puis Reprendre : un seul événement par écran", async () => {
    const { c } = await leaveUnrecordedEvent();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events.map((e) => e.displayGroupIds[0]).sort()).toEqual(
      [setup.s1.xiboDisplayGroupId, setup.s3.xiboDisplayGroupId].sort(),
    );
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(events.map((e) => e.eventId).sort());
  });

  it("puis suppression : l'événement non enregistré est supprimé explicitement, avant la campagne Xibo", async () => {
    const { c, lost } = await leaveUnrecordedEvent();
    const from = b.mock.requests().length;
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    const calls = b.mock.requests().slice(from).map((r) => `${r.method} ${r.path}`);
    const deleteLost = calls.indexOf(`DELETE /api/schedule/${lost.eventId}`);
    const deleteCampaignCall = calls.indexOf(`DELETE /api/campaign/${c.xiboCampaignId}`);
    // Sans dépendre du fait que Xibo efface les événements avec la campagne (à vérifier sur le vrai Xibo).
    expect(deleteLost).toBeGreaterThanOrEqual(0);
    expect(deleteCampaignCall).toBeGreaterThan(deleteLost);
    expect(await row(c.id)).toBeUndefined();
    expect(ourLayouts(c.id)).toHaveLength(0);
  });

  it("puis modification d'horaire : l'événement perdu est repris et mis à jour, pas de doublon", async () => {
    const { c, lost } = await leaveUnrecordedEvent();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "08:00", endTime: "09:30" }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.eventId)).toContain(lost.eventId);
    for (const e of events) expect(e).toMatchObject({ fromDt: "2026-12-01 08:00:00", toDt: "2026-12-01 09:30:00" });
    expect(await recorded(c.id)).toHaveLength(2);
  });

  it("événement perdu sur l'ancien contenu, médias changés (synchro ratée), puis Pause : plus rien à l'écran", async () => {
    const { c, lost } = await leaveUnrecordedEvent();
    // Changement de designs pendant une panne : le nouveau contenu est construit,
    // mais la mise à jour des horaires échoue (la tâche s'arrête avant le nettoyage).
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 503 });
    const { job: u } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id] }), opts());
    await runAll();
    expect((await job(u.id)).status).toBe("failed");
    b.mock.clearFaults();
    expect((await row(c.id))?.xiboCampaignId).not.toBe(c.xiboCampaignId);
    // Xibo répond de nouveau : le commerçant met la campagne en pause.
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    const ours = new Set(ourCampaigns(c.id).map((x) => x.campaignId));
    const stillOnScreen = [...b.mock.state.events.values()].filter((e) => e.campaignId !== null && ours.has(e.campaignId));
    // T93 (avant : « l'ancien contenu existe toujours, le nettoyage n'a jamais tourné ») : une fois les
    // passages retirés, la pause retire aussi l'ancien contenu. L'événement perdu a disparu de Xibo.
    expect(b.mock.state.campaigns.has(c.xiboCampaignId!)).toBe(false);
    expect(b.mock.state.events.has(lost.eventId)).toBe(false);
    // Attendu : aucun passage de la campagne en pause, y compris l'événement perdu
    // (n° lost.eventId) qui vise l'ancien contenu (removeUnrecordedEvents ne regarde que le contenu actuel).
    expect(stillOnScreen.map((e) => e.eventId)).not.toContain(lost.eventId);
    expect(stillOnScreen).toHaveLength(0);
  });

  it("délai dépassé à la création d'un événement (Xibo l'a créé) : la relance le reprend, pas de doublon", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", delayMs: 1500, afterHandler: true, times: 1 });
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const c = (await row(campaign.id))!;
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.displayGroupIds[0])).size).toBe(2);
    expect(await recorded(c.id)).toHaveLength(2);
  });

  it("délai dépassé à la mise à jour d'un horaire (PUT fait, réponse perdue) : relance, valeurs à jour, mêmes événements", async () => {
    const c = await createAndSync();
    const before = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", delayMs: 1500, afterHandler: true, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:30" }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = eventsOfCampaign(c.xiboCampaignId);
    expect(after.map((e) => e.eventId).sort()).toEqual(before);
    for (const e of after) expect(e.fromDt).toBe("2026-12-01 18:30:00");
  });
});

describe("QA T09b tour 2 — nouveau clic après un échec", () => {
  it("Reprendre ratée (Xibo en panne) puis nouveau clic sur Reprendre : les passages reviennent", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 503 });
    const { job: r1 } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    const failed = await job(r1.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toMatch(JARGON);
    expect(failed.error).not.toMatch(/nouvel essai automatique/i);
    expect((await row(c.id))?.status).toBe("active");
    b.mock.clearFaults();
    const again = await resumeCampaign(b.ctx.a, c.id, opts());
    expect(again.job.id).not.toBe(r1.id);
    await runAll();
    expect((await job(again.job.id)).status).toBe("succeeded");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(2);
    expect(await recorded(c.id)).toHaveLength(2);
  });

  it("Pause recliquée pendant que la tâche attend un nouvel essai : la même tâche est réutilisée", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 503, times: 1 });
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(p.id)).status).toBe("pending");
    const again = await pauseCampaign(b.ctx.a, c.id, opts());
    expect(again.job.id).toBe(p.id);
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect((await syncJobsOf(c.id)).filter((j) => j.status !== "succeeded")).toHaveLength(0);
  });

  it("Pause pendant une synchro en cours (envoi ralenti) : à la fin, plus aucun passage à l'écran", async () => {
    const c = await createAndSync();
    await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", delayMs: 200, times: 2 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 80));
    const { job: p } = await pauseCampaign(b.ctx.a, c.id, opts());
    await running;
    await runAll();
    expect((await job(p.id)).status).toBe("succeeded");
    expect((await row(c.id))?.status).toBe("paused");
    expect(eventsOfCampaign(c.xiboCampaignId)).toHaveLength(0);
    expect(await recorded(c.id)).toHaveLength(0);
  });

  it("coupure réseau persistante : échec définitif avec le message clair, rien n'est déclaré fait", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", network: true });
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    await runAll();
    const failed = await job(j.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBe(CAMPAIGN_MESSAGES.failed);
    expect(failed.steps.every((s) => s.status === "succeeded")).toBe(false);
  });
});

describe("QA T09b tour 2 — campagnes qui se chevauchent sur les mêmes écrans", () => {
  it("pause puis suppression de l'une : l'autre et l'événement « toujours » de l'écran ne bougent pas", async () => {
    const x = await createAndSync({ name: "Happy hour" });
    const y = await createAndSync({ name: "Petit-déj", startTime: "18:00", endTime: "20:00", mediaIds: [setup.m1.id] });
    const others = () =>
      [...b.mock.state.events.values()]
        .filter((e) => e.campaignId !== x.xiboCampaignId)
        .map((e) => `${e.eventId}:${e.campaignId}:${e.fromDt}`)
        .sort();
    const yEvents = eventsOfCampaign(y.xiboCampaignId).map((e) => e.eventId).sort();
    expect(yEvents).toHaveLength(2);
    const before = others();
    // Événements « toujours » (layout de l'écran) présents avant.
    expect(before.length).toBeGreaterThan(2);

    await pauseCampaign(b.ctx.a, x.id, opts());
    await runAll();
    expect(eventsOfCampaign(x.xiboCampaignId)).toHaveLength(0);
    expect(others()).toEqual(before);

    await deleteCampaign(b.ctx.a, x.id, opts());
    await runAll();
    expect(await row(x.id)).toBeUndefined();
    expect(others()).toEqual(before);
    expect(eventsOfCampaign(y.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(yEvents);
    expect(ourLayouts(y.id)).toHaveLength(1);
    expect(ourCampaigns(y.id)).toHaveLength(1);
  });
});

describe("QA T09b tour 2 — Xibo modifié à la main, contenu changé", () => {
  it("événement supprimé à la main dans Xibo (404 à la mise à jour) : recréé, un seul par écran, base à jour", async () => {
    const c = await createAndSync();
    const [gone, kept] = eventsOfCampaign(c.xiboCampaignId);
    b.mock.state.events.delete(gone!.eventId);
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "16:00" }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.eventId)).toContain(kept!.eventId);
    expect(events.map((e) => e.eventId)).not.toContain(gone!.eventId);
    expect(new Set(events.map((e) => e.displayGroupIds[0])).size).toBe(2);
    for (const e of events) expect(e.fromDt).toBe("2026-12-01 16:00:00");
    expect((await recorded(c.id)).map((e) => e.xiboEventId).sort()).toEqual(events.map((e) => e.eventId).sort());
  });

  it("mêmes médias dans un autre ordre : nouveau contenu dans le nouvel ordre, mêmes événements, ancien contenu retiré", async () => {
    const c = await createAndSync();
    const eventIds = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [setup.m2.id, setup.m1.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = (await row(c.id))!;
    expect(after.xiboCampaignId).not.toBe(c.xiboCampaignId);
    const layouts = after.xiboLayoutIds.map((id) => b.mock.state.layouts.get(id)!);
    expect(layouts.map(mediaOfLayout)).toEqual([setup.m2.xiboMediaId, setup.m1.xiboMediaId]);
    expect(b.mock.state.campaigns.get(after.xiboCampaignId!)?.layoutIds).toEqual(after.xiboLayoutIds);
    expect(eventsOfCampaign(after.xiboCampaignId).map((e) => e.eventId).sort()).toEqual(eventIds);
    expect(ourCampaigns(c.id)).toHaveLength(1);
    expect(ourLayouts(c.id)).toHaveLength(2);
  });

  it("médias changés et panne pendant le nettoyage de l'ancien contenu : relance, ancien contenu retiré, nouveau diffusé", async () => {
    const c = await createAndSync();
    const m3 = await makeMedia("Tarte");
    b.mock.control({ type: "http", path: "/api/layout/*", method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ mediaIds: [m3.id] }), opts());
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const after = (await row(c.id))!;
    expect(ourCampaigns(c.id).map((x) => x.campaignId)).toEqual([after.xiboCampaignId]);
    expect(ourLayouts(c.id).map(mediaOfLayout)).toEqual([m3.xiboMediaId]);
    expect(eventsOfCampaign(after.xiboCampaignId)).toHaveLength(2);
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === c.xiboCampaignId)).toHaveLength(0);
  });

  it("contenu supprimé à la main pendant la pause, puis reprise : reconstruit, événements vers la nouvelle campagne", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    b.mock.state.campaigns.delete(c.xiboCampaignId!);
    for (const id of c.xiboLayoutIds) {
      const l = b.mock.state.layouts.get(id)!;
      b.mock.state.layouts.delete(id);
      b.mock.state.campaigns.delete(l.campaignId);
    }
    const { job: r } = await resumeCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(r.id)).status).toBe("succeeded");
    const after = (await row(c.id))!;
    expect(b.mock.state.campaigns.has(after.xiboCampaignId!)).toBe(true);
    for (const id of after.xiboLayoutIds) expect(b.mock.state.layouts.has(id)).toBe(true);
    expect(eventsOfCampaign(after.xiboCampaignId)).toHaveLength(2);
  });

  it("une seule fois → certains jours → une seule fois : même événement, récurrence ajoutée puis effacée", async () => {
    const c = await createAndSync({ frequency: "once", startDate: "2026-12-05", endDate: "2026-12-05" });
    const ids = eventsOfCampaign(c.xiboCampaignId).map((e) => e.eventId).sort();
    await updateCampaign(
      b.ctx.a,
      c.id,
      form({ frequency: "weekdays", weekdays: [6, 7], startDate: "2026-12-01", endDate: "2026-12-31" } as Partial<CampaignFormInput>),
      opts(),
    );
    await runAll();
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-05 17:00:00", recurrenceType: "Week", recurrenceRepeatsOn: "6,7", recurrenceRange: "2026-12-31 23:59:59" });
    }
    await updateCampaign(b.ctx.a, c.id, form({ frequency: "once", startDate: "2026-12-06", endDate: "2026-12-06" }), opts());
    await runAll();
    const events = eventsOfCampaign(c.xiboCampaignId);
    expect(events.map((e) => e.eventId).sort()).toEqual(ids);
    for (const e of events) {
      expect(e).toMatchObject({ fromDt: "2026-12-06 17:00:00", toDt: "2026-12-06 19:00:00" });
      expect(e.recurrenceType ?? null).toBeNull();
      expect(e.recurrenceRange ?? null).toBeNull();
      expect(e.recurrenceRepeatsOn ?? null).toBeNull();
    }
  });
});

describe("QA T09b tour 2 — suppression et copie", () => {
  it("double clic sur Supprimer pendant que la tâche tourne : même tâche ; une fois finie, la campagne est introuvable", async () => {
    const c = await createAndSync();
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", delayMs: 200, times: 1 });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 80));
    const again = await deleteCampaign(b.ctx.a, c.id, opts());
    expect(again.job.id).toBe(d.id);
    await running;
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await syncJobsOf(c.id)).toHaveLength(2); // création + suppression
    await expect(deleteCampaign(b.ctx.a, c.id, opts())).rejects.toBeInstanceOf(NotFoundError);
    expect(ourCampaigns(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
  });

  it("suppression d'une campagne en pause : contenu gardé pendant la pause, tout retiré à la suppression", async () => {
    const c = await createAndSync();
    await pauseCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect(ourLayouts(c.id)).toHaveLength(2);
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
    expect(ourCampaigns(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
  });

  it("suppression : panne (500) puis réponse perdue sur la suppression de la campagne Xibo : relance, tout est retiré", async () => {
    const c = await createAndSync();
    b.mock.control({ type: "http", path: "/api/campaign/*", method: "DELETE", status: 500, times: 1 });
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await row(c.id))?.deletingAt).not.toBeNull();
    b.mock.control({ type: "http", path: "/api/campaign/*", method: "DELETE", status: 500, afterHandler: true, times: 1 });
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
    expect(ourCampaigns(c.id)).toHaveLength(0);
    expect(ourLayouts(c.id)).toHaveLength(0);
  });

  it("suppression alors que la campagne Xibo et ses layouts ont été supprimés à la main : la suppression aboutit", async () => {
    const c = await createAndSync();
    b.mock.state.campaigns.delete(c.xiboCampaignId!);
    for (const id of c.xiboLayoutIds) {
      const l = b.mock.state.layouts.get(id)!;
      b.mock.state.layouts.delete(id);
      b.mock.state.campaigns.delete(l.campaignId);
    }
    const { job: d } = await deleteCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect((await job(d.id)).status).toBe("succeeded");
    expect(await row(c.id)).toBeUndefined();
  });

  it("copie d'une campagne en cours de diffusion : rien de nouveau dans Xibo, copie sans identifiants Xibo", async () => {
    const c = await createAndSync();
    const before = { e: b.mock.state.events.size, c: b.mock.state.campaigns.size, l: b.mock.state.layouts.size };
    const copy = await duplicateCampaign(b.ctx.a, c.id, opts());
    await runAll();
    expect({ e: b.mock.state.events.size, c: b.mock.state.campaigns.size, l: b.mock.state.layouts.size }).toEqual(before);
    expect(copy).toMatchObject({ status: "paused", xiboCampaignId: null, xiboContentKey: null, xiboLayoutIds: [] });
    expect(await recorded(copy.id)).toHaveLength(0);
    expect(await syncJobsOf(copy.id)).toHaveLength(0);
  });
});

describe("QA T09b tour 2 — isolation pendant une synchro", () => {
  it("le client B ne voit pas la tâche de A, ne peut ni la relancer ni bloquer la synchro de A", async () => {
    const c = await createAndSync();
    const { job: j } = await updateCampaign(b.ctx.a, c.id, form({ startTime: "18:00" }), opts());
    await expect(data.jobs.get(b.ctx.b, j.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.jobs.list(b.ctx.b)).map((x) => x.id)).not.toContain(j.id);
    await expect(
      data.jobs.create(b.ctx.b, { type: "sync_campaign", clientId: b.ids.A, payload: { campaignId: c.id } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(pauseCampaign(b.ctx.b, c.id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(resumeCampaign(b.ctx.b, c.id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(deleteCampaign(b.ctx.b, c.id, opts())).rejects.toBeInstanceOf(NotFoundError);
    // Une tâche de B visant la campagne de A (écrite en base) ne bloque pas la tâche de A.
    await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.B, type: "sync_campaign", createdByRole: "admin", payload: { campaignId: c.id, syncRequests: 0 } });
    expect((await job(j.id)).payload).toMatchObject({ syncRequests: 0 });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await row(c.id))?.status).toBe("active");
    for (const e of eventsOfCampaign(c.xiboCampaignId)) expect(e.fromDt).toBe("2026-12-01 18:00:00");
  });

  it("index unique : deux tâches actives du même client pour la même campagne sont refusées par la base", async () => {
    const c = await createAndSync();
    const insert = (clientId: string) =>
      b.handle.db.insert(jobs).values({ clientId, type: "sync_campaign", createdByRole: "admin", payload: { campaignId: c.id } });
    await insert(b.ids.A);
    await expect(insert(b.ids.A)).rejects.toThrow();
    await expect(insert(b.ids.B)).resolves.toBeDefined();
  });
});

describe("QA T09b tour 2 — dates envoyées à Xibo (heure murale de Paris)", () => {
  it("une seule fois sur la nuit du passage à l'heure d'hiver (24→25/10/2026, 22:00→06:00)", async () => {
    const c = await createAndSync({ frequency: "once", startDate: "2026-10-24", endDate: "2026-10-25", startTime: "22:00", endTime: "06:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-10-24 22:00:00", toDt: "2026-10-25 06:00:00", syncTimezone: 0 });
      expect(e.recurrenceType ?? null).toBeNull();
    }
  });

  it("une seule fois sur la nuit du passage à l'heure d'été (27→28/03/2027, 23:00→04:00)", async () => {
    const c = await createAndSync({ frequency: "once", startDate: "2027-03-27", endDate: "2027-03-28", startTime: "23:00", endTime: "04:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2027-03-27 23:00:00", toDt: "2027-03-28 04:00:00" });
    }
  });

  it("tous les jours à travers le 28/03/2027 : heures murales, fin le dernier jour à 23:59:59", async () => {
    const c = await createAndSync({ startDate: "2027-03-20", endDate: "2027-04-05", startTime: "08:00", endTime: "10:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2027-03-20 08:00:00", toDt: "2027-03-20 10:00:00", recurrenceType: "Day", recurrenceRange: "2027-04-05 23:59:59" });
    }
  });

  it("le dimanche seulement, premier dimanche = jour du changement d'heure (25/10/2026)", async () => {
    const c = await createAndSync({
      frequency: "weekdays",
      weekdays: [7],
      startDate: "2026-10-22",
      endDate: "2026-11-30",
      startTime: "10:00",
      endTime: "12:00",
    } as Partial<CampaignFormInput>);
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-10-25 10:00:00", toDt: "2026-10-25 12:00:00", recurrenceRepeatsOn: "7" });
    }
  });

  it("Nouvel An : du 31/12/2026 22:00 au 01/01/2027 02:00", async () => {
    const c = await createAndSync({ frequency: "once", startDate: "2026-12-31", endDate: "2027-01-01", startTime: "22:00", endTime: "02:00" });
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-31 22:00:00", toDt: "2027-01-01 02:00:00" });
    }
  });

  it("toute la journée, tous les jours : de 00:00 au lendemain 00:00", async () => {
    const c = await createAndSync({ allDay: true, startTime: null, endTime: null } as Partial<CampaignFormInput>);
    for (const e of eventsOfCampaign(c.xiboCampaignId)) {
      expect(e).toMatchObject({ fromDt: "2026-12-01 00:00:00", toDt: "2026-12-02 00:00:00", recurrenceType: "Day" });
    }
  });
});
