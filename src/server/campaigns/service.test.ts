// T09b : service des campagnes — saisie validée, tâche créée dans la même
// transaction, pause / reprise / copie / suppression, et isolation entre clients.
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, CAMPAIGN_BEING_DELETED, NotFoundError, ValidationError } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { auditLog, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import {
  CampaignFormError,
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

describe("createCampaign", () => {
  it("crée la campagne, ses médias, ses écrans et la tâche sync_campaign", async () => {
    const { campaign, job } = await createCampaign(f.ctx.a, formA(), opts());
    expect(campaign).toMatchObject({ clientId: f.ids.A, name: "Happy hour", status: "active", deletingAt: null });
    expect(job).toMatchObject({ type: "sync_campaign", clientId: f.ids.A, status: "pending" });
    expect(job.payload).toMatchObject({ campaignId: campaign.id });
    expect(await f.data.campaigns.listMedia(f.ctx.a, campaign.id)).toEqual([f.ids.mediaA]);
    expect(await f.data.campaigns.listScreens(f.ctx.a, campaign.id)).toEqual([f.ids.screenA]);
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, campaign.id));
    expect(audits.map((a) => a.action)).toContain("campaign.create");
  });

  it("refuse une saisie invalide avec un message par champ, sans rien créer", async () => {
    const before = (await listCampaigns(f.ctx.a, opts())).length;
    const error = await createCampaign(f.ctx.a, formA({ name: " ", mediaIds: [] }), opts()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CampaignFormError);
    expect((error as CampaignFormError).errors).toMatchObject({ name: expect.any(String), mediaIds: expect.any(String) });
    expect((await listCampaigns(f.ctx.a, opts())).length).toBe(before);
  });

  it("refuse une campagne déjà terminée à la création", async () => {
    await expect(
      createCampaign(f.ctx.a, formA({ startDate: "2026-01-01", endDate: "2026-01-31" }), opts()),
    ).rejects.toBeInstanceOf(CampaignFormError);
  });

  it("refuse un média pas encore envoyé et un écran pas préparé (messages clairs)", async () => {
    await f.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, f.ids.mediaA));
    await expect(createCampaign(f.ctx.a, formA(), opts())).rejects.toThrow(/Promo café.*pas encore prêt/);
    await f.handle.db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
    await f.handle.db.update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, f.ids.screenA));
    await expect(createCampaign(f.ctx.a, formA(), opts())).rejects.toThrow(/Vitrine.*pas encore prêt/);
    expect((await listCampaigns(f.ctx.a, opts())).map((c) => c.name)).not.toContain("Happy hour");
  });

  it("isolation : un média ou un écran d'un autre client est introuvable", async () => {
    await expect(createCampaign(f.ctx.a, formA({ mediaIds: [f.ids.mediaB] }), opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(createCampaign(f.ctx.a, formA({ screenIds: [f.ids.screenB] }), opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(createCampaign(f.ctx.adminAsA, formA({ mediaIds: [f.ids.mediaB] }), opts())).rejects.toBeInstanceOf(NotFoundError);
  });

  it("isolation : un client ne peut pas créer chez un autre client", async () => {
    await expect(createCampaign(f.ctx.a, formA({ clientId: f.ids.B }), opts())).rejects.toThrow();
    expect((await listCampaigns(f.ctx.b, opts())).map((c) => c.name)).not.toContain("Happy hour");
  });
});

describe("updateCampaign", () => {
  it("modifie la règle et les listes, une seule tâche active par campagne (compteur incrémenté)", async () => {
    const { campaign, job } = await createCampaign(f.ctx.a, formA(), opts());
    const updated = await updateCampaign(f.ctx.a, campaign.id, formA({ startTime: "18:00", name: "Apéro" }), opts());
    expect(updated.campaign).toMatchObject({ name: "Apéro", startTime: "18:00" });
    expect(updated.job.id).toBe(job.id);
    expect(updated.job.payload).toMatchObject({ syncRequests: 1 });
    expect(await syncJobs(campaign.id)).toHaveLength(1);
  });

  it("isolation : une tâche active d'un autre client visant la campagne n'est jamais réutilisée", async () => {
    const [foreign] = await f.handle.db
      .insert(jobs)
      .values({ clientId: f.ids.B, type: "sync_campaign", createdByRole: "client", payload: { campaignId: f.ids.campaignA, syncRequests: 0 } })
      .returning();
    const { job } = await updateCampaign(f.ctx.a, f.ids.campaignA, formA(), opts());
    expect(job.id).not.toBe(foreign!.id);
    expect(job.clientId).toBe(f.ids.A);
    const after = (await f.handle.db.select().from(jobs).where(eq(jobs.id, foreign!.id)))[0]!;
    expect(after.payload).toEqual({ campaignId: f.ids.campaignA, syncRequests: 0 });
  });

  it("isolation : un client ne peut pas créer lui-même une tâche sync_campaign", async () => {
    await expect(
      f.data.jobs.create(f.ctx.b, { type: "sync_campaign", payload: { campaignId: f.ids.campaignB } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      f.data.jobs.create(f.ctx.b, { type: "sync_campaign", payload: { campaignId: f.ids.campaignA } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("isolation : un client ne lit ni ne modifie la campagne d'un autre (introuvable)", async () => {
    await expect(getCampaign(f.ctx.b, f.ids.campaignA, opts())).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      updateCampaign(f.ctx.b, f.ids.campaignA, formA({ mediaIds: [f.ids.mediaB], screenIds: [f.ids.screenB] }), opts()),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect((await row(f.ids.campaignA))?.name).toBe("Petit-déj");
    expect(await syncJobs(f.ids.campaignA)).toHaveLength(0);
  });

  it("isolation : impossible d'ajouter à sa campagne le média ou l'écran d'un autre", async () => {
    await expect(
      updateCampaign(f.ctx.a, f.ids.campaignA, formA({ mediaIds: [f.ids.mediaB] }), opts()),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      updateCampaign(f.ctx.a, f.ids.campaignA, formA({ screenIds: [f.ids.screenB] }), opts()),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("pause, reprise", () => {
  it("pause : statut « en pause », campagne gardée, tâche créée ; reprise : active + tâche", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await f.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.type, "sync_campaign"));
    const paused = await pauseCampaign(f.ctx.a, campaign.id, opts());
    expect(paused.campaign.status).toBe("paused");
    expect(paused.job.type).toBe("sync_campaign");
    expect(await row(campaign.id)).toBeDefined();
    // Nouveau clic sur « Pause » : la synchronisation est relancée (même tâche active).
    expect((await pauseCampaign(f.ctx.a, campaign.id, opts())).job.id).toBe(paused.job.id);
    const resumed = await resumeCampaign(f.ctx.a, campaign.id, opts());
    expect(resumed.campaign.status).toBe("active");
    expect(resumed.job.id).toBe(paused.job.id);
  });

  it("isolation : un client ne peut ni pauser ni reprendre la campagne d'un autre", async () => {
    await expect(pauseCampaign(f.ctx.b, f.ids.campaignA, opts())).rejects.toBeInstanceOf(NotFoundError);
    await f.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
    await expect(resumeCampaign(f.ctx.b, f.ids.campaignA, opts())).rejects.toBeInstanceOf(NotFoundError);
    expect((await row(f.ids.campaignA))?.status).toBe("paused");
  });
});

describe("média en cours de suppression", () => {
  it("refusé à la modification et à la reprise, avec un message clair", async () => {
    const { campaign } = await createCampaign(f.ctx.a, formA(), opts());
    await f.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.type, "sync_campaign"));
    await pauseCampaign(f.ctx.a, campaign.id, opts());
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, f.ids.mediaA));
    await expect(updateCampaign(f.ctx.a, campaign.id, formA(), opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(resumeCampaign(f.ctx.a, campaign.id, opts())).rejects.toThrow(/Promo café.*en cours de suppression/);
    expect((await row(campaign.id))?.status).toBe("paused");
  });
});

describe("duplicateCampaign", () => {
  it("copie « Copie de … » en pause, mêmes médias et écrans, aucune tâche", async () => {
    const copy = await duplicateCampaign(f.ctx.a, f.ids.campaignA, opts());
    expect(copy).toMatchObject({ name: "Copie de Petit-déj", status: "paused", clientId: f.ids.A, xiboCampaignId: null });
    expect(await f.data.campaigns.listMedia(f.ctx.a, copy.id)).toEqual([f.ids.mediaA]);
    expect(await f.data.campaigns.listScreens(f.ctx.a, copy.id)).toEqual([f.ids.screenA]);
    expect(await syncJobs(copy.id)).toHaveLength(0);
  });

  it("isolation : un client ne peut pas dupliquer la campagne d'un autre", async () => {
    await expect(duplicateCampaign(f.ctx.b, f.ids.campaignA, opts())).rejects.toBeInstanceOf(NotFoundError);
    expect((await listCampaigns(f.ctx.b, opts())).map((c) => c.name)).not.toContain("Copie de Petit-déj");
  });
});

describe("deleteCampaign", () => {
  it("marque « en cours de suppression », crée la tâche, garde la ligne et refuse toute modification", async () => {
    const { campaign, job } = await deleteCampaign(f.ctx.a, f.ids.campaignA, opts());
    expect(campaign.deletingAt).not.toBeNull();
    expect(job.type).toBe("sync_campaign");
    expect(await row(f.ids.campaignA)).toBeDefined();
    await expect(updateCampaign(f.ctx.a, f.ids.campaignA, formA(), opts())).rejects.toThrow(CAMPAIGN_BEING_DELETED);
    await expect(pauseCampaign(f.ctx.a, f.ids.campaignA, opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(duplicateCampaign(f.ctx.a, f.ids.campaignA, opts())).rejects.toBeInstanceOf(ValidationError);
    // Double clic : la même tâche.
    expect((await deleteCampaign(f.ctx.a, f.ids.campaignA, opts())).job.id).toBe(job.id);
  });

  it("isolation : un client ne peut pas supprimer la campagne d'un autre", async () => {
    await expect(deleteCampaign(f.ctx.b, f.ids.campaignA, opts())).rejects.toBeInstanceOf(NotFoundError);
    expect((await row(f.ids.campaignA))?.deletingAt).toBeNull();
  });
});
