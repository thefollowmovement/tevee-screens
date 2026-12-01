// QA T09b : service des campagnes — isolation (client B, admin dans l'espace d'un client),
// saisies invalides, copie, reprise refusée, campagne en cours de suppression.
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAMPAIGN_BEING_DELETED, NotFoundError, ValidationError } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import {
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  getCampaign,
  listCampaigns,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "./service";

let f: Fixture;
const NOW = new Date("2026-11-25T09:00:00Z");

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  // Médias envoyés à Xibo, écrans préparés pour leur client.
  await db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
  await db.update(media).set({ xiboMediaId: 9002 }).where(eq(media.id, f.ids.mediaB));
  await db.update(screens).set({ xiboPlaylistId: 301 }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ xiboPlaylistId: 302 }).where(eq(screens.id, f.ids.screenB));
  await db.insert(jobs).values([
    { clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } },
    { clientId: f.ids.B, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenB } },
  ]);
  // Les événements du jeu de données bloqueraient la suppression (FK RESTRICT).
  await db.delete(campaignXiboEvents);
});
afterEach(async () => {
  await f.handle.close();
});

const opts = () => ({ data: f.data, now: NOW });
const formA = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  mediaIds: [f.ids.mediaA],
  screenIds: [f.ids.screenA],
  ...patch,
});
const syncJobs = (campaignId: string) =>
  f.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`));
const row = async (id: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];

const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|displaygroup/i;
const SAFE = (e: unknown) => e instanceof NotFoundError || e instanceof ValidationError;

describe("QA T09b — isolation", () => {
  it("admin dans l'espace du client A : agit sur A, la campagne de B est introuvable pour toutes les fonctions", async () => {
    const ctx = f.ctx.adminAsA;
    const id = f.ids.campaignB;
    const formB = formA({ mediaIds: [f.ids.mediaB], screenIds: [f.ids.screenB] });
    await expect(getCampaign(ctx, id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(updateCampaign(ctx, id, formB, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(pauseCampaign(ctx, id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(resumeCampaign(ctx, id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(duplicateCampaign(ctx, id, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(deleteCampaign(ctx, id, opts())).rejects.toBeInstanceOf(NotFoundError);
    expect((await listCampaigns(ctx, opts())).map((c) => c.clientId)).not.toContain(f.ids.B);
    expect((await row(id))?.deletingAt).toBeNull();
    expect(await syncJobs(id)).toHaveLength(0);
    // Dans l'espace de A, une création va chez A même si un autre client est demandé.
    const created: unknown = await createCampaign(ctx, formA({ clientId: f.ids.B }), opts()).catch((e: unknown) => e);
    if (created instanceof Error) expect(SAFE(created) || (created as Error).name === "AccessDeniedError").toBe(true);
    else expect((created as { campaign: { clientId: string } }).campaign.clientId).toBe(f.ids.A);
  });

  it("client B : aucune fonction n'atteint la campagne de A (introuvable), ni sa copie", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    for (const call of [
      () => getCampaign(f.ctx.b, campaign.id, opts()),
      () => updateCampaign(f.ctx.b, campaign.id, formA({ mediaIds: [f.ids.mediaB], screenIds: [f.ids.screenB] }), opts()),
      () => pauseCampaign(f.ctx.b, campaign.id, opts()),
      () => resumeCampaign(f.ctx.b, campaign.id, opts()),
      () => duplicateCampaign(f.ctx.b, campaign.id, opts()),
      () => deleteCampaign(f.ctx.b, campaign.id, opts()),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await syncJobs(campaign.id)).toHaveLength(1);
    expect((await row(campaign.id))).toMatchObject({ status: "active", deletingAt: null, name: "Happy hour" });
  });

  it("admin global sans client choisi : création refusée", async () => {
    await expect(createCampaign(f.ctx.admin, formA(), opts())).rejects.toThrow();
  });

  it("admin global : média de A + écran de B dans une même campagne refusé", async () => {
    await expect(
      createCampaign(f.ctx.admin, formA({ clientId: f.ids.A, screenIds: [f.ids.screenB] }), opts()),
    ).rejects.toThrow();
    expect((await listCampaigns(f.ctx.a, opts())).map((c) => c.name)).not.toContain("Happy hour");
  });
});

describe("QA T09b — saisies invalides", () => {
  it.each([
    ["mediaIds absent", { mediaIds: undefined as unknown as string[] }],
    ["screenIds null", { screenIds: null as unknown as string[] }],
    ["aucun écran", { screenIds: [] }],
    ["média en double", { mediaIds: ["DUP", "DUP"] }],
    ["identifiant mal formé", { mediaIds: ["pas-un-uuid"] }],
    ["identifiant inconnu", { screenIds: ["00000000-0000-4000-8000-000000000000"] }],
    ["nom trop long", { name: "x".repeat(81) }],
    ["fin avant début", { startTime: "19:00", endTime: "17:00" }],
    ["date impossible", { startDate: "2026-02-30" }],
  ])("%s : refus propre, rien de créé", async (_label, patch) => {
    const p = { ...patch } as Partial<CampaignFormInput>;
    if (p.mediaIds?.[0] === "DUP") p.mediaIds = [f.ids.mediaA, f.ids.mediaA];
    const before = await f.handle.db.select().from(campaigns);
    const beforeJobs = await f.handle.db.select().from(jobs);
    const error = await createCampaign(f.ctx.a, formA(p), opts()).catch((e: unknown) => e);
    expect(SAFE(error)).toBe(true);
    expect((error as Error).message).not.toMatch(JARGON);
    expect(await f.handle.db.select().from(campaigns)).toHaveLength(before.length);
    expect(await f.handle.db.select().from(jobs)).toHaveLength(beforeJobs.length);
  });

  it("média en cours de suppression : refusé à la création", async () => {
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, f.ids.mediaA));
    await expect(createCampaign(f.ctx.a, formA(), opts())).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("QA T09b — copie, reprise, suppression", () => {
  it("copie d'un nom de 80 caractères : nom tronqué à 80 (accents/hors plan de base compris), copie en pause", async () => {
    // T09e : emoji refusé dans un nom, idéogramme hors plan de base à la place.
    const long = "é".repeat(78) + "\u{20000}x";
    const { campaign } = await createCampaign(f.ctx.a, formA({ name: long }), opts());
    const copy = await duplicateCampaign(f.ctx.a, campaign.id, opts());
    expect([...copy.name].length).toBeLessThanOrEqual(80);
    expect(copy.name.startsWith("Copie de ")).toBe(true);
    expect(copy.status).toBe("paused");
    // La copie se modifie et se supprime indépendamment.
    await deleteCampaign(f.ctx.a, copy.id, opts());
    expect((await row(campaign.id))?.deletingAt).toBeNull();
  });

  it("campagne en pause modifiée avec un média pas prêt : accepté, mais la reprise est refusée clairement", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await pauseCampaign(f.ctx.a, campaign.id, opts());
    await f.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, f.ids.mediaA));
    await updateCampaign(f.ctx.a, campaign.id, formA({ startTime: "18:00" }), opts());
    const error = await resumeCampaign(f.ctx.a, campaign.id, opts()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).not.toMatch(JARGON);
    expect((await row(campaign.id))?.status).toBe("paused");
  });

  it("reprise refusée si l'écran n'est plus préparé (dernière préparation en échec)", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await pauseCampaign(f.ctx.a, campaign.id, opts());
    await f.handle.db.insert(jobs).values({
      clientId: f.ids.A,
      type: "prepare_screen",
      status: "failed",
      createdByRole: "admin",
      payload: { screenId: f.ids.screenA },
      createdAt: new Date(Date.now() + 60_000),
    });
    await expect(resumeCampaign(f.ctx.a, campaign.id, opts())).rejects.toBeInstanceOf(ValidationError);
  });

  it("campagne en cours de suppression : reprise, médias/écrans directs refusés ; elle reste lisible", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await pauseCampaign(f.ctx.a, campaign.id, opts());
    await deleteCampaign(f.ctx.a, campaign.id, opts());
    await expect(resumeCampaign(f.ctx.a, campaign.id, opts())).rejects.toThrow(CAMPAIGN_BEING_DELETED);
    await expect(f.data.campaigns.setMedia(f.ctx.a, campaign.id, [])).rejects.toThrow(CAMPAIGN_BEING_DELETED);
    await expect(f.data.campaigns.setScreens(f.ctx.a, campaign.id, [])).rejects.toThrow(CAMPAIGN_BEING_DELETED);
    expect((await getCampaign(f.ctx.a, campaign.id, opts())).deletingAt).not.toBeNull();
    expect(await syncJobs(campaign.id)).toHaveLength(1);
  });
});
