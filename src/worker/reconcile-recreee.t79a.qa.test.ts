// QA T79a (point 1) : écart « mise en page introuvable » avec une mise en page
// recréée qui diffuse. Cas limites : Xibo simulé en panne (500, délai, coupure)
// pendant la vérification, deux écrans du même client dont un seul a une
// mise en page recréée, alerte marquée traitée, écran passé à un autre client,
// valeurs illisibles dans les réponses. Aucune date fixe.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { reconcileDriftText } from "@/server/alerts/types";
import { alerts, clients, screens } from "@/server/db/schema";
import { adminEn } from "@/i18n/admin/en";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { compareScreen, type ExpectedScreen, type ObservedScreen } from "./reconcile-compare";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SHOWING = /mais l'écran diffuse quand même sa liste avec une mise en page recréée/;
const OLD_END = "est introuvable dans Xibo. Relancer la préparation de l'écran.";

describe("comparaison pure, valeurs limites", () => {
  const expected = (over: Partial<ExpectedScreen> = {}): ExpectedScreen => ({
    screenId: "s1", clientId: "c1", screenName: "Vitrine", clientName: "Le Comptoir", xiboDisplayId: 1,
    displayGroupId: 10, playlistId: 20, layoutId: 30, layoutCampaignId: 31, publishedItems: [],
    campaigns: [], express: [], knownEventIds: [], eventsSyncInProgress: false, ...over,
  });
  const always = (campaignId: number, over: Record<string, unknown> = {}) => ({
    eventId: 40, eventTypeId: 1, campaignId, dayPartId: 2, isAlways: 1, isPriority: 0, displayGroupIds: [10], ...over,
  });
  const observed = (over: Partial<ObservedScreen> = {}): ObservedScreen => ({
    displayGroupFound: true, displayInGroup: true, playlistWidgets: [], layoutFound: false,
    playlistLayouts: [{ campaignId: 51, own: true, layoutId: 50 }], events: [always(51)], alwaysDayPartId: 2, ...over,
  });
  const layoutDrift = (r: ReturnType<typeof compareScreen>) => r.drifts.find((d) => d.kind === "layout_missing");

  it("numéro de la mise en page recréée illisible (NaN) : jamais « layout n° NaN », seulement la campagne", () => {
    const d = layoutDrift(compareScreen(expected(), observed({ playlistLayouts: [{ campaignId: 51, own: true, layoutId: Number.NaN }] })))!;
    expect(d.message).toMatch(SHOWING);
    expect(d.message).not.toContain("NaN");
    expect(d.message).toContain("(campagne Xibo n° 51)");
    expect(d.details).toEqual({ layoutId: 30, stillShowing: 1 });
  });

  it("mise en page enregistrée présente : jamais d'écart « introuvable », même avec une recréée qui diffuse", () => {
    const r = compareScreen(expected(), observed({ layoutFound: true }));
    expect(layoutDrift(r)).toBeUndefined();
  });

  it("événement « toujours » d'une autre mise en page (à la main) et recréée sans événement : message d'avant", () => {
    const d = layoutDrift(
      compareScreen(
        expected(),
        observed({ playlistLayouts: [{ campaignId: 51, own: true, layoutId: 50 }, { campaignId: 61, own: false, layoutId: 60 }], events: [always(61)] }),
      ),
    )!;
    expect(d.message).toContain(`(layout n° 30) ${OLD_END}`);
    expect(d.details).toEqual({ layoutId: 30 });
  });

  it("événement « toujours » d'un autre groupe d'écrans sur la campagne recréée : pas pris pour celui de l'écran", () => {
    const d = layoutDrift(compareScreen(expected(), observed({ events: [always(51, { displayGroupIds: [99] })] })))!;
    expect(d.message).not.toMatch(SHOWING);
    expect(d.details).toEqual({ layoutId: 30 });
  });

  it("événement sans groupes lisibles, inconnu de notre base, sur la campagne recréée : ignoré (message d'avant)", () => {
    const d = layoutDrift(compareScreen(expected(), observed({ events: [always(51, { displayGroupIds: null })] })))!;
    expect(d.message).not.toMatch(SHOWING);
  });

  it("texte anglais : la phrase courte est bien en anglais et ne reprend pas le français", () => {
    const en = reconcileDriftText({ kind: "layout_missing", stillShowing: 1 }, "en");
    expect(en).toBe(adminEn["admin.drift.layout_missing_showing"]);
    expect(en).not.toMatch(/[àéèêç]|diffuse|mise en page/);
    expect(reconcileDriftText({ kind: "layout_missing", stillShowing: 0 }, "en")).toBe(adminEn["admin.drift.layout_missing"]);
  });
});

describe("vrai worker, Xibo simulé : pannes, deux écrans, traitée, autre client", () => {
  let b: Bench;
  let data: DataAccess;
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    data = createDataAccess(b.handle.db);
    await b.handle.db.update(screens).set({ clientId: null });
    await assign(b.ids.screen1, b.ids.A, "Vitrine");
    await assign(b.ids.screen3, b.ids.A, "Caisse");
    await assign(b.ids.screen2, b.ids.B, "Comptoir B");
    await drain();
  });
  afterEach(() => b?.close());
  afterAll(closeSharedDatabase);

  const assign = (screenId: string, clientId: string, name: string) =>
    assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  async function drain() {
    for (let i = 0; i < 80; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
    throw new Error("La file ne se vide pas.");
  }
  const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
  const allDrifts = () =>
    b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT)).orderBy(alerts.createdAt, alerts.id);
  const openLayoutAlerts = async () =>
    (
      await b.handle.db
        .select()
        .from(alerts)
        .where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))
        .orderBy(alerts.createdAt, alerts.id)
    ).filter((a) => a.details.kind === "layout_missing");
  async function recreate(screenId = b.ids.screen1) {
    const s = await screen(screenId);
    const layout = await b.xibo.createFullscreenLayout({ id: s.xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
    const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
    await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout, campaignId: layout.campaignId, displayGroupIds: [s.xiboDisplayGroupId!],
      isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
    });
    return layout;
  }
  /** Ancienne mise en page supprimée puis recréée, vérification : alerte « diffuse quand même » ouverte. */
  async function showingAlert() {
    await b.xibo.deleteLayout((await screen()).xiboLayoutId!);
    const layout = await recreate();
    await reconcileScreens(b.deps);
    const open = await openLayoutAlerts();
    expect(open).toHaveLength(1);
    expect(open[0]!.message).toMatch(SHOWING);
    return { alert: open[0]!, layout };
  }

  it.each([
    ["erreur 500 sur le rapport d'utilisation de la playlist", { type: "http", path: "/api/playlist/usage*", status: 500, times: 1000 }],
    ["erreur 500 sur le planning", { type: "http", path: "/api/schedule*", status: 500, times: 1000 }],
    ["Xibo trop lent (délai plus long que l'attente du client)", { type: "http", path: "/api/playlist/usage*", delayMs: 1500, times: 1000 }],
    ["connexion coupée", { type: "http", path: "/api/*", network: true, times: 1000 }],
  ])("%s pendant la vérification : l'alerte « diffuse quand même » n'est ni réécrite en « introuvable », ni fermée, ni doublée", async (_titre, fault) => {
    const { alert } = await showingAlert();
    const before = await allDrifts();
    b.mock.control(fault as Parameters<Bench["mock"]["control"]>[0]);
    await reconcileScreens(b.deps);
    b.mock.clearFaults();
    expect(await allDrifts()).toEqual(before);
    // Xibo revenu : toujours la même alerte, même texte.
    await reconcileScreens(b.deps);
    const open = await openLayoutAlerts();
    expect(open.map((a) => [a.id, a.message])).toEqual([[alert.id, alert.message]]);
  });

  it("deux écrans du même client, un seul avec une mise en page recréée : chaque alerte garde son propre texte", async () => {
    const s1 = await screen();
    const s3 = await screen(b.ids.screen3);
    await b.xibo.deleteLayout(s1.xiboLayoutId!);
    await b.xibo.deleteLayout(s3.xiboLayoutId!);
    await reconcileScreens(b.deps);
    const first = await openLayoutAlerts();
    expect(first).toHaveLength(2);
    const layout = await recreate(s3.id);
    await reconcileScreens(b.deps);
    const after = await openLayoutAlerts();
    expect(after).toHaveLength(2);
    const of = (id: string) => after.find((a) => a.details.screenId === id)!;
    expect(of(s3.id).message).toMatch(SHOWING);
    expect(of(s3.id).message).toContain("Écran « Caisse »");
    expect(of(s3.id).message).toContain(`layout n° ${layout.layoutId}`);
    expect(of(s3.id).id).toBe(first.find((a) => a.details.screenId === s3.id)!.id);
    expect(of(s1.id)).toEqual(first.find((a) => a.details.screenId === s1.id));
    expect(of(s1.id).message).toContain(OLD_END);
    expect(of(s1.id).message).not.toMatch(SHOWING);
  });

  it("alerte marquée comme traitée par l'équipe : jamais réécrite après coup", async () => {
    await b.xibo.deleteLayout((await screen()).xiboLayoutId!);
    await reconcileScreens(b.deps);
    const [opened] = await openLayoutAlerts();
    const handled = await data.alerts.markHandled(b.ctx.admin, opened!.id);
    expect(handled.resolved).toBe(true);
    await recreate();
    await reconcileScreens(b.deps);
    const [row] = await b.handle.db.select().from(alerts).where(eq(alerts.id, opened!.id));
    expect(row!.resolved).toBe(true);
    expect(row!.message).toBe(opened!.message);
    expect(row!.details).toEqual(opened!.details);
    // Au plus une alerte ouverte pour cet écart.
    expect((await openLayoutAlerts()).length).toBeLessThanOrEqual(1);
  });

  it("écran passé de A à B après l'alerte : l'ancienne alerte de A ne prend jamais le texte de B ; B a la sienne", async () => {
    const { alert } = await showingAlert();
    const [clientB] = await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B));
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    await assign(b.ids.screen1, b.ids.B, "Écran secret de B");
    await drain();
    // Préparation pour B : nouvelle mise en page enregistrée ; on la supprime et on en recrée une.
    await b.xibo.deleteLayout((await screen()).xiboLayoutId!);
    await recreate();
    await reconcileScreens(b.deps);
    const [old] = await b.handle.db.select().from(alerts).where(eq(alerts.id, alert.id));
    expect(old!.clientId).toBe(b.ids.A);
    expect(old!.message).toBe(alert.message);
    expect(old!.message).not.toContain("Écran secret de B");
    expect(old!.message).not.toContain(clientB!.name);
    const open = await openLayoutAlerts();
    expect(open).toHaveLength(1);
    expect(open[0]!.clientId).toBe(b.ids.B);
    expect(open[0]!.id).not.toBe(alert.id);
    expect(open[0]!.message).toMatch(SHOWING);
    expect(open[0]!.message).toContain("Écran secret de B");
    expect(open[0]!.message).not.toContain("Le Comptoir");
  });
});
