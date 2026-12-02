// T13a — tests QA (cas limites) de la réconciliation base ↔ Xibo, contre le
// Xibo simulé : faux écarts / écarts manqués, tâches en cours, alertes
// traitées puis écart persistant, Xibo en panne puis revenu, vérifications
// qui se chevauchent, arrêt au milieu, visibilité (client, gérant, admin
// « dans l'espace »).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  resumeCampaign,
  pauseCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, getScreenContent, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createWorkerLoop } from "./loop";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const driftAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT));
const openDrifts = async () => (await driftAlerts()).filter((a) => !a.resolved);
const keysOf = (rows: { details: Record<string, unknown> }[]) => rows.map((a) => String(a.details.key)).sort();

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId = b.ids.A) {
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

async function publish(ctx: AccessContext, screenId: string) {
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
}

const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);
const eventsOfGroup = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));

function addManualWidget(playlistId: number, mediaIds: number[]) {
  const widgetId = nextId(b.mock.state, "widget");
  b.mock.state.widgets.set(widgetId, {
    widgetId,
    playlistId,
    type: "image",
    name: null,
    duration: 10,
    useDuration: 1,
    displayOrder: 99,
    fromDt: null,
    toDt: null,
    deleteOnExpiry: 0,
    mediaIds,
  });
  return widgetId;
}

function addManualEvent(groupId: number, eventId = nextId(b.mock.state, "event")) {
  b.mock.state.events.set(eventId, {
    eventId,
    eventTypeId: 1,
    campaignId: 4242,
    displayGroupIds: [groupId],
    fromDt: null,
    toDt: null,
    isPriority: 0,
    displayOrder: 0,
    dayPartId: 2,
    syncTimezone: 0,
    recurrenceType: null,
    recurrenceDetail: null,
    recurrenceRange: null,
    recurrenceRepeatsOn: null,
  });
  return eventId;
}

/**
 * Horloge du worker fixée dans la période de `campaignForm` (décembre 2026),
 * à appeler avant de créer la campagne : sinon, passé le 31/12/2026, la
 * campagne serait « terminée » et le test dépendrait de la date réelle.
 */
const inCampaignPeriod = () => b.shift(Date.parse("2026-12-10T12:00:00Z") - Date.now());
const campaignForm = (mediaId: string, screenIds: string[]): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
});

describe("QA T13a — contenu publié (widgets)", () => {
  it("même média publié deux fois : conforme ; une occurrence supprimée → « 1 sur 2 » manquant ; remise → fermée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    await publish(b.ctx.a, s1.id);
    expect(widgetsOf(s1.xiboPlaylistId!)).toHaveLength(2);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    const [w] = widgetsOf(s1.xiboPlaylistId!);
    b.mock.state.widgets.delete(w!.widgetId);
    await reconcileScreens(b.deps);
    const open = await openDrifts();
    expect(keysOf(open)).toEqual([`widget_missing:${promo.xiboMediaId}`]);
    expect(open[0]!.message).toContain("1 sur 2");

    b.mock.state.widgets.set(w!.widgetId, w!);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("même média publié une fois mais présent deux fois dans Xibo → une occurrence « en trop »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    await publish(b.ctx.a, s1.id);
    const extra = addManualWidget(s1.xiboPlaylistId!, [promo.xiboMediaId!]);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`widget_extra:${extra}`]);
  });

  it("playlist publiée vide (dernier élément retiré puis publié) : conforme ; widget ajouté à la main → en trop", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    await publish(b.ctx.a, s1.id);
    const { items } = await getScreenContent(b.ctx.a, s1.id, data);
    await removeScreenItem(b.ctx.a, items[0]!.id, data);
    await publish(b.ctx.a, s1.id);
    expect(widgetsOf(s1.xiboPlaylistId!)).toEqual([]);
    expect((await screenRow(s1.id)).publishedItems).toEqual([]);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    const extra = addManualWidget(s1.xiboPlaylistId!, [promo.xiboMediaId!]);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`widget_extra:${extra}`]);
  });

  it("widget sans média (ex. texte ajouté dans Xibo) → en trop", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const extra = addManualWidget(s1.xiboPlaylistId!, []);
    await reconcileScreens(b.deps);
    const [a] = await openDrifts();
    expect(a!.details.key).toBe(`widget_extra:${extra}`);
    expect(a!.message).toContain("sans média");
  });
});

describe("QA T13a — campagnes", () => {
  it("campagne modifiée (un écran retiré) juste avant la vérification : ni faux écart avant la synchro, ni orphelin après", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const promo = await makeMedia("Promo");
    const now = new Date("2026-10-01T10:00:00Z");
    inCampaignPeriod();
    const { campaign } = await createCampaign(b.ctx.a, campaignForm(promo.id, [s1.id, s3.id]), { data, now });
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    await updateCampaign(b.ctx.a, campaign.id, campaignForm(promo.id, [s1.id]), { data, now });
    // Synchro pas encore faite : l'événement est encore sur la Caisse.
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    // Synchro faite : rien sur la Caisse, la Vitrine garde son passage.
    expect(eventsOfGroup(s3.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5)).toEqual([]);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    expect(await driftAlerts()).toEqual([]);
  });

  it("campagne en pause puis reprise : rien pendant les synchros, conforme après ; passage supprimé ensuite → alerte", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const now = new Date("2026-10-01T10:00:00Z");
    inCampaignPeriod();
    const { campaign } = await createCampaign(b.ctx.a, campaignForm(promo.id, [s1.id]), { data, now });
    await runAll();
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await resumeCampaign(b.ctx.a, campaign.id, { data, now: b.deps.now() });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5)) b.mock.state.events.delete(e.eventId);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`campaign_event_missing:${campaign.id}`]);
  });

  it("campagne supprimée : rien pendant la suppression, rien après ; ancienne alerte fermée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const now = new Date("2026-10-01T10:00:00Z");
    inCampaignPeriod();
    const { campaign } = await createCampaign(b.ctx.a, campaignForm(promo.id, [s1.id]), { data, now });
    await runAll();
    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5)) b.mock.state.events.delete(e.eventId);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(1);
    await deleteCampaign(b.ctx.a, campaign.id, { data });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    expect(await openDrifts()).toEqual([]);
  });

  it("événement d'une campagne du client A posé à la main sur le groupe d'un écran du client B → orphelin chez B", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const promo = await makeMedia("Promo");
    const now = new Date("2026-10-01T10:00:00Z");
    inCampaignPeriod();
    await createCampaign(b.ctx.a, campaignForm(promo.id, [s1.id]), { data, now });
    await runAll();
    const [aEvent] = eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5);
    // Même événement Xibo, étendu au groupe de B (erreur de manipulation dans Xibo).
    aEvent!.displayGroupIds = [...aEvent!.displayGroupIds, s2.xiboDisplayGroupId!];
    await reconcileScreens(b.deps);
    const open = await openDrifts();
    expect(open.map((a) => [a.clientId, a.details.key])).toEqual([[b.ids.B, `orphan_event:${aEvent!.eventId}`]]);
  });
});

describe("QA T13a — diffusions express", () => {
  it("diffusion remplacée par une plus récente (sur un écran puis sur tous) : jamais de faux écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const flash = await makeMedia("Flash");
    const soldes = await makeMedia("Soldes");
    const t0 = new Date();
    const endsAt = new Date(t0.getTime() + HOUR);
    await createExpressBroadcast(b.ctx.a, { mediaId: flash.id, screenIds: [s1.id, s3.id], endsAt }, { data, now: t0 });
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    await createExpressBroadcast(b.ctx.a, { mediaId: soldes.id, screenIds: [s3.id], endsAt }, { data, now: new Date() });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    await createExpressBroadcast(b.ctx.a, { mediaId: soldes.id, screenIds: [s1.id], endsAt }, { data, now: new Date() });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    expect(await driftAlerts()).toEqual([]);
  });

  it("diffusion annulée : rien pendant le retrait ; retrait fait → rien d'attendu", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const flash = await makeMedia("Flash");
    const now = new Date();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: flash.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    expect(await driftAlerts()).toEqual([]);
  });

  it("diffusion dont la fin est passée mais pas encore retirée : événement absent → pas d'écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const flash = await makeMedia("Flash");
    const now = new Date();
    await createExpressBroadcast(
      b.ctx.a,
      { mediaId: flash.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    b.shift(HOUR); // pile l'heure de fin
    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.isPriority > 0)) b.mock.state.events.delete(e.eventId);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
  });

  it("diffusion express d'un autre client n'est jamais attendue sur l'écran (pas d'écart croisé)", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const pain = await makeMedia("Pain", b.ids.B);
    const now = new Date();
    await createExpressBroadcast(
      b.ctx.b,
      { mediaId: pain.id, screenIds: [s2.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    const [row] = await b.handle.db.select().from(expressBroadcasts);
    expect(row!.clientId).toBe(b.ids.B);
  });
});

describe("QA T13a — alertes", () => {
  it("alerte marquée traitée par l'équipe, écart toujours là → l'écart est de nouveau signalé (une seule alerte ouverte)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    const [first] = await openDrifts();
    await data.alerts.markHandled(b.ctx.admin, first!.id);
    expect(await openDrifts()).toEqual([]);
    await reconcileScreens(b.deps);
    await reconcileScreens(b.deps);
    const open = await openDrifts();
    expect(keysOf(open)).toEqual(["layout_missing"]);
    expect(open[0]!.id).not.toBe(first!.id);
  });

  it("deux vérifications qui se chevauchent : une seule alerte par écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    addManualEvent(s2.xiboDisplayGroupId!);
    const [r1, r2] = await Promise.all([reconcileScreens(b.deps), reconcileScreens(b.deps)]);
    expect(r1.failed + r2.failed).toBe(0);
    expect(r1.opened + r2.opened).toBe(2);
    expect(await driftAlerts()).toHaveLength(2);
  });

  it("Xibo en 500 puis revenu : rien pendant la panne, l'écart est signalé au retour, puis fermé quand réparé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const layout = b.mock.state.layouts.get(s1.xiboLayoutId!)!;
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    const down = await reconcileScreens(b.deps);
    expect(down).toMatchObject({ checked: 0, failed: 1, opened: 0 });
    expect(await driftAlerts()).toEqual([]);
    b.mock.clearFaults();
    const up = await reconcileScreens(b.deps);
    expect(up).toMatchObject({ checked: 1, failed: 0, opened: 1 });
    // Réparé dans Xibo (simulé) : alerte fermée.
    b.mock.state.layouts.set(layout.layoutId, layout);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("jeton Xibo expiré pendant la vérification : renouvelé, aucun échec ni faux écart", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.control({ type: "expireTokens" });
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1, failed: 0, drifts: 0 });
  });

  it("Xibo lent sur un écran (délai) : la vérification se termine, aucun faux écart", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    // T23 : le layout est lu par le rapport d'utilisation de la playlist (plus par GET /layout).
    b.mock.control({ type: "http", path: "/api/playlist/usage/layouts/*", method: "GET", delayMs: 200, times: 1 });
    const r = await reconcileScreens(b.deps);
    expect(r.failed + r.checked).toBe(2);
    expect(r.drifts).toBe(0);
  });

  it("arrêt demandé au milieu : s'arrête entre deux écrans, les alertes déjà écrites restent cohérentes", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    b.mock.state.layouts.delete(s2.xiboLayoutId!);
    const ac = new AbortController();
    const xibo = new Proxy(b.xibo, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        const method = (value as (...args: unknown[]) => unknown).bind(target);
        // T23 : le layout est lu par le rapport d'utilisation de la playlist (plus par GET /layout).
        if (prop !== "listLayoutsUsingPlaylist") return method;
        return async (...args: unknown[]) => {
          ac.abort(); // arrêt du worker pendant la lecture du premier écran
          return method(...args);
        };
      },
    });
    const r = await reconcileScreens({ ...b.deps, xibo }, { signal: ac.signal });
    expect(r.checked).toBe(1);
    expect(await openDrifts()).toHaveLength(1);
    // Vérification suivante complète.
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(2);
  });

  it("déjà arrêté avant de commencer : rien n'est lu ni écrit", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const ac = new AbortController();
    ac.abort();
    const from = b.mock.requests().length;
    const r = await reconcileScreens(b.deps, { signal: ac.signal });
    expect(r.checked).toBe(0);
    expect(b.mock.requests().slice(from).filter((q) => !q.path.startsWith("/api/authorize"))).toEqual([]);
  });

  it("écran rendu (plus attribué) : ses alertes d'écart sont fermées", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(1);
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, s1.id));
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });
});

describe("QA T13a — visibilité des alertes d'écart", () => {
  it("jamais visibles d'un gérant du restaurant de l'écran, ni d'un client, ni d'un admin dans l'espace ; pas marquables depuis l'espace", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    addManualEvent(s1.xiboDisplayGroupId!);
    await reconcileScreens(b.deps);
    const open = await openDrifts();
    expect(open).toHaveLength(2);
    const restaurantId = (await screenRow(s1.id)).restaurantId;
    const gerant: AccessContext = {
      userId: b.ids.userA,
      role: "client",
      clientId: b.ids.A,
      restaurantIds: restaurantId ? [restaurantId] : [b.ids.restaurantA],
    };
    const inSpaceA: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, gerant, inSpaceA]) {
      const list = await data.alerts.list(ctx);
      expect(list.filter((a) => open.some((o) => o.id === a.id))).toEqual([]);
      await expect(data.alerts.markHandled(ctx, open[0]!.id)).rejects.toThrow();
    }
    expect(await openDrifts()).toHaveLength(2);
  });
});

describe("QA T13a — écran réattribué à un autre client (parcours complet)", () => {
  async function fillForA(screenId: string) {
    const promo = await makeMedia("Promo");
    const flash = await makeMedia("Flash");
    await addScreenItem(b.ctx.a, screenId, { mediaId: promo.id }, data);
    await addScreenItem(b.ctx.a, screenId, { mediaId: flash.id }, data);
    // (La garde refuse de libérer un écran encore dans une campagne / diffusion : contenu publié seulement.)
    await publish(b.ctx.a, screenId);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
  }

  it("libéré puis attribué à B : aucun faux écart pendant les tâches ni après ; contenu de B comparé ensuite", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await fillForA(s1.id);
    const { unassignScreen } = await import("@/server/screens/assignment");
    await unassignScreen(b.ctx.admin, s1.id, { data, storageDir: b.deps.config.storageDir });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir 2", { data, storageDir: b.deps.config.storageDir });
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    await runAll();
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1 });
    expect(keysOf(await openDrifts())).toEqual([]);

    const pain = await makeMedia("Pain", b.ids.B);
    await addScreenItem(b.ctx.b, s1.id, { mediaId: pain.id }, data);
    await publish(b.ctx.b, s1.id);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    for (const w of widgetsOf(s1.xiboPlaylistId!)) b.mock.state.widgets.delete(w.widgetId);
    await reconcileScreens(b.deps);
    expect((await openDrifts()).map((a) => [a.clientId, a.details.key])).toEqual([
      [b.ids.B, `widget_missing:${pain.xiboMediaId}`],
    ]);
  });

  it("libéré puis attribué à B, jamais publié par B : un widget de A resté dans Xibo est signalé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await fillForA(s1.id);
    const { unassignScreen } = await import("@/server/screens/assignment");
    await unassignScreen(b.ctx.admin, s1.id, { data, storageDir: b.deps.config.storageDir });
    await runAll();
    await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir 2", { data, storageDir: b.deps.config.storageDir });
    await runAll();
    const s = await screenRow(s1.id);
    // Contenu de A resté (ou remis à la main) dans la playlist de l'écran désormais à B.
    const promoA = (await b.handle.db.select().from(media).where(eq(media.name, "Promo")))[0]!;
    const extra = addManualWidget(s.xiboPlaylistId!, [promoA.xiboMediaId!]);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`widget_extra:${extra}`]);
  });
});

describe("QA T13a — campagne terminée", () => {
  it("campagne « Terminée » (fin passée) dont l'événement a disparu de Xibo : rien d'attendu, pas d'alerte", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    // Créée quand elle était à venir ; sa période (janvier 2026) est finie à l'heure du worker.
    const form = { ...campaignForm(promo.id, [s1.id]), startDate: "2026-01-01", endDate: "2026-01-31" };
    await createCampaign(b.ctx.a, form, { data, now: new Date("2025-12-01T10:00:00Z") });
    await runAll();
    expect(b.deps.now().getTime()).toBeGreaterThan(new Date("2026-02-01T00:00:00Z").getTime());
    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5)) b.mock.state.events.delete(e.eventId);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([]);
  });
});

describe("QA T13a — publication en échec", () => {
  it("publication en échec définitif (Xibo 500 à l'ajout) : contenu inconnu, pas de faux écart ; republiée → comparée de nouveau", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    await publish(b.ctx.a, s1.id);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia("Menu")).id }, data);
    b.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500 });
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    b.mock.clearFaults();
    for (const w of widgetsOf(s1.xiboPlaylistId!)) b.mock.state.widgets.delete(w.widgetId);
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1, drifts: 0 });

    await publish(b.ctx.a, s1.id);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    const [w] = widgetsOf(s1.xiboPlaylistId!);
    b.mock.state.widgets.delete(w!.widgetId);
    expect((await reconcileScreens(b.deps)).drifts).toBe(1);
  });
});

describe("QA T13a — client à plusieurs écrans", () => {
  it("campagne sur deux écrans : groupe d'un écran retiré de l'événement dans Xibo → écart sur cet écran seulement", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const promo = await makeMedia("Promo");
    inCampaignPeriod();
    const { campaign } = await createCampaign(b.ctx.a, campaignForm(promo.id, [s1.id, s3.id]), {
      data,
      now: new Date("2026-10-01T10:00:00Z"),
    });
    await runAll();
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
    const g3 = s3.xiboDisplayGroupId!;
    const onS3 = eventsOfGroup(g3).filter((e) => e.eventTypeId === 5);
    expect(onS3.length).toBeGreaterThan(0);
    for (const e of onS3) {
      if (e.displayGroupIds.length > 1) e.displayGroupIds = e.displayGroupIds.filter((g) => g !== g3);
      else b.mock.state.events.delete(e.eventId);
    }
    await reconcileScreens(b.deps);
    const open = await openDrifts();
    expect(open.map((a) => [a.details.screenId, a.details.key])).toEqual([[s3.id, `campaign_event_missing:${campaign.id}`]]);
  });

  it("événement « toujours » en double (dupliqué dans Xibo) : signalé comme inconnu, l'original reste reconnu", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const [always] = eventsOfGroup(s1.xiboDisplayGroupId!);
    const copyId = nextId(b.mock.state, "event");
    b.mock.state.events.set(copyId, { ...always!, eventId: copyId, displayGroupIds: [...always!.displayGroupIds] });
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`orphan_event:${copyId}`]);
  });
});

describe("QA T13a — boucle du worker (vraie réconciliation)", () => {
  it("la boucle lance la vérification, ouvre l'alerte, et s'arrête proprement", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 10, jobPollMs: 5, reconcileIntervalMs: 20 } },
      {},
      {
        sync: async () => ({ ok: true, updated: 0, created: 0, newlyMissing: 0 }),
        runJob: (deps, handlers) => runNextJob(deps, handlers),
        reconcile: reconcileScreens,
      },
    );
    const running = loop.run();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await openDrifts()).length === 0) await new Promise((r) => setTimeout(r, 20));
    loop.stop();
    await running;
    expect(keysOf(await openDrifts())).toEqual(["layout_missing"]);
  });
});

describe("QA T13a — campagne terminée (tour 2) : à venir, jours cochés, minuit", () => {
  const removeCampaignEvents = (groupId: number) => {
    for (const e of eventsOfGroup(groupId).filter((e) => e.eventTypeId === 5)) b.mock.state.events.delete(e.eventId);
  };
  const clockAt = (iso: string) => b.shift(new Date(iso).getTime() - Date.now());

  it("campagne à venir (période future) déjà synchronisée : attendue ; événement présent → rien ; disparu → écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const form = { ...campaignForm(promo.id, [s1.id]), startDate: "2027-06-01", endDate: "2027-06-30" };
    const { campaign } = await createCampaign(b.ctx.a, form, { data, now: new Date("2026-11-01T10:00:00Z") });
    await runAll();
    clockAt("2026-12-15T12:00:00Z");
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 1, drifts: 0 });
    removeCampaignEvents(s1.xiboDisplayGroupId!);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`campaign_event_missing:${campaign.id}`]);
  });

  it("campagne « certains jours » (lundi seulement) dont le dernier lundi est passé mais la date de fin pas encore : terminée, rien d'attendu", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    // Du lundi 23/11/2026 au dimanche 29/11/2026, lundi seulement, 17:00-19:00 (Paris).
    const form: CampaignFormInput = {
      ...campaignForm(promo.id, [s1.id]),
      frequency: "weekdays",
      weekdays: [1],
      startDate: "2026-11-23",
      endDate: "2026-11-29",
    };
    const { campaign } = await createCampaign(b.ctx.a, form, { data, now: new Date("2026-11-01T10:00:00Z") });
    await runAll();
    removeCampaignEvents(s1.xiboDisplayGroupId!);
    // Lundi 23/11 18:59 Paris (17:59 UTC) : créneau en cours → écart.
    clockAt("2026-11-23T17:59:00Z");
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`campaign_event_missing:${campaign.id}`]);
    // Mercredi 25/11 : plus aucun lundi avant la fin → terminée → alerte fermée.
    clockAt("2026-11-25T12:00:00Z");
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("campagne « tous les jours, toute la journée » finie le 31/12 : attendue à 23:59 Paris, plus à minuit Paris (23:00 UTC)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const form: CampaignFormInput = { ...campaignForm(promo.id, [s1.id]), allDay: true, startTime: null, endTime: null };
    const { campaign } = await createCampaign(b.ctx.a, form, { data, now: new Date("2026-11-01T10:00:00Z") });
    await runAll();
    removeCampaignEvents(s1.xiboDisplayGroupId!);
    clockAt("2026-12-31T22:59:00Z");
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`campaign_event_missing:${campaign.id}`]);
    clockAt("2026-12-31T23:00:00Z");
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("campagne « une seule fois » finie hier, événement toujours dans Xibo : connu, ni attendu ni orphelin", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const form: CampaignFormInput = {
      ...campaignForm(promo.id, [s1.id]),
      frequency: "once",
      startDate: "2026-12-10",
      endDate: "2026-12-10",
    };
    await createCampaign(b.ctx.a, form, { data, now: new Date("2026-11-01T10:00:00Z") });
    await runAll();
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).some((e) => e.eventTypeId === 5)).toBe(true);
    clockAt("2026-12-11T09:00:00Z");
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 1, drifts: 0 });
    expect(await driftAlerts()).toEqual([]);
  });
});
