// QA T21 : le vrai Xibo 4.5.6 répond à `PUT /schedule/{eventId}` sans renvoyer
// l'événement (le simulé répond `[]`). Parcours complets contre le Xibo simulé :
// - campagne : création → horaire → ajout d'un écran → retrait d'un écran →
//   changement de design → pause → reprise → suppression, avec chaque forme de
//   réponse sans objet (`[]`, corps vide, 204, objet sans eventId) ; à chaque
//   étape : « à jour », un seul événement par écran, rien touché chez le client B
//   ni sur les événements « toujours » des écrans ;
// - réponses anormales vues par le worker (autre id, liste non vide, HTML) :
//   échec visible, sans doublon ni suppression ; 401 → nouveau jeton ; délai et
//   réponse perdue → reprise sans doublon ;
// - PUT qui répond `[]` mais que Xibo a ignoré : risque documenté (`it.fails`) ;
// - diffusion express : reprise partielle par PUT avec chaque forme de réponse,
//   puis « Arrêter ».
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { listCampaignRows } from "@/server/campaigns/overview";
import {
  createCampaign,
  deleteCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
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
const HOUR = 3_600_000;
/** Message montré au commerçant : ni jargon Xibo, ni code HTTP. */
const JARGON = /xibo|eventId|schedule|http|\b[1-5]\d\d\b|token|jeton|displaygroup|layout|<html/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const recorded = async (id: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id));
const allEvents = () => [...b.mock.state.events.values()].map((e) => structuredClone(e));
const schedulePuts = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "PUT" && /^\/api\/schedule\/\d+$/.test(r.path))
    .map((r) => Number(r.path.split("/").pop()));
const schedulePosts = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "POST" && r.path === "/api/schedule").length;

/** Campagnes Xibo (contenus) d'une campagne Tevee, retrouvées par leur nom. */
const contentIdsOf = (campaignId: string) =>
  new Set(
    [...b.mock.state.campaigns.values()]
      .filter((x) => x.isLayoutSpecific === 0 && (x.name ?? "").startsWith(`tevee-campagne-${campaignId}-`))
      .map((x) => x.campaignId),
  );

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

async function syncState(ctx: Bench["ctx"]["a"], campaignId: string) {
  return (await listCampaignRows(ctx, NOW, { data, library: [] })).find((r) => r.id === campaignId)?.sync;
}

async function expectUpToDate(campaignId: string, jobId: string) {
  const done = await job(jobId);
  expect(done.error).toBeNull();
  expect(done.status).toBe("succeeded");
  expect(await syncState(b.ctx.a, campaignId)).toBeNull();
}

// ---------------------------------------------------------------------------
describe("QA T21 — parcours complet d'une campagne, PUT /schedule sans objet", () => {
  let s1: typeof screens.$inferSelect;
  let s2: typeof screens.$inferSelect;
  let s3: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  let m2: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    m1 = await makeMedia("Promo café", b.ids.A);
    m2 = await makeMedia("Menu midi", b.ids.A);
  });

  const formA = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds: [m1.id],
    screenIds: [s1.id],
    ...patch,
  });

  // `null` = pas de panne : réponse exacte du simulé (`[]`).
  const variantes: [titre: string, reponse: { status: number; body: string } | null][] = [
    ["[] (simulé, comme Xibo 4.5.6)", null],
    ["200 corps vide", { status: 200, body: "" }],
    ["204 sans corps", { status: 204, body: "" }],
    ["objet sans eventId", { status: 200, body: '{"message":"Edited"}' }],
    ["objet vide", { status: 200, body: "{}" }],
  ];

  it.each(variantes)("réponse %s : chaque étape est « à jour », jamais de doublon, rien chez B", async (_titre, reponse) => {
    if (reponse) {
      // Xibo fait la modification, puis répond sans objet.
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", ...reponse, contentType: "application/json", afterHandler: true });
    }

    // Campagne de B sur son écran : ne doit jamais bouger.
    const pain = await makeMedia("Pain", b.ids.B);
    const { campaign: campB } = await createCampaign(
      b.ctx.b,
      { ...formA(), name: "Pain chaud", mediaIds: [pain.id], screenIds: [s2.id] },
      { data, now: NOW },
    );
    await runAll();
    expect((await recorded(campB.id))).toHaveLength(1);

    const s1Group = s1.xiboDisplayGroupId!;
    const s3Group = s3.xiboDisplayGroupId!;

    // Tout ce qui n'appartient pas à la campagne de A (événements « toujours », campagne de B).
    let idA = "";
    const outside = () => allEvents().filter((e) => !contentIdsOf(idA).has(e.campaignId ?? -1));
    const before = outside();
    expect(before.length).toBeGreaterThanOrEqual(4); // 3 « toujours » + la campagne de B

    /** Événements de la campagne de A par groupe : exactement un par écran attendu. */
    const expectOnePerScreen = async (groups: number[]) => {
      const c = (await campaignRow(idA))!;
      const evs = allEvents().filter((e) => contentIdsOf(idA).has(e.campaignId ?? -1));
      expect(evs.map((e) => e.displayGroupIds).sort()).toEqual(groups.map((g) => [g]).sort());
      for (const e of evs) expect(e.campaignId).toBe(c.xiboCampaignId);
      const rec = await recorded(idA);
      expect(rec.map((r) => r.xiboEventId).sort()).toEqual(evs.map((e) => e.eventId).sort());
      return evs;
    };
    const expectNothingElseTouched = () => expect(outside()).toEqual(before);
    const ownedEventIds = () => new Set(allEvents().filter((e) => contentIdsOf(idA).has(e.campaignId ?? -1)).map((e) => e.eventId));

    // 1. Création.
    const { campaign, job: created } = await createCampaign(b.ctx.a, formA(), { data, now: NOW });
    idA = campaign.id;
    await runAll();
    await expectUpToDate(idA, created.id);
    const [first] = await expectOnePerScreen([s1Group]);
    expectNothingElseTouched();

    // 2. Modification de l'horaire : même événement, modifié par PUT.
    let from = b.mock.requests().length;
    const { job: horaire } = await updateCampaign(b.ctx.a, idA, formA({ startTime: "18:00", endTime: "20:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(idA, horaire.id);
    expect(schedulePuts(from)).toEqual([first!.eventId]);
    expect(schedulePosts(from)).toBe(0);
    const [apresHoraire] = await expectOnePerScreen([s1Group]);
    expect(apresHoraire).toMatchObject({ eventId: first!.eventId, fromDt: "2026-12-01 18:00:00", toDt: "2026-12-01 20:00:00" });
    expectNothingElseTouched();

    // 3. Ajout d'un écran : PUT sur l'existant, création pour le nouveau.
    from = b.mock.requests().length;
    const { job: ajout } = await updateCampaign(b.ctx.a, idA, formA({ startTime: "18:00", endTime: "20:00", screenIds: [s1.id, s3.id] }), {
      data,
      now: NOW,
    });
    await runAll();
    await expectUpToDate(idA, ajout.id);
    expect(schedulePuts(from)).toEqual([first!.eventId]);
    expect(schedulePosts(from)).toBe(1);
    const deux = await expectOnePerScreen([s1Group, s3Group]);
    expectNothingElseTouched();

    // 4. Retrait d'un écran : son événement est supprimé, l'autre modifié par PUT.
    from = b.mock.requests().length;
    const { job: retrait } = await updateCampaign(b.ctx.a, idA, formA({ startTime: "18:00", endTime: "20:00", screenIds: [s3.id] }), {
      data,
      now: NOW,
    });
    await runAll();
    await expectUpToDate(idA, retrait.id);
    const restant = deux.find((e) => e.displayGroupIds[0] === s3Group)!;
    expect(schedulePuts(from)).toEqual([restant.eventId]);
    expect(schedulePosts(from)).toBe(0);
    expect(b.mock.state.events.has(first!.eventId)).toBe(false);
    await expectOnePerScreen([s3Group]);
    expectNothingElseTouched();

    // 5. Changement de design : nouveau contenu, le MÊME événement pointe dessus.
    const oldContent = (await campaignRow(idA))!.xiboCampaignId;
    from = b.mock.requests().length;
    const { job: design } = await updateCampaign(
      b.ctx.a,
      idA,
      formA({ startTime: "18:00", endTime: "20:00", screenIds: [s3.id], mediaIds: [m2.id] }),
      { data, now: NOW },
    );
    await runAll();
    await expectUpToDate(idA, design.id);
    const newContent = (await campaignRow(idA))!.xiboCampaignId;
    expect(newContent).not.toBe(oldContent);
    expect(b.mock.state.campaigns.has(oldContent!)).toBe(false); // ancien contenu nettoyé
    expect(schedulePuts(from)).toEqual([restant.eventId]);
    expect(schedulePosts(from)).toBe(0);
    const [apresDesign] = await expectOnePerScreen([s3Group]);
    expect(apresDesign).toMatchObject({ eventId: restant.eventId, campaignId: newContent });
    expectNothingElseTouched();

    // 6. Pause : plus aucun événement.
    const { job: pause } = await pauseCampaign(b.ctx.a, idA, { data, now: NOW });
    await runAll();
    await expectUpToDate(idA, pause.id);
    expect(ownedEventIds().size).toBe(0);
    expect(await recorded(idA)).toHaveLength(0);
    expectNothingElseTouched();

    // 7. Reprise : recréé, un seul.
    const { job: reprise } = await resumeCampaign(b.ctx.a, idA, { data, now: NOW });
    await runAll();
    await expectUpToDate(idA, reprise.id);
    await expectOnePerScreen([s3Group]);
    expectNothingElseTouched();

    // 8. Modification après reprise : encore PUT, toujours un seul.
    from = b.mock.requests().length;
    const { job: apresReprise } = await updateCampaign(
      b.ctx.a,
      idA,
      formA({ startTime: "07:00", endTime: "09:00", screenIds: [s3.id], mediaIds: [m2.id], mode: "rotation" }),
      { data, now: NOW },
    );
    await runAll();
    await expectUpToDate(idA, apresReprise.id);
    expect(schedulePuts(from)).toHaveLength(1);
    const [fin] = await expectOnePerScreen([s3Group]);
    expect(fin).toMatchObject({ fromDt: "2026-12-01 07:00:00", toDt: "2026-12-01 09:00:00", isPriority: 0 });
    expectNothingElseTouched();

    // 9. Suppression : plus rien de la campagne de A dans Xibo, la ligne disparaît.
    const { job: suppr } = await deleteCampaign(b.ctx.a, idA, { data, now: NOW });
    await runAll();
    expect((await job(suppr.id)).status).toBe("succeeded");
    expect(await campaignRow(idA)).toBeUndefined();
    expect(contentIdsOf(idA).size).toBe(0);
    expect(allEvents()).toEqual(before);

    // Seuls les événements de la campagne de A ont reçu un PUT dans tout le parcours.
    const outsideIds = new Set(before.map((e) => e.eventId));
    expect(schedulePuts(0).filter((id) => outsideIds.has(id))).toEqual([]);
    expect((await syncState(b.ctx.b, campB.id))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("QA T21 — réponses anormales à PUT /schedule vues par le worker", () => {
  let s1: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    m1 = await makeMedia("Promo café", b.ids.A);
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
    mediaIds: [m1.id],
    screenIds: [s1.id],
    ...patch,
  });

  async function created() {
    const { campaign } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    const ev = (await recorded(campaign.id))[0]!;
    return { id: campaign.id, eventId: ev.xiboEventId };
  }

  it("objet qui porte le MÊME eventId écrit en texte : « à jour »", async () => {
    const { id, eventId } = await created();
    b.mock.control({
      type: "http",
      path: `/api/schedule/${eventId}`,
      method: "PUT",
      body: JSON.stringify({ eventId: String(eventId), fromDt: "x" }),
      contentType: "application/json",
      afterHandler: true,
    });
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it.each([
    ["eventId d'un autre événement, en texte", (id: number) => JSON.stringify({ eventId: String(id + 1) })],
    ["eventId texte non numérique", () => '{"eventId":"abc"}'],
    ["liste non vide", (id: number) => JSON.stringify([{ eventId: id }])],
    ["liste de nombres", () => "[1]"],
    ["null", () => "null"],
    ["texte JSON", () => '"ok"'],
  ])("réponse « %s » : échec visible sans jargon, aucun doublon ni suppression", async (_titre, body) => {
    const { id, eventId } = await created();
    const avant = allEvents();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: body(eventId), contentType: "application/json" });
    const from = b.mock.requests().length;
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00" }), { data, now: NOW });
    await runAll();
    const fini = await job(j.id);
    expect(fini.status).toBe("failed");
    expect(fini.error ?? "").not.toMatch(JARGON);
    const sync = await syncState(b.ctx.a, id);
    expect(sync?.kind).toBe("failed");
    expect(JSON.stringify(sync)).not.toMatch(JARGON);
    // Ni création de remplacement, ni suppression : l'événement est intact.
    expect(schedulePosts(from)).toBe(0);
    expect(b.mock.requests().slice(from).filter((r) => r.method === "DELETE" && r.path.startsWith("/api/schedule"))).toEqual([]);
    expect(allEvents()).toEqual(avant);
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual([eventId]);
    // Le détail technique est au journal du worker (pour Mehdi).
    expect(b.logs.some((l) => l.message.includes("PUT /schedule/{eventId}"))).toBe(true);
  });

  it("page HTML (proxy, maintenance) avec un 200 : échec visible, rien de cassé", async () => {
    const { id, eventId } = await created();
    const avant = allEvents();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "<html><body>Maintenance</body></html>", contentType: "text/html" });
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00" }), { data, now: NOW });
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await syncState(b.ctx.a, id))?.kind).toBe("failed");
    expect(allEvents()).toEqual(avant);
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual([eventId]);
  });

  it("réponse anormale une seule fois puis `[]` : la tâche réessaie et passe « à jour »", async () => {
    const { id, eventId } = await created();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "[1]", contentType: "application/json", times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
    expect([...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!) && e.eventTypeId !== 1)).toHaveLength(1);
  });

  it("401 sur le PUT (jeton expiré) : nouveau jeton, modification faite, « à jour » dès le premier essai", async () => {
    const { id, eventId } = await created();
    b.mock.control({ type: "expireTokens" });
    const jetons = () => b.mock.requests().filter((r) => r.path === "/api/authorize/access_token").length;
    const avant = jetons();
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect((await job(j.id)).attempts).toBe(0);
    expect(jetons()).toBe(avant + 1);
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it("401 injecté une fois sur PUT /schedule : nouveau jeton puis même PUT, « à jour »", async () => {
    const { id, eventId } = await created();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 401, times: 1 });
    const from = b.mock.requests().length;
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect(schedulePuts(from)).toEqual([eventId, eventId]);
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it("modification faite mais réponse trop lente (délai dépassé) : nouvel essai, « à jour », un seul événement", async () => {
    const { id, eventId } = await created();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", delayMs: 1300, afterHandler: true, times: 1 });
    const from = b.mock.requests().length;
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect(schedulePosts(from)).toBe(0);
    expect(schedulePuts(from)).toEqual([eventId, eventId]);
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual([eventId]);
  });

  it("modification faite mais 500 en réponse : nouvel essai, « à jour », un seul événement", async () => {
    const { id, eventId } = await created();
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500, afterHandler: true, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual([eventId]);
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it("création dont la réponse s'est perdue : l'événement est repris par PUT `[]`, un seul, « à jour »", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const from = b.mock.requests().length;
    const { campaign, job: j } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    await expectUpToDate(campaign.id, j.id);
    const rec = await recorded(campaign.id);
    expect(rec).toHaveLength(1);
    expect(schedulePuts(from)).toEqual([rec[0]!.xiboEventId]);
    const c = (await campaignRow(campaign.id))!;
    expect([...b.mock.state.events.values()].filter((e) => e.campaignId === c.xiboCampaignId).map((e) => e.eventId)).toEqual([
      rec[0]!.xiboEventId,
    ]);
  });

  it("deux écrans : PUT `[]` sur le 1er, panne 500 (non appliquée) sur le 2e → nouvel essai, les deux modifiés, aucun doublon", async () => {
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const { campaign } = await createCampaign(b.ctx.a, form({ screenIds: [s1.id, s3.id] }), { data, now: NOW });
    await runAll();
    const ids = (await recorded(campaign.id)).map((r) => r.xiboEventId).sort();
    expect(ids).toHaveLength(2);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", status: 500, skip: 1, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form({ screenIds: [s1.id, s3.id], startTime: "08:00", endTime: "09:00" }), {
      data,
      now: NOW,
    });
    await runAll();
    await expectUpToDate(campaign.id, j.id);
    expect((await job(j.id)).attempts).toBe(1);
    expect((await recorded(campaign.id)).map((r) => r.xiboEventId).sort()).toEqual(ids);
    for (const id of ids) expect(b.mock.state.events.get(id)).toMatchObject({ fromDt: "2026-12-01 08:00:00", toDt: "2026-12-01 09:00:00" });
  });

  it("événement supprimé à la main dans Xibo : 404 sur le PUT → recréé, un seul", async () => {
    const { id, eventId } = await created();
    b.mock.state.events.delete(eventId);
    const { job: j } = await updateCampaign(b.ctx.a, id, form({ startTime: "08:00", endTime: "09:00" }), { data, now: NOW });
    await runAll();
    await expectUpToDate(id, j.id);
    const rec = await recorded(id);
    expect(rec).toHaveLength(1);
    expect(rec[0]!.xiboEventId).not.toBe(eventId);
    expect(b.mock.state.events.get(rec[0]!.xiboEventId)).toMatchObject({ fromDt: "2026-12-01 08:00:00" });
  });

  it("changement d'heure (dimanche 29 mars 2026, 01:00 → 04:00) : PUT `[]`, heures de Paris gardées, même événement", async () => {
    const { id, eventId } = await created();
    const { job: j } = await updateCampaign(
      b.ctx.a,
      id,
      form({ frequency: "once", startDate: "2026-03-29", endDate: "2026-03-29", startTime: "01:00", endTime: "04:00" }),
      { data, now: new Date("2026-03-01T10:00:00Z") },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-03-29 01:00:00", toDt: "2026-03-29 04:00:00" });
    expect((await recorded(id)).map((r) => r.xiboEventId)).toEqual([eventId]);
  });
});

// ---------------------------------------------------------------------------
describe("QA T21 — PUT qui répond `[]` mais que Xibo a ignoré (risque : aucune relecture)", () => {
  let s1: typeof screens.$inferSelect;
  let m1: typeof media.$inferSelect;
  let m2: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    m1 = await makeMedia("Promo café", b.ids.A);
    m2 = await makeMedia("Menu midi", b.ids.A);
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
    mediaIds: [m1.id],
    screenIds: [s1.id],
    ...patch,
  });

  async function ignoredPut(patch: Partial<CampaignFormInput>) {
    const { campaign } = await createCampaign(b.ctx.a, form(), { data, now: NOW });
    await runAll();
    const eventId = (await recorded(campaign.id))[0]!.xiboEventId;
    // Xibo répond `[]` (200) SANS appliquer la modification (pas d'afterHandler).
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "[]", contentType: "application/json" });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form(patch), { data, now: NOW });
    await runAll();
    return { id: campaign.id, eventId, jobId: j.id };
  }

  it("constat actuel : la campagne est déclarée « à jour » alors que Xibo a gardé l'ancien horaire", async () => {
    const { id, eventId, jobId } = await ignoredPut({ startTime: "08:00", endTime: "09:00" });
    expect(b.mock.state.events.get(eventId)).toMatchObject({ fromDt: "2026-12-01 17:00:00", toDt: "2026-12-01 19:00:00" });
    expect((await job(jobId)).status).toBe("succeeded");
    expect(await syncState(b.ctx.a, id)).toBeNull();
  });

  // Risque documenté (non bloquant, conforme au brief T21 : le code ne relit pas
  // l'événement après un PUT). Si un jour la synchro relit l'événement, ce test
  // passera et `it.fails` le signalera : le remplacer alors par `it`.
  it.fails("souhaité : un PUT ignoré par Xibo (horaire inchangé) ne doit pas finir en « à jour »", async () => {
    const { id, jobId } = await ignoredPut({ startTime: "08:00", endTime: "09:00" });
    const fini = await job(jobId);
    const sync = await syncState(b.ctx.a, id);
    expect(fini.status === "succeeded" && sync === null).toBe(false);
  });

  it.fails("souhaité : changement de design ignoré par Xibo → la campagne ne doit pas finir « à jour » sans événement", async () => {
    const { id, jobId } = await ignoredPut({ mediaIds: [m2.id] });
    // L'événement visait l'ancien contenu, supprimé au nettoyage : l'écran n'a plus la campagne.
    const c = (await campaignRow(id))!;
    const visible = [...b.mock.state.events.values()].filter((e) => e.campaignId === c.xiboCampaignId);
    const fini = await job(jobId);
    expect(visible.length === 0 && fini.status === "succeeded").toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("QA T21 — diffusion express qui repasse par PUT /schedule", () => {
  let s1: typeof screens.$inferSelect;
  let s3: typeof screens.$inferSelect;
  let promo: typeof media.$inferSelect;
  let soldes: typeof media.$inferSelect;
  beforeEach(async () => {
    s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    promo = await makeMedia("Promo", b.ids.A);
    soldes = await makeMedia("Soldes", b.ids.A);
  });
  const expressRow = async (id: string) =>
    (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
  const expressEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);

  async function launch(mediaId: string, screenIds: string[], now: Date) {
    b.shift(now.getTime() - Date.now());
    return createExpressBroadcast(b.ctx.a, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }

  it.each([
    ["[] (simulé)", null],
    ["204 sans corps", { status: 204, body: "" }],
    ["objet sans eventId", { status: 200, body: '{"message":"ok"}' }],
  ] as const)("reprise partielle, PUT répond %s : les deux « en cours », un événement par diffusion, puis « Arrêter »", async (_t, reponse) => {
    const t0 = new Date();
    const a = await launch(promo.id, [s1.id, s3.id], t0);
    await runAll();
    const aEventId = (await expressRow(a.broadcast.id)).xiboEventId!;
    if (reponse) {
      b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", ...reponse, contentType: "application/json", afterHandler: true });
    }
    const from = b.mock.requests().length;
    const second = await launch(soldes.id, [s3.id], new Date(t0.getTime() + 60_000));
    await runAll();
    expect(schedulePuts(from)).toContain(aEventId);
    expect(await expressRow(a.broadcast.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(b.mock.state.events.get(aEventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
    const bEventId = (await expressRow(second.broadcast.id)).xiboEventId!;
    expect((await expressRow(second.broadcast.id)).status).toBe("active");
    expect(expressEvents().map((e) => e.eventId).sort()).toEqual([aEventId, bEventId].sort());
    for (const r of await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))) expect(r.status).toBe("succeeded");

    // « Arrêter » la première : son événement (modifié par PUT) disparaît, la seconde reste.
    const { job: stop } = await cancelExpressBroadcast(b.ctx.a, a.broadcast.id, { data, now: new Date(t0.getTime() + 120_000) });
    b.shift(t0.getTime() + 120_000 - Date.now());
    await runAll();
    expect((await job(stop.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(expressEvents().map((e) => e.eventId)).toEqual([bEventId]);
  });

  it("reprise partielle, PUT répond une page HTML : échec visible, pas d'événement en double", async () => {
    const t0 = new Date();
    const a = await launch(promo.id, [s1.id, s3.id], t0);
    await runAll();
    const aEventId = (await expressRow(a.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "PUT", body: "<html>Bad gateway</html>", contentType: "text/html" });
    await launch(soldes.id, [s3.id], new Date(t0.getTime() + 60_000));
    await runAll();
    const failed = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter((r) => r.status === "failed");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    for (const f of failed) expect(f.error ?? "").not.toMatch(JARGON);
    // L'événement de la 1re n'est ni dupliqué ni supprimé.
    expect(expressEvents().filter((e) => e.eventId === aEventId)).toHaveLength(1);
    expect(expressEvents().filter((e) => e.displayGroupIds.includes(s1.xiboDisplayGroupId!))).toHaveLength(1);
  });

  it("reprise partielle avec jeton expiré : nouveau jeton, PUT fait, les deux « en cours »", async () => {
    const t0 = new Date();
    const a = await launch(promo.id, [s1.id, s3.id], t0);
    await runAll();
    const aEventId = (await expressRow(a.broadcast.id)).xiboEventId!;
    b.mock.control({ type: "expireTokens" });
    const second = await launch(soldes.id, [s3.id], new Date(t0.getTime() + 60_000));
    await runAll();
    expect(await expressRow(a.broadcast.id)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect((await expressRow(second.broadcast.id)).status).toBe("active");
    expect(b.mock.state.events.get(aEventId)?.displayGroupIds).toEqual([s1.xiboDisplayGroupId]);
  });
});
