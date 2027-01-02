// T28 : une campagne en pause déjà terminée ne peut pas être reprise.
// « Terminée » = la fin de son dernier créneau (heure de Paris) est atteinte,
// même définition que l'état « Terminée » de la liste. Refus : statut « en
// pause » gardé, aucune tâche de mise à jour, aucune ligne « reprise » au
// journal. Isolation : l'accès est vérifié avant la date (un autre client
// reçoit « introuvable », jamais « terminée »).
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import {
  AccessDeniedError,
  CAMPAIGN_SHARED_DENIED,
  localizedErrorMessage,
  NotFoundError,
  ValidationError,
  type AccessContext,
} from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import {
  auditLog,
  campaignMedia,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  jobs,
  media,
  restaurants,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { isCampaignOver, resumeCampaign } from "./service";

const ENDED_FR = "Cette campagne est terminée\u00a0: changez ses dates pour la diffuser à nouveau.";
const ENDED_EN = "This campaign is finished: change its dates to show it again.";

let f: Fixture;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
  await db.update(media).set({ xiboMediaId: 9002 }).where(eq(media.id, f.ids.mediaB));
  await db.update(screens).set({ xiboPlaylistId: 301, restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ xiboPlaylistId: 302 }).where(eq(screens.id, f.ids.screenB));
  await db.insert(jobs).values([
    { clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } },
    { clientId: f.ids.B, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenB } },
  ]);
  await db.delete(campaignXiboEvents);
});
afterEach(async () => {
  vi.useRealTimers();
  await f.handle.close();
});

type Rule = {
  frequency: "once" | "daily" | "weekdays";
  weekdays?: number[];
  allDay?: boolean;
  startTime?: string | null;
  endTime?: string | null;
  startDate: string;
  endDate: string | null;
};

/** Campagne en pause, prête à être reprise (design envoyé, écran préparé). */
async function pausedCampaign(rule: Rule, owner: "A" | "B" = "A", screenIds?: string[]): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({
      clientId: owner === "A" ? f.ids.A : f.ids.B,
      name: "Soldes d'hiver",
      mode: "replace",
      status: "paused",
      weekdays: [],
      allDay: false,
      startTime: null,
      endTime: null,
      ...rule,
    })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId: owner === "A" ? f.ids.mediaA : f.ids.mediaB, position: 0 });
  for (const screenId of screenIds ?? [owner === "A" ? f.ids.screenA : f.ids.screenB]) {
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  }
  return row!.id;
}

const status = async (id: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.status;
const syncJobs = (campaignId: string) =>
  f.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`));
const resumeAudits = async (id: string) =>
  (await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, id))).filter((a) => a.action === "campaign.resume");

/** Refus « terminée » : erreur lisible, rien n'a bougé (statut, tâche, journal). */
async function expectRefused(ctx: AccessContext, id: string, now?: Date) {
  const error = await resumeCampaign(ctx, id, { data: f.data, ...(now ? { now } : {}) }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toBe(ENDED_FR);
  expect(await status(id)).toBe("paused");
  expect(await syncJobs(id)).toHaveLength(0);
  expect(await resumeAudits(id)).toHaveLength(0);
}

async function expectResumed(ctx: AccessContext, id: string, now?: Date) {
  const { campaign, job } = await resumeCampaign(ctx, id, { data: f.data, ...(now ? { now } : {}) });
  expect(campaign.status).toBe("active");
  expect(job.type).toBe("sync_campaign");
  expect(await status(id)).toBe("active");
  expect(await resumeAudits(id)).toHaveLength(1);
}

describe("T28 — reprise d'une campagne en pause terminée", () => {
  // Une seule fois, le 2026-11-25 de 10:00 à 18:00 (heure de Paris, UTC+1 en novembre).
  const once: Rule = { frequency: "once", startDate: "2026-11-25", endDate: "2026-11-25", startTime: "10:00", endTime: "18:00" };
  const END = new Date("2026-11-25T17:00:00Z");
  const minute = 60_000;

  it("fin passée d'une minute → refus, statut « en pause », aucune tâche, aucune reprise au journal", async () => {
    await expectRefused(f.ctx.a, await pausedCampaign(once), new Date(END.getTime() + minute));
  });

  it("fin dans une minute → reprise comme avant", async () => {
    await expectResumed(f.ctx.a, await pausedCampaign(once), new Date(END.getTime() - minute));
  });

  it("sans date de fin (tous les jours, commencée depuis longtemps) → reprise", async () => {
    const id = await pausedCampaign({ frequency: "daily", allDay: true, startDate: "2001-01-01", endDate: null });
    await expectResumed(f.ctx.a, id, new Date("2026-12-02T12:00:00Z"));
  });

  it("« tous les jours » dont la date de fin est passée → refus ; encore dans son dernier jour → reprise", async () => {
    const rule: Rule = { frequency: "daily", startDate: "2026-11-01", endDate: "2026-11-30", startTime: "08:00", endTime: "11:00" };
    await expectRefused(f.ctx.a, await pausedCampaign(rule), new Date("2026-12-01T09:00:00Z"));
    // Le 30 novembre à 10:59 (Paris) : dernier créneau en cours.
    await expectResumed(f.ctx.a, await pausedCampaign(rule), new Date("2026-11-30T09:59:00Z"));
  });

  it("« certains jours » : date de fin passée → refus ; date de fin à venir mais plus aucun jour coché avant → refus", async () => {
    await expectRefused(
      f.ctx.a,
      await pausedCampaign({ frequency: "weekdays", weekdays: [1, 3], allDay: true, startDate: "2026-10-01", endDate: "2026-11-20" }),
      new Date("2026-11-25T09:00:00Z"),
    );
    // Lundis seulement jusqu'au vendredi 27/11 : le dernier lundi (23/11) est passé le mercredi 25/11.
    const mondays = await pausedCampaign({ frequency: "weekdays", weekdays: [1], allDay: true, startDate: "2026-11-01", endDate: "2026-11-27" });
    await expectRefused(f.ctx.a, mondays, new Date("2026-11-25T09:00:00Z"));
    // Le lundi 23/11 en journée : encore diffusable.
    await expectResumed(f.ctx.a, mondays, new Date("2026-11-23T09:00:00Z"));
  });

  it("borne exacte, horloge figée (sans `now` passé) : fin = maintenant → refus ; 1 ms avant → reprise", async () => {
    const atEnd = await pausedCampaign(once);
    const before = await pausedCampaign(once);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(END);
      await expectRefused(f.ctx.a, atEnd);
      vi.setSystemTime(new Date(END.getTime() - 1));
      await expectResumed(f.ctx.a, before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("changement d'heure de mars (dimanche 29/03/2026, journée de 23 h) : fin à minuit = 22:00 UTC", async () => {
    const rule: Rule = { frequency: "daily", allDay: true, startDate: "2026-03-01", endDate: "2026-03-29" };
    // Heure d'été depuis 03:00 : minuit du 30 = 22:00 UTC (pas 23:00).
    await expectResumed(f.ctx.a, await pausedCampaign(rule), new Date("2026-03-29T21:59:00Z"));
    await expectRefused(f.ctx.a, await pausedCampaign(rule), new Date("2026-03-29T22:00:00Z"));
    await expectRefused(f.ctx.a, await pausedCampaign(rule), new Date("2026-03-29T22:30:00Z"));
  });

  it("changement d'heure d'octobre (dimanche 25/10/2026, journée de 25 h) : fin à minuit = 23:00 UTC", async () => {
    const rule: Rule = { frequency: "daily", allDay: true, startDate: "2026-10-01", endDate: "2026-10-25" };
    // Heure d'hiver depuis 03:00 : minuit du 26 = 23:00 UTC (pas 22:00).
    await expectResumed(f.ctx.a, await pausedCampaign(rule), new Date("2026-10-25T22:30:00Z"));
    await expectRefused(f.ctx.a, await pausedCampaign(rule), new Date("2026-10-25T23:00:00Z"));
  });

  it("fin dans l'heure répétée d'octobre (02:30, la première = heure d'été, 00:30 UTC), horloge figée", async () => {
    const rule: Rule = { frequency: "once", startDate: "2026-10-24", endDate: "2026-10-25", startTime: "20:00", endTime: "02:30" };
    const atEnd = await pausedCampaign(rule);
    const before = await pausedCampaign(rule);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-10-25T00:30:00Z"));
      await expectRefused(f.ctx.a, atEnd);
      vi.setSystemTime(new Date("2026-10-25T00:29:00Z"));
      await expectResumed(f.ctx.a, before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("message en français et en anglais, sans mot technique", async () => {
    const id = await pausedCampaign(once);
    const error = (await resumeCampaign(f.ctx.a, id, { data: f.data, now: new Date(END.getTime() + minute) }).catch(
      (e: unknown) => e,
    )) as ValidationError;
    expect(fr["campaignError.endedResume"]).toBe(ENDED_FR);
    expect(en["campaignError.endedResume"]).toBe(ENDED_EN);
    expect(localizedErrorMessage("fr", error)).toBe(ENDED_FR);
    expect(localizedErrorMessage("en", error)).toBe(ENDED_EN);
    for (const text of [ENDED_FR, ENDED_EN]) expect(text).not.toMatch(/xibo|playlist|layout|schedule|event|\b[45]\d\d\b/i);
  });

  it("campagne déjà active (nouveau clic après un échec) : la mise à jour est relancée comme avant", async () => {
    const id = await pausedCampaign(once);
    await f.handle.db.update(campaigns).set({ status: "active" }).where(eq(campaigns.id, id));
    const { campaign } = await resumeCampaign(f.ctx.a, id, { data: f.data, now: new Date(END.getTime() + minute) });
    expect(campaign.status).toBe("active");
  });

  it("isCampaignOver : même définition que l'état « Terminée » (fin incluse), jamais vrai sans fin", () => {
    const rule = { frequency: "once" as const, weekdays: [], allDay: false, startTime: "10:00", endTime: "18:00", startDate: "2026-11-25", endDate: "2026-11-25", mode: "replace" as const };
    expect(isCampaignOver(rule, END)).toBe(true);
    expect(isCampaignOver(rule, new Date(END.getTime() - 1))).toBe(false);
    expect(isCampaignOver({ ...rule, frequency: "daily", endDate: null }, new Date("2099-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("T28 — isolation et rôles inchangés", () => {
  const ended: Rule = { frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2026-11-20" };
  const NOW = new Date("2026-12-02T10:00:00Z");

  it("un autre client : « introuvable » (jamais « terminée »), rien ne bouge", async () => {
    const id = await pausedCampaign(ended);
    await expect(resumeCampaign(f.ctx.b, id, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
    const future = await pausedCampaign({ ...ended, endDate: "2037-01-01" });
    await expect(resumeCampaign(f.ctx.b, future, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
    for (const c of [id, future]) {
      expect(await status(c)).toBe("paused");
      expect(await syncJobs(c)).toHaveLength(0);
    }
  });

  it("admin dans l'espace du client : même refus ; dans l'espace d'un autre client : « introuvable »", async () => {
    const id = await pausedCampaign(ended);
    await expectRefused(f.ctx.adminAsA, id, NOW);
    const idB = await pausedCampaign(ended, "B");
    await expect(resumeCampaign(f.ctx.adminAsA, idB, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
    await expectRefused({ ...f.ctx.adminAsA, actingAsClientId: f.ids.B }, idB, NOW);
  });

  it("gérant : limité à ses restaurants (refus d'accès avant la date) ; dans ses restaurants, même règle", async () => {
    const { db } = f.handle;
    const [montmartre] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
    const [salle] = await db
      .insert(screens)
      .values({ clientId: f.ids.A, restaurantId: montmartre!.id, name: "Salle", xiboDisplayId: 77, xiboPlaylistId: 377, xiboDisplayGroupId: 277 })
      .returning();
    await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: salle!.id } });
    const [g] = await db
      .insert(users)
      .values({ email: "gerant@exemple.example.com", name: "Gérant", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
    const gerant: AccessContext = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };

    // Campagne qui passe aussi hors de ses restaurants : refus d'accès, même terminée.
    const mixed = await pausedCampaign(ended, "A", [f.ids.screenA, salle!.id]);
    const error = await resumeCampaign(gerant, mixed, { data: f.data, now: NOW }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccessDeniedError);
    expect((error as Error).message).toBe(CAMPAIGN_SHARED_DENIED);
    // Campagne d'un autre restaurant seulement : introuvable.
    const other = await pausedCampaign(ended, "A", [salle!.id]);
    await expect(resumeCampaign(gerant, other, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
    // Campagne de ses restaurants : même règle que tout le monde.
    await expectRefused(gerant, await pausedCampaign(ended), NOW);
    await expectResumed(gerant, await pausedCampaign({ ...ended, endDate: "2037-01-01" }), NOW);
    for (const c of [mixed, other]) {
      expect(await status(c)).toBe("paused");
      expect(await syncJobs(c)).toHaveLength(0);
    }
  });
});
