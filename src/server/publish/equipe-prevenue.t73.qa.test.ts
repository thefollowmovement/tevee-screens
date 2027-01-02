// T73 (QA) : e-mails d'alerte éteints ou en échec, aucun texte montré au
// commerçant ne doit dire « L'équipe Tevee est prévenue », quelle que soit la
// panne (publication, campagne, diffusion express) ; et rien d'autre de l'état
// du service ne sort.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { translateRef } from "@/i18n";
import { listCampaignRows } from "@/server/campaigns/overview";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { campaigns, campaignScreens, expressBroadcasts, expressBroadcastScreens, jobs, media, serviceState } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { getPublicationState } from "@/server/publish";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { PUBLISH_MEDIA_PREPARING_TIMEOUT } from "./state";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const PROMISE = /prévenue|notified/i;
const STATES = [
  ["éteints", { emailEnabled: false, emailDisabledReason: "ALERT_SMTP_URL manquant(s)" }],
  ["en échec", { emailEnabled: true, emailFailingSince: new Date(), emailLastError: "refus-factice-smtp" }],
] as const;

describe.each(STATES)("e-mails %s", (_label, state) => {
  beforeEach(async () => void (await b.handle.db.insert(serviceState).values(state)));

  it.each([
    ["erreur technique", "POST /api/schedule 500"],
    ["sans détail", null],
    ["média pas préparé à temps", PUBLISH_MEDIA_PREPARING_TIMEOUT("menu.mp4")],
  ])("publication ratée (%s) : pas de fausse promesse", async (_l, error) => {
    await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "publish", status: "failed", payload: { screenId: b.ids.screen1 }, error });
    const publication = await getPublicationState(b.ctx.a, b.ids.screen1, data);
    expect(publication.status).toBe("failed");
    expect(publication.message).not.toMatch(PROMISE);
    expect(JSON.stringify(publication)).not.toMatch(/refus-factice|ALERT_SMTP|service_state/);
  });

  it.each([CAMPAIGN_MESSAGES.failed, CAMPAIGN_MESSAGES.mediaPreparingTimeout])("campagne ratée : pas de fausse promesse (%s)", async (error) => {
    const [c] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Soldes", frequency: "daily", mode: "replace", allDay: true, startDate: "2026-01-01" })
      .returning();
    await b.handle.db.insert(campaignScreens).values({ campaignId: c!.id, screenId: b.ids.screen1 });
    await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: c!.id }, error });
    const [row] = await listCampaignRows(b.ctx.a, new Date(), { data, library: [] });
    expect(row!.sync).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(row!.sync)).not.toMatch(PROMISE);
  });

  it("diffusion express ratée : pas de fausse promesse", async () => {
    const [m] = await b.handle.db.insert(media).values({ clientId: b.ids.A, name: "promo.png", type: "image", sizeBytes: 1, mimeType: "image/png" }).returning();
    const [e] = await b.handle.db
      .insert(expressBroadcasts)
      .values({ clientId: b.ids.A, mediaId: m!.id, startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000) })
      .returning();
    await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: b.ids.screen1 });
    await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "sync_express", status: "failed", payload: { broadcastId: e!.id }, error: "HTTP 500" });
    const text = JSON.stringify(await expressOverview(b.ctx.a, { data }));
    expect(text).toContain("n'a pas pu être lancée");
    expect(text).not.toMatch(PROMISE);
  });
});

it("état du service : refusé au commerçant, au gérant limité et dans l'espace d'un client ; l'essai aussi ; le oui/non est un vrai booléen", async () => {
  await b.handle.db.insert(serviceState).values({ emailEnabled: true, emailLastError: "secret", emailTestError: "equipe@example.com", diskFreeBytes: 42 });
  const contexts: AccessContext[] = [b.ctx.a, { ...b.ctx.a, restaurantIds: [] }, { ...b.ctx.admin, actingAsClientId: b.ids.B }];
  for (const ctx of contexts) {
    await expect(data.serviceState.get(ctx)).rejects.toThrow(AccessDeniedError);
    await expect(data.serviceState.requestEmailTest(ctx, new Date())).rejects.toThrow(AccessDeniedError);
    expect(await data.serviceState.alertEmailsWork(ctx)).toBe(true);
  }
  await expect(data.serviceState.alertEmailsWork(undefined as never)).rejects.toThrow(AccessDeniedError);
});

describe("tâches en échec enregistrées avant T73 (ancien texte français), lues par les vrais chargeurs", () => {
  const OLD = "L'équipe Tevee est prévenue si le problème persiste.";

  it("écran, campagne et diffusion express : texte actuel, bonne raison, en français et en anglais", async () => {
    const { db } = b.handle;
    await db.insert(serviceState).values({ emailEnabled: true });
    const [m] = await db.insert(media).values({ clientId: b.ids.A, name: "promo.png", type: "image", sizeBytes: 1, mimeType: "image/png" }).returning();
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Soldes", frequency: "daily", mode: "replace", allDay: true, startDate: "2026-01-01" })
      .returning();
    await db.insert(campaignScreens).values({ campaignId: c!.id, screenId: b.ids.screen1 });
    const [e] = await db
      .insert(expressBroadcasts)
      .values({ clientId: b.ids.A, mediaId: m!.id, startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000) })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: b.ids.screen1 });
    const failed = { clientId: b.ids.A, status: "failed" as const };
    await db.insert(jobs).values([
      { ...failed, type: "publish", payload: { screenId: b.ids.screen1 }, error: `Le média « a.mp4 » n'a pas pu être préparé à temps : publiez à nouveau dans quelques minutes. ${OLD}` },
      { ...failed, type: "sync_campaign", payload: { campaignId: c!.id }, error: `Un design de la campagne n'a pas pu être préparé à temps : réessayez dans quelques minutes. ${OLD}` },
      { ...failed, type: "sync_express", payload: { broadcastId: e!.id }, error: `Votre visuel n'a pas pu être préparé à temps : lancez une nouvelle diffusion dans quelques minutes. ${OLD}` },
    ]);
    const publication = await getPublicationState(b.ctx.a, b.ids.screen1, data);
    for (const [locale, reason, contact] of [
      ["fr", /préparé à temps/, /contactez l'équipe Tevee/],
      ["en", /in time/, /contact the Tevee team/],
    ] as const) {
      const [row] = await listCampaignRows(b.ctx.a, new Date(), { data, library: [], locale });
      const view = (await expressOverview(b.ctx.a, { data, locale })).current[0];
      const texts = [translateRef(locale, publication.messageRef), row!.sync?.kind === "failed" ? row!.sync.message : "", view?.message ?? ""];
      for (const text of texts) {
        expect(text).toMatch(reason);
        expect(text).toMatch(contact);
        expect(text).not.toMatch(PROMISE);
      }
      expect(texts[0]).toContain("a.mp4");
    }
  });
});
