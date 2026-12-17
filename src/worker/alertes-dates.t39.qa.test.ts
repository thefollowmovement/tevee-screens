// QA T39 : dates écrites dans les alertes de l'équipe Tevee (heure de Paris) :
// nuits de changement d'heure, minuit, nouvel an ; jamais de date brute dans
// le message ni dans l'e-mail. Et conseils des alertes du commerçant : un
// gérant ne doit pas lire « vous pouvez réessayer » pour une campagne qu'il
// n'a pas le droit de relancer.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { loadClientAlerts } from "@/server/alerts/view";
import { listCampaignRows } from "@/server/campaigns/overview";
import { expressOverview } from "@/server/express/overview";
import {
  alerts,
  campaigns,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { openJobFailedAlert, refreshScreenAlerts } from "./alerts";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/**
 * JSON sans ses identifiants (UUID) ni ses dates ISO, complets seulement : tirés
 * au hasard ou de l'heure, ils peuvent contenir « 500 » (ex. `…:47.500Z`).
 */
const jsonWithoutIds = (value: unknown) =>
  JSON.stringify(value)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<date>");

const CASES: [string, string, string][] = [
  ["juste avant le passage à l'heure d'été", "2026-03-29T00:59:59Z", "29/03/2026 01:59"],
  ["juste après le passage à l'heure d'été", "2026-03-29T01:00:00Z", "29/03/2026 03:00"],
  ["avant le passage à l'heure d'hiver", "2026-10-24T23:59:00Z", "25/10/2026 01:59"],
  ["après le passage à l'heure d'hiver", "2026-10-25T02:00:00Z", "25/10/2026 03:00"],
  ["minuit à Paris (23:00 UTC la veille)", "2026-12-14T23:00:00Z", "15/12/2026 00:00"],
  ["nouvel an à Paris", "2026-12-31T23:30:00Z", "01/01/2027 00:30"],
];

describe("QA T39 — dates des alertes en heure de Paris", () => {
  it.each(CASES)("%s : « ne répond plus » et « introuvable »", async (_name, instant, expected) => {
    const at = new Date(instant);
    b.shift(at.getTime() + 3 * 3_600_000 - Date.now());
    await b.handle.db.update(screens).set({ online: false, lastSeenAt: at }).where(eq(screens.id, b.ids.screen1));
    await b.handle.db.update(screens).set({ xiboMissingAt: at }).where(eq(screens.id, b.ids.screen3));
    await refreshScreenAlerts(b.deps, [b.ids.screen1, b.ids.screen3]);
    const rows = await b.handle.db.select().from(alerts);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.message).toContain(`depuis le ${expected} (heure de Paris)`);
      expect(row.message).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    }
    // L'instant exact reste dans l'épisode (une coupure = une alerte), même quand l'heure affichée existe deux fois.
    expect(rows.every((r) => r.episode!.endsWith(at.toISOString()))).toBe(true);
  });

  it("25 octobre, 02:30 vécu deux fois : deux coupures distinctes, l'instant exact reste dans les détails", async () => {
    for (const instant of ["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]) {
      const at = new Date(instant);
      b.shift(at.getTime() + 50 * 60_000 - Date.now());
      await b.handle.db.update(alerts).set({ resolved: true, resolvedAt: at });
      await b.handle.db.update(screens).set({ online: false, lastSeenAt: at }).where(eq(screens.id, b.ids.screen1));
      await refreshScreenAlerts(b.deps, [b.ids.screen1]);
    }
    const rows = await b.handle.db.select().from(alerts);
    expect(rows.map((r) => r.details.lastSeenAt).sort()).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]);
    const shown = new Map(rows.map((r) => [r.details.lastSeenAt, r.message]));
    expect(shown.get("2026-10-25T00:30:00.000Z")).toContain("25/10/2026 02:30 (heure d'été, heure de Paris)");
    expect(shown.get("2026-10-25T01:30:00.000Z")).toContain("25/10/2026 02:30 (heure d'hiver, heure de Paris)");
  });

  it.each([
    ["2026-10-25T00:30:45.250Z", "heure d'été"],
    ["2026-10-25T01:30:45.250Z", "heure d'hiver"],
  ])("25 octobre, instant avec des secondes (%s) : « %s », pour « ne répond plus » et « introuvable »", async (instant, season) => {
    const at = new Date(instant);
    b.shift(at.getTime() + 3 * 3_600_000 - Date.now());
    await b.handle.db.update(screens).set({ online: false, lastSeenAt: at }).where(eq(screens.id, b.ids.screen1));
    await b.handle.db.update(screens).set({ xiboMissingAt: at }).where(eq(screens.id, b.ids.screen3));
    await refreshScreenAlerts(b.deps, [b.ids.screen1, b.ids.screen3]);
    const rows = await b.handle.db.select().from(alerts);
    expect(rows.map((r) => r.type).sort()).toEqual(["screen_missing", "screen_offline"]);
    for (const row of rows) expect(row.message, row.type).toContain(`depuis le 25/10/2026 02:30 (${season}, heure de Paris)`);
  });
});

describe("QA T39 — conseil d'une alerte de campagne : suivable par la personne qui le lit", () => {
  /** Campagne en échec sur les écrans donnés ; renvoie ce que lit le gérant de « Le Comptoir ». */
  async function failedCampaignSeenByManager(where: "own" | "shared") {
    const { db } = b.handle;
    const data = createDataAccess(db);
    const [other] = await db.insert(restaurants).values({ clientId: b.ids.A, name: "Autre restaurant" }).returning();
    await db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen1));
    await db.update(screens).set({ restaurantId: other!.id }).where(eq(screens.id, b.ids.screen3));
    const [manager] = await db
      .insert(users)
      .values({ email: "gerant@example.com", name: "Manager", role: "client", clientId: b.ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: manager!.id, restaurantId: b.ids.restaurantA, clientId: b.ids.A });
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Promo", frequency: "daily", weekdays: [], allDay: true, startDate: "2026-01-01", mode: "replace" })
      .returning();
    const screenIds = where === "own" ? [b.ids.screen1] : [b.ids.screen1, b.ids.screen3];
    await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: c!.id, screenId })));
    const [job] = await db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "sync_campaign", status: "failed", error: "x", createdByRole: "client", payload: { campaignId: c!.id } })
      .returning();
    await openJobFailedAlert(b.deps, job!, "x");
    const ctx = { userId: manager!.id, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] } as AccessContext;
    const rows = await listCampaignRows(ctx, new Date(), { data, library: [] });
    const open = async (locale: "fr" | "en") =>
      (await loadClientAlerts(ctx, new Date(), { data, emailConfigured: false, offlineAfterMinutes: 15, locale })).open.map((a) => a.text);
    return { editable: rows[0]?.editable, fr: await open("fr"), en: await open("en") };
  }

  it("campagne de son seul restaurant : bouton « Réessayer » disponible, le conseil est vrai", async () => {
    const seen = await failedCampaignSeenByManager("own");
    expect(seen.editable).toBe(true);
    expect(seen.fr).toHaveLength(1);
    expect(seen.fr[0]).toContain("Ouvrez la page « Campagnes » pour voir son état");
  });

  it("campagne partagée avec un autre restaurant (lecture seule) : ne promet pas « vous pouvez réessayer »", async () => {
    const seen = await failedCampaignSeenByManager("shared");
    expect(seen.editable).toBe(false);
    for (const text of seen.fr) expect(text).not.toContain("Vous pouvez réessayer");
    for (const text of seen.en) expect(text).not.toContain("You can try again");
  });
});

describe("QA T39 tour 2 — arrêt d'une diffusion express partagée en échec, lu par un gérant limité", () => {
  it.each(["own", "shared"] as const)("%s : bouton réservé au responsable si partagée ; l'alerte ne promet jamais de réessayer", async (where) => {
    const { db } = b.handle;
    const data = createDataAccess(db);
    const [other] = await db.insert(restaurants).values({ clientId: b.ids.A, name: "SECRET-RESTO" }).returning();
    await db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen1));
    await db.update(screens).set({ restaurantId: other!.id, name: "SECRET-ECRAN" }).where(eq(screens.id, b.ids.screen3));
    const [m] = await db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 900 })
      .returning();
    const now = new Date();
    const [e] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: b.ids.A, mediaId: m!.id, status: "cancelled", xiboEventId: 77,
        startsAt: new Date(now.getTime() - 3_600_000), endsAt: new Date(now.getTime() + 3_600_000),
      })
      .returning();
    const screenIds = where === "own" ? [b.ids.screen1] : [b.ids.screen1, b.ids.screen3];
    await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: e!.id, screenId })));
    const [job] = await db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "sync_express", status: "failed", error: "POST /api/schedule 500", createdByRole: "client", payload: { broadcastId: e!.id } })
      .returning();
    await openJobFailedAlert(b.deps, job!, "POST /api/schedule 500");
    const ctx: AccessContext = { userId: b.ids.userA, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
    for (const locale of ["fr", "en"] as const) {
      const overview = await expressOverview(ctx, { data, now, locale });
      const [view] = [...overview.current, ...overview.upcoming, ...overview.recent];
      expect(view).toMatchObject({
        status: "stopping", canCancel: where === "own", stopReservedToOwner: where === "shared", otherScreenCount: where === "own" ? 0 : 1,
      });
      const texts = (await loadClientAlerts(ctx, now, { data, emailConfigured: false, offlineAfterMinutes: 1_000_000, locale })).open.map((a) => a.text);
      expect(texts).toEqual([
        locale === "fr"
          ? "Une diffusion express n'a pas pu être lancée ou arrêtée. Ouvrez la page « Diffusion express » pour voir son état."
          : "An express broadcast couldn't be started or stopped. Open the “Express broadcast” page to see its status.",
      ]);
      expect(jsonWithoutIds([overview, texts])).not.toMatch(/SECRET|\/api|500/);
    }
  });
});
