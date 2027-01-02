// T28 — QA : cas limites de « Reprendre une campagne en pause terminée ».
// Bornes à la milliseconde, créneau qui passe minuit le dernier jour, fin à
// « 24:00 », « certains jours » dont le dernier jour coché tombe avant la date
// de fin, fin le jour d'un changement d'heure, double clic, reprise et
// modification concurrentes (contrôle sous verrou), campagne supprimée ou en
// cours de suppression, identifiants truqués, admin global, copie d'une
// campagne terminée, pause d'une campagne active terminée.
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
  screens,
} from "@/server/db/schema";
import {
  duplicateCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "./service";

const ENDED_FR = "Cette campagne est terminée\u00a0: changez ses dates pour la diffuser à nouveau.";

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

async function pausedCampaign(rule: Rule, owner: "A" | "B" = "A", status: "paused" | "active" = "paused"): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({
      clientId: owner === "A" ? f.ids.A : f.ids.B,
      name: "Soldes d'hiver",
      mode: "replace",
      status,
      weekdays: [],
      allDay: false,
      startTime: null,
      endTime: null,
      ...rule,
    })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId: owner === "A" ? f.ids.mediaA : f.ids.mediaB, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: row!.id, screenId: owner === "A" ? f.ids.screenA : f.ids.screenB });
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

const attempt = (ctx: AccessContext, id: string, now?: Date) =>
  resumeCampaign(ctx, id, { data: f.data, ...(now ? { now } : {}) }).then(
    (r) => ({ ok: true as const, r }),
    (e: unknown) => ({ ok: false as const, e }),
  );

async function expectRefused(id: string, now: Date, ctx: AccessContext = f.ctx.a) {
  const res = await attempt(ctx, id, now);
  expect(res.ok, `reprise refusée attendue à ${now.toISOString()}`).toBe(false);
  if (res.ok) return;
  expect(res.e).toBeInstanceOf(ValidationError);
  expect((res.e as Error).message).toBe(ENDED_FR);
  expect(await status(id)).toBe("paused");
  expect(await syncJobs(id)).toHaveLength(0);
  expect(await resumeAudits(id)).toHaveLength(0);
}

async function expectResumed(id: string, now: Date, ctx: AccessContext = f.ctx.a) {
  const res = await attempt(ctx, id, now);
  if (!res.ok) throw new Error(`reprise attendue à ${now.toISOString()}, obtenu : ${(res.e as Error).message}`);
  expect(await status(id)).toBe("active");
  expect(await syncJobs(id)).toHaveLength(1);
}

const ms = (iso: string, delta = 0) => new Date(new Date(iso).getTime() + delta);

describe("T28 QA — bornes à la milliseconde", () => {
  it("créneau unique qui passe minuit le dernier jour (24/11 22:00 → 25/11 02:00) : 01:59:59.999 → reprise ; 02:00:00.000 → refus", async () => {
    const rule: Rule = { frequency: "once", startDate: "2026-11-24", endDate: "2026-11-25", startTime: "22:00", endTime: "02:00" };
    // 25/11 02:00 Paris (UTC+1) = 01:00 UTC.
    await expectResumed(await pausedCampaign(rule), ms("2026-11-25T01:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-11-25T01:00:00Z"));
    // En plein milieu de la nuit (après minuit, avant 02:00) : encore diffusable.
    await expectResumed(await pausedCampaign(rule), ms("2026-11-24T23:30:00Z"));
  });

  it("fin à minuit : « 24:00 » le 25/11 et « 00:00 » le 26/11 désignent le même instant (23:00 UTC)", async () => {
    const r24: Rule = { frequency: "once", startDate: "2026-11-25", endDate: "2026-11-25", startTime: "20:00", endTime: "24:00" };
    const r00: Rule = { frequency: "once", startDate: "2026-11-25", endDate: "2026-11-26", startTime: "20:00", endTime: "00:00" };
    for (const rule of [r24, r00]) {
      await expectResumed(await pausedCampaign(rule), ms("2026-11-25T23:00:00Z", -1));
      await expectRefused(await pausedCampaign(rule), ms("2026-11-25T23:00:00Z"));
    }
  });

  it("toute la journée, une seule fois, sans date de fin en base (fin = jour de début) : terminée à minuit", async () => {
    const rule: Rule = { frequency: "once", allDay: true, startDate: "2026-11-25", endDate: null };
    await expectResumed(await pausedCampaign(rule), ms("2026-11-25T23:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-11-25T23:00:00Z"));
  });

  it("horloge figée à la milliseconde, sans `now` : la date est lue au moment du contrôle", async () => {
    const rule: Rule = { frequency: "daily", allDay: false, startTime: "09:00", endTime: "12:00", startDate: "2026-11-01", endDate: "2026-11-30" };
    const a = await pausedCampaign(rule);
    const b = await pausedCampaign(rule);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ms("2026-11-30T11:00:00Z", -1)); // 30/11 11:59:59.999 Paris
    const ok = await attempt(f.ctx.a, a);
    expect(ok.ok).toBe(true);
    vi.setSystemTime(ms("2026-11-30T11:00:00Z")); // 30/11 12:00:00.000 Paris
    const ko = await attempt(f.ctx.a, b);
    vi.useRealTimers();
    expect(ko.ok).toBe(false);
    expect(await status(b)).toBe("paused");
  });
});

describe("T28 QA — « certains jours » et changements d'heure", () => {
  it("vendredis seulement jusqu'au dimanche 29/11 : terminée dès le vendredi 27/11 à la fin du créneau", async () => {
    const rule: Rule = { frequency: "weekdays", weekdays: [5], startTime: "18:00", endTime: "20:00", startDate: "2026-11-01", endDate: "2026-11-29" };
    // Vendredi 27/11 20:00 Paris = 19:00 UTC.
    await expectResumed(await pausedCampaign(rule), ms("2026-11-27T19:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-11-27T19:00:00Z"));
    // Samedi 28/11, date de fin encore à venir : refus quand même.
    await expectRefused(await pausedCampaign(rule), ms("2026-11-28T10:00:00Z"));
  });

  it("dimanches seulement, fin le dimanche 29/03/2026 (passage à l'heure d'été), créneau 08:00–10:00 : fin = 08:00 UTC", async () => {
    const rule: Rule = { frequency: "weekdays", weekdays: [7], startTime: "08:00", endTime: "10:00", startDate: "2026-03-01", endDate: "2026-03-29" };
    await expectResumed(await pausedCampaign(rule), ms("2026-03-29T08:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-03-29T08:00:00Z"));
  });

  it("fin le dimanche 29/03/2026, créneau 01:00–04:00 (heure 02:00–03:00 inexistante) : fin = 02:00 UTC", async () => {
    const rule: Rule = { frequency: "daily", startTime: "01:00", endTime: "04:00", startDate: "2026-03-20", endDate: "2026-03-29" };
    await expectResumed(await pausedCampaign(rule), ms("2026-03-29T02:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-03-29T02:00:00Z"));
  });

  it("une seule fois, fin le 29/03/2026 à 03:30 (juste après le saut) : fin = 01:30 UTC", async () => {
    const rule: Rule = { frequency: "once", startDate: "2026-03-28", endDate: "2026-03-29", startTime: "20:00", endTime: "03:30" };
    await expectResumed(await pausedCampaign(rule), ms("2026-03-29T01:30:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-03-29T01:30:00Z"));
  });

  it("samedis et dimanches, fin le dimanche 25/10/2026 (retour à l'heure d'hiver), créneau 08:00–10:00 : fin = 09:00 UTC", async () => {
    const rule: Rule = { frequency: "weekdays", weekdays: [6, 7], startTime: "08:00", endTime: "10:00", startDate: "2026-10-01", endDate: "2026-10-25" };
    await expectResumed(await pausedCampaign(rule), ms("2026-10-25T09:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-10-25T09:00:00Z"));
  });

  it("lundis seulement, fin le dimanche 25/10/2026 : terminée dès le lundi 19/10 à minuit (pas le 25)", async () => {
    const rule: Rule = { frequency: "weekdays", weekdays: [1], allDay: true, startDate: "2026-10-01", endDate: "2026-10-25" };
    // Lundi 19/10 24:00 Paris (heure d'été, UTC+2) = 19/10 22:00 UTC.
    await expectResumed(await pausedCampaign(rule), ms("2026-10-19T22:00:00Z", -1));
    await expectRefused(await pausedCampaign(rule), ms("2026-10-19T22:00:00Z"));
  });
});

describe("T28 QA — double clic et requêtes concurrentes", () => {
  it("double clic sur « Reprendre » d'une campagne terminée : deux refus, aucune tâche, toujours en pause", async () => {
    const id = await pausedCampaign({ frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2026-11-20" });
    const now = new Date("2026-12-02T10:00:00Z");
    const results = await Promise.all([attempt(f.ctx.a, id, now), attempt(f.ctx.a, id, now)]);
    for (const r of results) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect((r.e as Error).message).toBe(ENDED_FR);
    }
    expect(await status(id)).toBe("paused");
    expect(await syncJobs(id)).toHaveLength(0);
    expect(await resumeAudits(id)).toHaveLength(0);
  });

  it("double clic sur une campagne encore valable : diffusée, une seule tâche de mise à jour", async () => {
    const id = await pausedCampaign({ frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2037-01-01" });
    const now = new Date("2026-12-02T10:00:00Z");
    const results = await Promise.all([attempt(f.ctx.a, id, now), attempt(f.ctx.a, id, now)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await status(id)).toBe("active");
    expect(await syncJobs(id)).toHaveLength(1);
  });

  it("dates passées enregistrées pendant que « Reprendre » attend le verrou : la reprise lit les nouvelles dates et refuse", async () => {
    const id = await pausedCampaign({ frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2037-01-01" });
    const now = new Date("2026-12-02T10:00:00Z");
    let started!: () => void;
    const inTx = new Promise<void>((r) => (started = r));
    const blocker = f.handle.db.transaction(async (tx) => {
      await tx.execute(sql`select id from campaigns where id = ${id} for update`);
      started();
      await new Promise((r) => setTimeout(r, 50));
      await tx.update(campaigns).set({ endDate: "2026-11-20" }).where(eq(campaigns.id, id));
    });
    await inTx;
    const resume = attempt(f.ctx.a, id, now);
    await blocker;
    const res = await resume;
    expect(res.ok).toBe(false);
    if (!res.ok) expect((res.e as Error).message).toBe(ENDED_FR);
    expect(await status(id)).toBe("paused");
    expect(await syncJobs(id)).toHaveLength(0);
  });

  it("l'heure du contrôle est celle de l'obtention du verrou (horloge qui passe la fin pendant l'attente) → refus", async () => {
    const id = await pausedCampaign({ frequency: "once", startDate: "2026-11-25", endDate: "2026-11-25", startTime: "10:00", endTime: "18:00" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(ms("2026-11-25T17:00:00Z", -10));
    let started!: () => void;
    const inTx = new Promise<void>((r) => (started = r));
    const blocker = f.handle.db.transaction(async (tx) => {
      await tx.execute(sql`select id from campaigns where id = ${id} for update`);
      started();
      await new Promise((r) => setTimeout(r, 30));
      vi.setSystemTime(ms("2026-11-25T17:00:00Z"));
    });
    await inTx;
    const resume = attempt(f.ctx.a, id);
    await blocker;
    const res = await resume;
    vi.useRealTimers();
    expect(res.ok).toBe(false);
    expect(await status(id)).toBe("paused");
  });

  it("modification (dates passées) et reprise lancées ensemble : jamais une reprise acceptée sur des dates passées", async () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const input: CampaignFormInput = {
      name: "Soldes d'hiver",
      mediaIds: [f.ids.mediaA],
      screenIds: [f.ids.screenA],
      frequency: "daily",
      weekdays: [],
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: "2026-11-01",
      endDate: "2026-11-20",
      mode: "replace",
    } as unknown as CampaignFormInput;
    for (const order of ["update-first", "resume-first"] as const) {
      const id = await pausedCampaign({ frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2037-01-01" });
      const update = () => updateCampaign(f.ctx.a, id, input, { data: f.data, now });
      let u: unknown;
      let res: Awaited<ReturnType<typeof attempt>>;
      if (order === "update-first") {
        const pu = update();
        const pr = attempt(f.ctx.a, id, now);
        [u, res] = await Promise.all([pu, pr]);
      } else {
        const pr = attempt(f.ctx.a, id, now);
        const pu = update();
        [res, u] = await Promise.all([pr, pu]);
      }
      expect(u).toBeDefined();
      if (res.ok) {
        // Reprise acceptée : elle a vu (sous verrou) les dates encore à venir.
        expect(res.r.campaign.endDate).toBe("2037-01-01");
      } else {
        expect((res.e as Error).message).toBe(ENDED_FR);
        expect(await status(id)).toBe("paused");
      }
    }
  });
});

describe("T28 QA — campagne supprimée, identifiants truqués, rôles", () => {
  const ended: Rule = { frequency: "daily", allDay: true, startDate: "2026-11-01", endDate: "2026-11-20" };
  const NOW = new Date("2026-12-02T10:00:00Z");

  it("campagne terminée en cours de suppression : refus « en cours de suppression », pas « terminée »", async () => {
    const id = await pausedCampaign(ended);
    await f.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, id));
    const res = await attempt(f.ctx.a, id, NOW);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.e).toBeInstanceOf(ValidationError);
      expect((res.e as Error).message).not.toBe(ENDED_FR);
    }
    expect(await syncJobs(id)).toHaveLength(0);
  });

  it("campagne effacée : « introuvable »", async () => {
    const id = await pausedCampaign(ended);
    await f.handle.db.delete(campaigns).where(eq(campaigns.id, id));
    await expect(resumeCampaign(f.ctx.a, id, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([
    ["identifiant vide", ""],
    ["pas un uuid", "abc"],
    ["injection", "' OR 1=1 --"],
    ["uuid inconnu", "00000000-0000-4000-8000-000000000000"],
    ["très long", "a".repeat(10_000)],
  ])("identifiant truqué (%s) : « introuvable », jamais « terminée » ni erreur brute", async (_label, id) => {
    await pausedCampaign(ended);
    await expect(resumeCampaign(f.ctx.a, id, { data: f.data, now: NOW })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("le refus « introuvable » d'un autre client ne contient pas le mot « terminée »", async () => {
    const id = await pausedCampaign(ended, "B");
    const res = await attempt(f.ctx.a, id, NOW);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.e).toBeInstanceOf(NotFoundError);
      expect((res.e as Error).message).not.toMatch(/termin|finish|ended/i);
    }
  });

  it("client B sur sa propre campagne terminée : même refus (règle symétrique)", async () => {
    await expectRefused(await pausedCampaign(ended, "B"), NOW, f.ctx.b);
  });

  it("admin global (hors espace client) : même règle, refus « terminée »", async () => {
    const id = await pausedCampaign(ended, "B");
    const res = await attempt(f.ctx.admin, id, NOW);
    // L'admin voit tout : soit refus « terminée », soit refus d'accès, mais jamais une reprise.
    expect(res.ok).toBe(false);
    expect(await status(id)).toBe("paused");
    expect(await syncJobs(id)).toHaveLength(0);
  });

  it("une campagne active terminée peut toujours être mise en pause (retrait des écrans)", async () => {
    const id = await pausedCampaign(ended, "A", "active");
    const { campaign } = await pauseCampaign(f.ctx.a, id, { data: f.data, now: NOW });
    expect(campaign.status).toBe("paused");
    expect(await syncJobs(id)).toHaveLength(1);
  });

  it("copie d'une campagne terminée : créée en pause, sa reprise est refusée tant que les dates ne changent pas", async () => {
    const id = await pausedCampaign(ended);
    const copy = await duplicateCampaign(f.ctx.a, id, { data: f.data });
    expect(copy.status).toBe("paused");
    await expectRefused(copy.id, NOW);
  });

  it("campagne terminée sans design : refusée (pour l’une ou l’autre raison), rien n’est écrit", async () => {
    const id = await pausedCampaign(ended);
    await f.handle.db.delete(campaignMedia).where(eq(campaignMedia.campaignId, id));
    const res = await attempt(f.ctx.a, id, NOW);
    expect(res.ok).toBe(false);
    expect(await status(id)).toBe("paused");
    expect(await syncJobs(id)).toHaveLength(0);
  });
});
