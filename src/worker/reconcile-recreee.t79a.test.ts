// T79a (point 1) : écart « mise en page introuvable » alors qu'une mise en page
// recréée (T76/T77a) diffuse la liste de l'écran avec son événement
// « toujours » : le message dit que l'écran diffuse quand même, et reste un
// écart à corriger (relancer la préparation). Sans mise en page recréée : le
// message d'avant. Une alerte déjà ouverte est réécrite, jamais doublée.
// Comparaison pure, puis vrai worker et Xibo simulé ; aucune date fixe.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { reconcileDriftText } from "@/server/alerts/types";
import { alerts, screens } from "@/server/db/schema";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { compareScreen, type ExpectedScreen, type ObservedScreen } from "./reconcile-compare";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SHOWING = /introuvable dans Xibo, mais l'écran diffuse quand même sa liste avec une mise en page recréée/;
const OLD = "la mise en page plein écran (layout n° 30) est introuvable dans Xibo. Relancer la préparation de l'écran.";

describe("comparaison pure", () => {
  const expected = (over: Partial<ExpectedScreen> = {}): ExpectedScreen => ({
    screenId: "s1", clientId: "c1", screenName: "Vitrine", clientName: "Le Comptoir", xiboDisplayId: 1,
    displayGroupId: 10, playlistId: 20, layoutId: 30, layoutCampaignId: 31, publishedItems: [],
    campaigns: [], express: [], knownEventIds: [], eventsSyncInProgress: false, ...over,
  });
  const always = (campaignId: number) => ({
    eventId: 40, eventTypeId: 1, campaignId, dayPartId: 2, isAlways: 1, isPriority: 0, displayGroupIds: [10],
  });
  const observed = (over: Partial<ObservedScreen> = {}): ObservedScreen => ({
    displayGroupFound: true, displayInGroup: true, playlistWidgets: [], layoutFound: false,
    playlistLayouts: [{ campaignId: 51, own: true, layoutId: 50 }], events: [always(51)], alwaysDayPartId: 2, ...over,
  });
  const layoutDrift = (r: ReturnType<typeof compareScreen>) => r.drifts.find((d) => d.kind === "layout_missing");

  it("mise en page recréée qui diffuse : « diffuse quand même », écart gardé, numéros cités", () => {
    const r = compareScreen(expected(), observed());
    expect(r.drifts.map((d) => d.key)).toEqual(["layout_missing"]);
    const d = layoutDrift(r)!;
    expect(d.message).toMatch(SHOWING);
    expect(d.message).toContain("(layout n° 30)");
    expect(d.message).toContain("(layout n° 50, campagne Xibo n° 51)");
    expect(d.message).toContain("Relancer la préparation de l'écran pour réenregistrer ses numéros.");
    expect(d.details).toEqual({ layoutId: 30, stillShowing: 1, recreatedLayoutId: 50 });
    expect(d.scope).toBe("objects");
  });

  it("numéro de la mise en page recréée absent du rapport : seulement la campagne", () => {
    const d = layoutDrift(compareScreen(expected(), observed({ playlistLayouts: [{ campaignId: 51, own: true }] })))!;
    expect(d.message).toContain("(campagne Xibo n° 51)");
    expect(d.details).toEqual({ layoutId: 30, stillShowing: 1 });
  });

  it.each<[string, Partial<ObservedScreen>, Partial<ExpectedScreen>]>([
    ["sans mise en page recréée", { playlistLayouts: [], events: [] }, {}],
    ["mise en page faite à la main (pas celle de l'écran)", { playlistLayouts: [{ campaignId: 51, own: false, layoutId: 50 }] }, {}],
    ["recréée, mais sans événement « toujours »", { events: [] }, {}],
    ["recréée, événement prioritaire (pas la diffusion permanente)", { events: [{ ...always(51), isPriority: 1 }] }, {}],
    ["planning non lu (groupe absent)", { displayGroupFound: false, displayInGroup: null, events: null }, {}],
    ["client désactivé", {}, { clientActive: false }],
  ])("%s : message d'avant", (_titre, over, overExpected) => {
    const d = layoutDrift(compareScreen(expected(overExpected), observed(over)))!;
    expect(d.message).toBe(`Écran « Vitrine » (client « Le Comptoir », écran Xibo n° 1)\u00a0: ${OLD}`);
    expect(d.details).toEqual({ layoutId: 30 });
  });

  it("texte court de la page des écarts, en français et en anglais", () => {
    const showing = { kind: "layout_missing", stillShowing: 1 };
    expect(reconcileDriftText(showing, "fr")).toBe(adminFr["admin.drift.layout_missing_showing"]);
    expect(reconcileDriftText(showing, "en")).toBe(adminEn["admin.drift.layout_missing_showing"]);
    expect(adminFr["admin.drift.layout_missing_showing"]).toContain("diffuse quand même sa liste");
    expect(reconcileDriftText({ kind: "layout_missing" }, "fr")).toBe(adminFr["admin.drift.layout_missing"]);
    // Valeur inattendue (donnée non fiable) : le texte d'avant.
    expect(reconcileDriftText({ kind: "layout_missing", stillShowing: "1" }, "fr")).toBe(adminFr["admin.drift.layout_missing"]);
  });
});

describe("vrai worker, Xibo simulé", () => {
  let b: Bench;
  let data: DataAccess;
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    data = createDataAccess(b.handle.db);
    await b.handle.db.update(screens).set({ clientId: null });
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir B", { data, storageDir: b.deps.config.storageDir });
    for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  });
  afterEach(() => b?.close());
  afterAll(closeSharedDatabase);

  const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
  const openDrifts = async () =>
    b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))
      .orderBy(alerts.createdAt, alerts.id);
  const layoutAlerts = async () => (await openDrifts()).filter((a) => a.details.kind === "layout_missing");
  /** Mise en page recréée (nom stable de l'écran) qui diffuse la liste, avec son événement « toujours ». */
  async function recreate() {
    const s = await screen();
    const layout = await b.xibo.createFullscreenLayout({ id: s.xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
    const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
    const before = new Set(b.mock.state.events.keys());
    await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: layout.campaignId, displayGroupIds: [s.xiboDisplayGroupId!],
      isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
    });
    return { layout, eventId: [...b.mock.state.events.keys()].find((id) => !before.has(id))! };
  }

  it("ancienne mise en page supprimée : « introuvable » ; recréée et diffusée : même alerte réécrite (« diffuse quand même »), puis retour", async () => {
    const s = await screen();
    await b.xibo.deleteLayout(s.xiboLayoutId!);
    await reconcileScreens(b.deps);
    const [first] = await layoutAlerts();
    expect(first!.message).toContain("est introuvable dans Xibo. Relancer la préparation de l'écran.");
    expect(first!.details).not.toHaveProperty("stillShowing");
    expect((await openDrifts()).map((a) => a.details.kind)).toEqual(["layout_missing", "always_event_missing"]);

    const { layout, eventId } = await recreate();
    await reconcileScreens(b.deps);
    const now = await layoutAlerts();
    expect(now).toHaveLength(1);
    expect(now[0]!.id).toBe(first!.id);
    expect(now[0]!.message).toMatch(SHOWING);
    expect(now[0]!.message).toContain(`layout n° ${layout.layoutId}, campagne Xibo n° ${layout.campaignId}`);
    expect(now[0]!.level).toBe("critical");
    expect(now[0]!.notifiedAt).toEqual(first!.notifiedAt);
    expect(now[0]!.details).toMatchObject({ kind: "layout_missing", stillShowing: 1, recreatedLayoutId: layout.layoutId, screenId: s.id });
    expect(reconcileDriftText(now[0]!.details, "fr")).toBe(adminFr["admin.drift.layout_missing_showing"]);
    // La diffusion permanente est reconnue (T77a) : plus d'« absente ».
    expect((await openDrifts()).map((a) => a.details.kind)).toEqual(["layout_missing"]);
    // Une deuxième vérification ne change rien.
    await reconcileScreens(b.deps);
    expect(await layoutAlerts()).toEqual(now);

    // L'événement de la recréée retiré : l'écran ne diffuse plus, le message d'avant revient.
    await b.xibo.deleteScheduleEvent(eventId);
    await reconcileScreens(b.deps);
    const back = await layoutAlerts();
    expect(back).toHaveLength(1);
    expect(back[0]!.id).toBe(first!.id);
    expect(back[0]!.message).toBe(first!.message);
    expect(back[0]!.details).not.toHaveProperty("stillShowing");
  });

  it("isolation : la réécriture ne touche pas l'alerte du même genre de l'autre client", async () => {
    await b.xibo.deleteLayout((await screen(b.ids.screen2)).xiboLayoutId!);
    await b.xibo.deleteLayout((await screen()).xiboLayoutId!);
    await reconcileScreens(b.deps);
    const ofB = (await layoutAlerts()).find((a) => a.clientId === b.ids.B)!;
    await recreate();
    await reconcileScreens(b.deps);
    const after = await layoutAlerts();
    expect(after).toHaveLength(2);
    expect(after.find((a) => a.clientId === b.ids.A)!.message).toMatch(SHOWING);
    expect(after.find((a) => a.clientId === b.ids.B)).toEqual(ofB);
  });
});
