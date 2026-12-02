// T13a : réconciliation base ↔ Xibo contre le Xibo simulé — écarts signalés
// en alertes réservées à l'équipe Tevee, dédoublonnées, fermées quand l'écart
// disparaît ; rien pendant une tâche en cours ; lecture seule côté Xibo ;
// erreurs Xibo isolées par écran ; isolation des clients ; boucle du worker.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { readWorkerConfig } from "./config";
import { createWorkerLoop } from "./loop";
import { readExpected, readOnlyXibo, RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const driftAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT));
const openDrifts = async () => (await driftAlerts()).filter((a) => !a.resolved);
const keysOf = (rows: { details: Record<string, unknown> }[]) => rows.map((a) => String(a.details.key)).sort();

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

/** Média déjà envoyé à Xibo (présent dans le simulé et en base). */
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

async function publishItem(ctx: AccessContext, screenId: string, mediaId: string) {
  await addScreenItem(ctx, screenId, { mediaId }, data);
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
}

const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);
const eventsOfGroup = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
/** Requêtes envoyées à Xibo depuis `from`, hors demande de jeton. */
const apiRequests = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => !r.path.startsWith("/api/authorize"));

describe("réconciliation : écrans conformes", () => {
  it("aucun écart, aucune alerte ; uniquement des lectures (GET) côté Xibo", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    await publishItem(b.ctx.a, s1.id, (await makeMedia("Promo")).id);
    const from = b.mock.requests().length;
    const result = await reconcileScreens(b.deps);
    expect(result).toMatchObject({ screens: 2, checked: 2, failed: 0, drifts: 0, opened: 0 });
    expect(await driftAlerts()).toEqual([]);
    const sent = apiRequests(from);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((r) => r.method !== "GET")).toEqual([]);
  });

  it("écran non attribué ou pas préparé : pas vérifié", async () => {
    // Écrans de départ attribués en base mais jamais préparés (aucun objet Xibo).
    const result = await reconcileScreens(b.deps);
    expect(result).toMatchObject({ screens: 0, checked: 0 });
  });

  it("le client Xibo de la réconciliation refuse toute écriture, sans rien envoyer", async () => {
    const from = b.mock.requests().length;
    const ro = readOnlyXibo(b.xibo);
    await expect(ro.deleteWidget(1)).rejects.toThrow(/écriture Xibo refusée/);
    await expect(ro.createScheduleEvent({ eventTypeId: 1, campaignId: 1, displayGroupIds: [1], isPriority: 0 })).rejects.toThrow(/refusée/);
    expect(apiRequests(from)).toEqual([]);
    await expect(ro.listDayParts()).resolves.toBeInstanceOf(Array);
  });
});

describe("réconciliation : écarts signalés, dédoublonnés, fermés", () => {
  it("widget publié supprimé dans Xibo → une alerte (pas de doublon) ; remis → alerte fermée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await publishItem(b.ctx.a, s1.id, promo.id);
    const [widget] = widgetsOf(s1.xiboPlaylistId!);
    b.mock.state.widgets.delete(widget!.widgetId);

    const r1 = await reconcileScreens(b.deps);
    expect(r1).toMatchObject({ drifts: 1, opened: 1 });
    const [alert] = await openDrifts();
    expect(alert).toMatchObject({
      clientId: b.ids.A,
      adminOnly: true,
      targetType: "reconcile",
      targetId: `${s1.id}:widget_missing:${promo.xiboMediaId}`,
      level: "warning",
    });
    expect(alert!.details).toMatchObject({ screenId: s1.id, kind: "widget_missing", scope: "widgets" });
    expect(alert!.message).toContain("Écran « Vitrine » (client « Le Comptoir »");
    expect(alert!.message).toContain("« Promo »");

    // Même écart à la vérification suivante : pas de nouvelle alerte.
    const r2 = await reconcileScreens(b.deps);
    expect(r2).toMatchObject({ drifts: 1, opened: 0 });
    expect(await driftAlerts()).toHaveLength(1);

    b.mock.state.widgets.set(widget!.widgetId, widget!);
    const r3 = await reconcileScreens(b.deps);
    expect(r3).toMatchObject({ drifts: 0, resolved: 1 });
    expect(await openDrifts()).toEqual([]);
    expect((await driftAlerts())[0]!.resolvedAt).not.toBeNull();
  });

  it("widget ajouté à la main dans Xibo → alerte « en trop »", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const widgetId = nextId(b.mock.state, "widget");
    b.mock.state.widgets.set(widgetId, {
      widgetId,
      playlistId: s1.xiboPlaylistId!,
      type: "image",
      name: null,
      duration: 10,
      useDuration: 1,
      displayOrder: 1,
      fromDt: null,
      toDt: null,
      deleteOnExpiry: 0,
      mediaIds: [999],
    });
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`widget_extra:${widgetId}`]);
  });

  it("objets dédiés : événement « toujours », écran sorti du groupe, layout et playlist supprimés", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const state = b.mock.state;
    const [always] = eventsOfGroup(s1.xiboDisplayGroupId!);
    state.events.delete(always!.eventId);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual(["always_event_missing"]);

    state.events.set(always!.eventId, always!);
    const group = state.displayGroups.get(s1.xiboDisplayGroupId!)!;
    const members = [...group.displayIds];
    group.displayIds = [];
    const layout = state.layouts.get(s1.xiboLayoutId!)!;
    state.layouts.delete(layout.layoutId);
    const playlist = state.playlists.get(s1.xiboPlaylistId!)!;
    state.playlists.delete(playlist.playlistId);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual(["display_not_in_group", "layout_missing", "playlist_missing"]);
    // L'événement « toujours » est revenu : son alerte est fermée.
    expect((await driftAlerts()).filter((a) => a.resolved).map((a) => a.details.key)).toEqual(["always_event_missing"]);

    group.displayIds = members;
    state.layouts.set(layout.layoutId, layout);
    state.playlists.set(playlist.playlistId, playlist);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("groupe dédié supprimé : un seul écart pour le groupe, le planning n'est pas jugé", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.displayGroups.delete(s1.xiboDisplayGroupId!);
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual(["display_group_missing"]);
  });

  it("événement orphelin sur le groupe dédié → alerte ; retiré → fermée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const eventId = nextId(b.mock.state, "event");
    b.mock.state.events.set(eventId, {
      eventId,
      eventTypeId: 1,
      campaignId: 12345,
      displayGroupIds: [s1.xiboDisplayGroupId!],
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
    await reconcileScreens(b.deps);
    const [alert] = await openDrifts();
    expect(alert!.details.key).toBe(`orphan_event:${eventId}`);
    expect(alert!.message).toContain(`l'événement n° ${eventId}`);
    b.mock.state.events.delete(eventId);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("campagne active : événement supprimé → alerte ; campagne en pause → rien d'attendu, alerte fermée après la synchro", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const form: CampaignFormInput = {
      name: "Happy hour",
      frequency: "daily",
      allDay: false,
      startTime: "17:00",
      endTime: "19:00",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
      mediaIds: [promo.id],
      screenIds: [s1.id],
    };
    const now = new Date("2026-10-01T10:00:00Z");
    // Horloge du worker dans la période de la campagne (sinon, après le 31/12/2026, elle serait terminée).
    b.shift(Date.parse("2026-12-10T12:00:00Z") - Date.now());
    const { campaign, job: j } = await createCampaign(b.ctx.a, form, { data, now });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    const [campaignEvent] = eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5);
    b.mock.state.events.delete(campaignEvent!.eventId);
    await reconcileScreens(b.deps);
    const [alert] = await openDrifts();
    expect(alert!.details.key).toBe(`campaign_event_missing:${campaign.id}`);
    expect(alert!.message).toContain("« Happy hour »");

    // Pause demandée, tâche pas encore faite : portée sautée (ni fermée, ni rouverte).
    await pauseCampaign(b.ctx.a, campaign.id, { data });
    const during = await reconcileScreens(b.deps);
    expect(during.drifts).toBe(0);
    expect(await openDrifts()).toHaveLength(1);

    await runAll();
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("diffusion express en cours : événement supprimé → alerte ; fin passée → rien d'attendu, alerte fermée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const flash = await makeMedia("Flash");
    const now = new Date();
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: flash.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);

    const [expressEvent] = eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.isPriority > 0);
    b.mock.state.events.delete(expressEvent!.eventId);
    await reconcileScreens(b.deps);
    const [alert] = await openDrifts();
    expect(alert!.details.key).toBe(`express_event_missing:${broadcast.id}`);

    b.shift(2 * HOUR);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });
});

describe("réconciliation : fin d'une campagne autour d'un changement d'heure", () => {
  /** Campagne « une seule fois » sur l'écran 1, du `startDate` 22:00 au `endDate` `endTime` (heure de Paris). */
  async function onceCampaign(startDate: string, endDate: string, endTime: string) {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    const form: CampaignFormInput = {
      name: "Nuit blanche",
      frequency: "once",
      allDay: false,
      startTime: "22:00",
      endTime,
      startDate,
      endDate,
      mode: "replace",
      mediaIds: [promo.id],
      screenIds: [s1.id],
    };
    const { campaign, job: j } = await createCampaign(b.ctx.a, form, { data, now: new Date("2026-10-01T10:00:00Z") });
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    const expectedAt = async (iso: string) =>
      (await readExpected(b.handle.db, s1.id, new Date(iso)))!.campaigns.find((c) => c.campaignId === campaign.id)!.expected;
    return { s1, campaign, expectedAt };
  }

  it("fin le 25/10/2026 à 03:30 (nuit du passage à l'heure d'hiver, = 02:30 UTC) : attendue juste avant, plus juste après", async () => {
    const { s1, campaign, expectedAt } = await onceCampaign("2026-10-24", "2026-10-25", "03:30");
    expect(await expectedAt("2026-10-25T02:29:00Z")).toBe(true);
    expect(await expectedAt("2026-10-25T02:30:00Z")).toBe(false);
    expect(await expectedAt("2026-10-25T02:31:00Z")).toBe(false);
    // 03:30 de l'heure d'été (01:30 UTC) n'est pas encore la fin.
    expect(await expectedAt("2026-10-25T01:31:00Z")).toBe(true);

    // Vérification complète : événement supprimé dans Xibo → écart avant la fin, aucun après.
    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.eventTypeId === 5)) b.mock.state.events.delete(e.eventId);
    const clockAt = (iso: string) => b.shift(new Date(iso).getTime() - Date.now());
    clockAt("2026-10-25T02:29:00Z");
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`campaign_event_missing:${campaign.id}`]);
    clockAt("2026-10-25T02:31:00Z");
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });

  it("fin le 28/03/2027 à 03:30 (nuit du passage à l'heure d'été, = 01:30 UTC) : attendue juste avant, plus juste après", async () => {
    const { expectedAt } = await onceCampaign("2027-03-27", "2027-03-28", "03:30");
    expect(await expectedAt("2027-03-28T01:29:00Z")).toBe(true);
    expect(await expectedAt("2027-03-28T01:31:00Z")).toBe(false);
  });

  it("campagne terminée : son événement encore présent dans Xibo reste connu (jamais orphelin)", async () => {
    const { s1 } = await onceCampaign("2026-10-24", "2026-10-25", "03:30");
    expect(eventsOfGroup(s1.xiboDisplayGroupId!).some((e) => e.eventTypeId === 5)).toBe(true);
    b.shift(new Date("2026-10-26T12:00:00Z").getTime() - Date.now());
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1, drifts: 0 });
  });
});

describe("réconciliation : tâches en cours", () => {
  it("tâche sync_express à faire : aucun écart sur cette diffusion tant qu'elle n'est pas finie", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const flash = await makeMedia("Flash");
    const now = new Date();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: flash.id, screenIds: [s1.id], endsAt: new Date(now.getTime() + HOUR) },
      { data, now },
    );
    await runAll();
    for (const e of eventsOfGroup(s1.xiboDisplayGroupId!).filter((e) => e.isPriority > 0)) b.mock.state.events.delete(e.eventId);
    // Une nouvelle synchro de la diffusion est à faire (pas encore exécutée).
    const [pending] = await b.handle.db
      .insert(jobs)
      .values({
        type: "sync_express",
        clientId: b.ids.A,
        createdByRole: "system",
        payload: { broadcastId: broadcast.id, screenIds: [s1.id] },
      })
      .returning();
    const during = await reconcileScreens(b.deps);
    expect(during).toMatchObject({ checked: 1, drifts: 0 });
    expect(await driftAlerts()).toEqual([]);
    // La tâche se termine (ici : en échec, sans rien refaire) → l'écart est signalé.
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, pending!.id));
    await reconcileScreens(b.deps);
    expect(keysOf(await openDrifts())).toEqual([`express_event_missing:${broadcast.id}`]);
  });

  it("publication à faire : aucun écart de widget, même si la playlist diffère", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo");
    await publishItem(b.ctx.a, s1.id, promo.id);
    // Brouillon modifié et publication demandée, pas encore faite ; un widget disparaît.
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia("Menu")).id }, data);
    await requestPublish(b.ctx.a, s1.id, data);
    for (const w of widgetsOf(s1.xiboPlaylistId!)) b.mock.state.widgets.delete(w.widgetId);
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 1, drifts: 0 });
    expect(await driftAlerts()).toEqual([]);
  });

  it("brouillon non publié : comparé à ce qui a été publié (pas d'écart)", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await publishItem(b.ctx.a, s1.id, (await makeMedia("Promo")).id);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia("Menu")).id }, data);
    expect((await reconcileScreens(b.deps)).drifts).toBe(0);
  });

  it("préparation en cours (réattribution) : écran sauté, ses alertes restent telles quelles", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(1);
    // Nouvelle préparation demandée pour le même client, pas encore faite.
    await assignScreen(b.ctx.admin, s1.id, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 0, skipped: 1 });
    expect(await openDrifts()).toHaveLength(1);
    // La préparation recrée le layout : à la vérification suivante, l'alerte est fermée.
    await runAll();
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toEqual([]);
  });
});

describe("réconciliation : attendu modifié pendant la lecture de Xibo", () => {
  it("l'écran est sauté cette fois (pas de faux écart), puis vérifié normalement", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    // Une écriture en base arrive pendant la lecture de Xibo (ex. tâche finie entre-temps).
    let changed = false;
    const xibo = new Proxy(b.xibo, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        const method = (value as (...args: unknown[]) => unknown).bind(target);
        // T23 : le layout est lu par le rapport d'utilisation de la playlist (plus par GET /layout).
        if (prop !== "listLayoutsUsingPlaylist") return method;
        return async (...args: unknown[]) => {
          if (!changed) {
            changed = true;
            await b.handle.db.update(screens).set({ name: "Vitrine (renommé)" }).where(eq(screens.id, s1.id));
          }
          return method(...args);
        };
      },
    });
    const r1 = await reconcileScreens({ ...b.deps, xibo });
    expect(r1).toMatchObject({ checked: 0, skipped: 1, drifts: 0 });
    expect(await driftAlerts()).toEqual([]);
    const r2 = await reconcileScreens({ ...b.deps, xibo });
    expect(r2).toMatchObject({ checked: 1, drifts: 1 });
    expect((await openDrifts())[0]!.message).toContain("« Vitrine (renommé) »");
  });
});

describe("réconciliation : réglage de la fréquence", () => {
  it("RECONCILE_INTERVAL_MS : 15 min par défaut, valeur lue, valeur invalide refusée", () => {
    expect(readWorkerConfig({}).reconcileIntervalMs).toBe(15 * 60_000);
    expect(readWorkerConfig({ RECONCILE_INTERVAL_MS: "60000" }).reconcileIntervalMs).toBe(60_000);
    expect(() => readWorkerConfig({ RECONCILE_INTERVAL_MS: "0" })).toThrow(/RECONCILE_INTERVAL_MS/);
    expect(() => readWorkerConfig({ RECONCILE_INTERVAL_MS: "vite" })).toThrow(/RECONCILE_INTERVAL_MS/);
  });
});

describe("réconciliation : erreurs Xibo isolées par écran", () => {
  it("une erreur 500 sur un écran n'arrête pas les autres et ne crée aucun faux écart", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.control({ type: "http", path: "/api/playlist*", method: "GET", status: 500, times: 1 });
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ screens: 2, checked: 1, failed: 1, drifts: 0 });
    expect(await driftAlerts()).toEqual([]);
    expect(b.logs.some((l) => l.level === "warn" && /Réconciliation de l'écran .* impossible/.test(l.message))).toBe(true);
  });

  it("Xibo en panne : les alertes ouvertes ne sont pas fermées à tort", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(1);
    b.mock.control({ type: "http", path: "/api/*", method: "GET", status: 500 });
    const r = await reconcileScreens(b.deps);
    expect(r).toMatchObject({ checked: 0, failed: 1 });
    expect(await openDrifts()).toHaveLength(1);
    b.mock.clearFaults();
  });
});

describe("réconciliation : isolation des clients", () => {
  it("l'écart d'un écran du client B n'est visible ni du client B, ni du client A, ni de l'admin dans un espace", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    b.mock.state.layouts.delete(s2.xiboLayoutId!);
    await reconcileScreens(b.deps);
    const [alert] = await openDrifts();
    expect(alert).toMatchObject({ clientId: b.ids.B, adminOnly: true, level: "critical" });
    expect(alert!.details.screenId).toBe(s2.id);

    const drifts = async (ctx: AccessContext) =>
      (await data.alerts.list(ctx)).filter((a) => a.type === RECONCILE_DRIFT_ALERT || a.id === alert!.id);
    expect(await drifts(b.ctx.b)).toEqual([]);
    expect(await drifts(b.ctx.a)).toEqual([]);
    const inSpaceB: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.B };
    expect(await drifts(inSpaceB)).toEqual([]);
    // L'équipe Tevee (hors espace) la voit.
    const team = await data.alerts.listForTeam(b.ctx.admin, { unresolvedOnly: true });
    expect(team.map((a) => a.id)).toContain(alert!.id);
  });

  it("écran réattribué à un autre client : les alertes de l'ancien client sont fermées", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    await reconcileScreens(b.deps);
    expect(await openDrifts()).toHaveLength(1);
    await b.handle.db
      .update(screens)
      .set({ clientId: b.ids.B, restaurantId: b.ids.restaurantB })
      .where(eq(screens.id, s1.id));
    await reconcileScreens(b.deps);
    const rows = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.clientId, b.ids.A)));
    expect(rows.every((a) => a.resolved)).toBe(true);
  });
});

describe("réconciliation dans la boucle du worker", () => {
  it("tourne en arrière-plan (les tâches continuent), une seule à la fois, arrêtée avec le worker", async () => {
    let calls = 0;
    let jobsTried = 0;
    let aborted = false;
    const loop = createWorkerLoop(
      { ...b.deps, config: { ...b.deps.config, syncIntervalMs: 10, jobPollMs: 5, reconcileIntervalMs: 1 } },
      {},
      {
        sync: async () => ({ ok: true, updated: 0, created: 0, newlyMissing: 0 }),
        runJob: async () => {
          jobsTried++;
          return false;
        },
        reconcile: (_deps, options = {}) => {
          calls++;
          // Vérification très longue : ne se termine qu'à l'arrêt du worker.
          return new Promise((resolve) => {
            options.signal?.addEventListener("abort", () => {
              aborted = true;
              resolve({ screens: 0, checked: 0, skipped: 0, failed: 0, drifts: 0, opened: 0, resolved: 0, outcomes: [] });
            });
          });
        },
      },
    );
    const running = loop.run();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (calls === 0 || jobsTried < 20)) await new Promise((r) => setTimeout(r, 10));
    const triedWhileReconciling = jobsTried;
    loop.stop();
    await running;
    expect(calls).toBe(1);
    expect(triedWhileReconciling).toBeGreaterThanOrEqual(20);
    expect(aborted).toBe(true);
  });
});
