// T108a : un écran peut quitter son client quand seules des campagnes
// terminées (règle de T28, heure de Paris) ou en cours de suppression (sans
// passage encore enregistré sur cet écran) le visent. Garde seule (base
// PGlite, sans Xibo). Horloge figée par chaque test (règle T38 : une seule
// horloge, la base suit `Date`).
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { translateAdmin } from "@/i18n/admin";
import {
  auditLog,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  expressBroadcastScreens,
  expressBroadcasts,
  screens,
} from "@/server/db/schema";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { AccessDeniedError, ScreenInCampaignsError, ValidationError, type AccessContext } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

type CampaignInsert = typeof campaigns.$inferInsert;

/** 24 décembre 2026, 15:00 à Paris (hiver, UTC+1). */
const NOW = new Date("2026-12-24T14:00:00.000Z");
/** T197 : refus qui nomme les campagnes d'un autre client (nom du client entre parenthèses). */
const otherClients = (others: string) => adminFr["admin.error.screenInOtherClientCampaigns"].replace("{others}", others);
const blockedBy = (names: string) => adminFr["admin.error.screenInCampaigns"].replace("{names}", names);

let f: Fixture;
let eventIds = 9_000;
/** Second écran de A (« Salle »), qui reste au client. */
let screenA2 = "";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  // Fixture : l'écran « Vitrine » (A, groupe 201) est dans une campagne et une diffusion de A.
  await db.delete(expressBroadcasts);
  await db.delete(campaignScreens);
  await db.delete(auditLog);
  const [salle] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId: f.ids.restaurantA, name: "Salle", xiboDisplayId: 811, xiboDisplayGroupId: 911 })
    .returning();
  screenA2 = salle!.id;
}, 30_000);
afterEach(async () => {
  vi.useRealTimers();
  await f?.handle.close();
});

const at = (instant: Date | string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(instant) });

async function campaign(
  values: Partial<CampaignInsert> & { name: string },
  options: { screens?: string[]; events?: number[] } = {},
): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, frequency: "once", allDay: true, startDate: "2026-12-24", mode: "replace", ...values })
    .returning();
  const screenIds = options.screens ?? [f.ids.screenA];
  if (screenIds.length > 0) await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: row!.id, screenId })));
  for (const displayGroupId of options.events ?? []) {
    await db.insert(campaignXiboEvents).values({ campaignId: row!.id, xiboEventId: ++eventIds, displayGroupId });
  }
  return row!.id;
}

const release = (ctx: AccessContext = f.ctx.admin) => assignScreenWithoutXiboJob(f.handle.db, ctx, f.ids.screenA, null);
const giveToB = (ctx: AccessContext = f.ctx.admin) => assignScreenWithoutXiboJob(f.handle.db, ctx, f.ids.screenA, f.ids.B);
const owner = async () => (await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId;
const linksOf = async (campaignId: string) =>
  (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();
const eventsOf = async (campaignId: string) =>
  (await f.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId))).length;
const unassignAudit = async () =>
  (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen.unassign"))).map((a) => a.details);

/** Tout ce qu'un refus ne doit pas toucher. */
async function snapshot() {
  const { db } = f.handle;
  return {
    owner: await owner(),
    links: (await db.select().from(campaignScreens)).map((l) => `${l.campaignId}/${l.screenId}`).sort(),
    campaigns: (await db.select().from(campaigns)).map((c) => `${c.id}/${c.status}/${c.deletingAt?.getTime() ?? "-"}`).sort(),
    events: (await db.select().from(campaignXiboEvents)).length,
    audit: (await db.select().from(auditLog)).length,
  };
}

async function refused(run: () => Promise<unknown>, message: string): Promise<unknown> {
  const before = await snapshot();
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toBe(message);
  expect(await snapshot()).toEqual(before);
  return error;
}

describe("campagne terminée ou supprimée : l'écran peut partir", () => {
  const free: [string, () => Partial<CampaignInsert>][] = [
    ["terminée hier (journée entière)", () => ({ startDate: "2026-12-23" })],
    ["terminée plus tôt aujourd'hui", () => ({ allDay: false, startTime: "09:00", endTime: "12:00" })],
    ["répétée, dernier jour passé", () => ({ frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-23" })],
    ["en pause et terminée", () => ({ status: "paused", startDate: "2026-12-20" })],
    ["en cours de suppression, aucun passage enregistré", () => ({ frequency: "daily", startDate: "2026-12-01", deletingAt: new Date(NOW.getTime() - 60_000) })],
  ];

  it.each(free)("%s : retrait du client, lien retiré dans la même transaction, journal", async (_name, values) => {
    at(NOW);
    const id = await campaign({ name: "Soldes", ...values() }, { screens: [f.ids.screenA, screenA2] });
    await release();
    expect(await owner()).toBeNull();
    // Les autres écrans de la campagne gardent leur lien.
    expect(await linksOf(id)).toEqual([screenA2]);
    expect(await unassignAudit()).toEqual([expect.objectContaining({ name: "Vitrine", removedCampaigns: 1 })]);
  });

  it("changement de client (A → B) avec une campagne terminée : écran chez B, lien retiré", async () => {
    at(NOW);
    const id = await campaign({ name: "Soldes", startDate: "2026-12-23" });
    await giveToB();
    expect(await owner()).toBe(f.ids.B);
    expect(await linksOf(id)).toEqual([]);
  });

  it("campagne terminée avec des passages enregistrés : ils restent connus (finis, sans effet), seul le lien part", async () => {
    at(NOW);
    const id = await campaign({ name: "Soldes", startDate: "2026-12-23" }, { events: [201] });
    await release();
    expect(await linksOf(id)).toEqual([]);
    expect(await eventsOf(id)).toBe(1);
  });

  it("en cours de suppression, passage enregistré sur un AUTRE écran seulement : ne bloque pas", async () => {
    at(NOW);
    const id = await campaign(
      { name: "Soldes", frequency: "daily", startDate: "2026-12-01", deletingAt: NOW },
      { screens: [f.ids.screenA, screenA2], events: [999] },
    );
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(id)).toEqual([screenA2]);
    // La tâche de suppression retirera toujours ce passage.
    expect(await eventsOf(id)).toBe(1);
  });

  it("pas de ligne « removedCampaigns » au journal quand aucun lien n'est retiré", async () => {
    at(NOW);
    await release();
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1 }]);
  });
});

describe("campagne encore utile : refus qui la nomme, rien ne change", () => {
  const blocking: [string, () => Partial<CampaignInsert>][] = [
    ["se termine plus tard aujourd'hui", () => ({ allDay: false, startTime: "09:00", endTime: "18:00" })],
    ["à venir", () => ({ startDate: "2027-01-10" })],
    ["en pause, pas terminée", () => ({ status: "paused", frequency: "daily", startDate: "2026-12-01", endDate: "2027-01-31" })],
    ["en pause, à venir", () => ({ status: "paused", startDate: "2027-02-01" })],
    ["sans date de fin", () => ({ frequency: "daily", startDate: "2026-11-01" })],
  ];

  it.each(blocking)("%s", async (_name, values) => {
    at(NOW);
    await campaign({ name: "Soldes", ...values() });
    await refused(() => release(), blockedBy("Soldes"));
    await refused(() => giveToB(), blockedBy("Soldes"));
  });

  it("en cours de suppression avec un passage encore enregistré sur cet écran : bloque et la nomme", async () => {
    at(NOW);
    const id = await campaign({ name: "Noël", startDate: "2026-12-23", deletingAt: NOW }, { events: [201] });
    const error = await refused(() => release(), blockedBy("Noël"));
    expect((error as ScreenInCampaignsError).campaigns).toEqual([{ id, name: "Noël", clientId: f.ids.A }]);
  });

  it("deux campagnes, une seule bloque : seule celle-là est nommée, l'autre garde son lien après le refus", async () => {
    at(NOW);
    const ended = await campaign({ name: "Black Friday", startDate: "2026-11-27" });
    const live = await campaign({ name: "Galette", startDate: "2027-01-06" });
    const error = await refused(() => release(), blockedBy("Galette"));
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect((error as ScreenInCampaignsError).campaigns.map((c) => c.id)).toEqual([live]);
    expect((error as Error).message).not.toContain("Black Friday");
    expect(await linksOf(ended)).toEqual([f.ids.screenA]);
  });

  it("plusieurs campagnes qui bloquent : toutes nommées, par ordre alphabétique", async () => {
    at(NOW);
    await campaign({ name: "Galette", startDate: "2027-01-06" });
    await campaign({ name: "Apéro", frequency: "daily", startDate: "2026-11-01" });
    await refused(() => release(), blockedBy("Apéro, Galette"));
  });

  it("campagne terminée + diffusion express en cours : refus express de T53, lien de la campagne gardé", async () => {
    at(NOW);
    const id = await campaign({ name: "Soldes", startDate: "2026-12-23" });
    const [b] = await f.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: f.ids.mediaA,
        status: "active",
        startsAt: new Date(NOW.getTime() - 3_600_000),
        endsAt: new Date(NOW.getTime() + 3_600_000),
      })
      .returning();
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: f.ids.screenA });
    await refused(() => release(), adminFr["admin.error.screenInExpress"]);
    expect(await linksOf(id)).toEqual([f.ids.screenA]);
  });
});

describe("isolation des clients", () => {
  // T150 (règle changée) : un lien vers une campagne d'un autre client est sans
  // effet (jamais rendu par la garde, jamais visé par le worker) ; il ne bloque
  // plus l'écran, son lien est retiré et compté au journal, sans la nommer.
  it("campagne d'un autre client liée à l'écran, rien d'enregistré sur son groupe : lien retiré, jamais nommée (T150)", async () => {
    at(NOW);
    // Même à venir, une campagne de B liée par erreur à l'écran de A ne bloque pas.
    const foreign = await campaign({ clientId: f.ids.B, name: "Secret de B", startDate: "2027-01-06" });
    const own = await campaign({ name: "Soldes", startDate: "2026-12-23" });
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(foreign)).toEqual([]);
    expect(await linksOf(own)).toEqual([]);
    expect(await unassignAudit()).toEqual([{ name: "Vitrine", removedItems: 1, removedCampaigns: 1, removedForeignCampaigns: 1 }]);
    const journal = JSON.stringify(await f.handle.db.select().from(auditLog));
    expect(journal).not.toContain("Secret de B");
    expect(journal).not.toContain(foreign);
    // La campagne de B elle-même n'est pas modifiée.
    expect((await f.handle.db.select().from(campaigns).where(eq(campaigns.id, foreign)))[0]).toMatchObject({ name: "Secret de B", deletingAt: null });
  });

  // T197 (règle changée) : ce refus, montré seulement à l'équipe Tevee, nomme la campagne et son client.
  it("campagne d'un autre client encore enregistrée sur le groupe de l'écran : refus qui la nomme avec son client, jamais modifiée", async () => {
    at(NOW);
    // Même terminée : un passage enregistré sur le groupe 201 (écran « Vitrine ») existe peut-être dans Xibo.
    const foreign = await campaign({ clientId: f.ids.B, name: "Secret de B", startDate: "2026-12-01" }, { events: [201] });
    const own = await campaign({ name: "Soldes", startDate: "2026-12-23" });
    const error = await refused(() => release(), otherClients("Secret de B (Boulangerie Martin)"));
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect((error as ScreenInCampaignsError).campaigns).toEqual([]);
    expect((error as ScreenInCampaignsError).otherClientCampaigns).toEqual([
      { id: foreign, name: "Secret de B", clientId: f.ids.B, clientName: "Boulangerie Martin" },
    ]);
    expect(await linksOf(foreign)).toEqual([f.ids.screenA]);
    expect(await linksOf(own)).toEqual([f.ids.screenA]);
  });

  it("un compte client (A ou B) ne peut ni retirer l'écran ni lire le nom des campagnes", async () => {
    at(NOW);
    await campaign({ name: "Galette", startDate: "2027-01-06" });
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      const error = await release(ctx).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(AccessDeniedError);
      expect((error as Error).message).not.toContain("Galette");
    }
    expect(await owner()).toBe(f.ids.A);
  });

  it("retirer l'écran de A ne touche jamais les campagnes de B (liens, passages, suppression)", async () => {
    at(NOW);
    await campaign({ name: "Soldes", startDate: "2026-12-23" });
    const ofB = await campaign(
      { clientId: f.ids.B, name: "Pains", startDate: "2026-12-23", deletingAt: NOW },
      { screens: [f.ids.screenB], events: [202] },
    );
    await release();
    expect(await linksOf(ofB)).toEqual([f.ids.screenB]);
    expect(await eventsOf(ofB)).toBe(1);
    const [row] = await f.handle.db.select().from(campaigns).where(and(eq(campaigns.id, ofB), eq(campaigns.clientId, f.ids.B)));
    expect(row?.deletingAt?.getTime()).toBe(NOW.getTime());
  });
});

describe("changement d'heure (heure de Paris)", () => {
  it("fin le dimanche 25 octobre 2026 (journée de 25 h) : bloque jusqu'à minuit à Paris, puis plus", async () => {
    // Minuit à Paris le 26 octobre = 23:00 UTC le 25 (heure d'hiver revenue).
    at("2026-10-25T22:59:59.999Z");
    const id = await campaign({ name: "Halloween", startDate: "2026-10-25" });
    await refused(() => release(), blockedBy("Halloween"));
    at("2026-10-25T23:00:00.000Z");
    await release();
    expect(await linksOf(id)).toEqual([]);
  });

  it("fin à 02:30 le 25 octobre 2026 (heure répétée) : terminée dès le premier 02:30 (heure d'été, 00:30 UTC)", async () => {
    at("2026-10-25T00:29:59.999Z");
    const id = await campaign({ name: "Nuit", startDate: "2026-10-24", endDate: "2026-10-25", allDay: false, startTime: "22:00", endTime: "02:30" });
    await refused(() => release(), blockedBy("Nuit"));
    at("2026-10-25T00:30:00.000Z");
    await release();
    expect(await linksOf(id)).toEqual([]);
  });

  it("fin le dimanche 28 mars 2027 (journée de 23 h) : bloque jusqu'à minuit à Paris, puis plus", async () => {
    // Minuit à Paris le 29 mars = 22:00 UTC le 28 (heure d'été).
    at("2027-03-28T21:59:59.999Z");
    const id = await campaign({ name: "Printemps", startDate: "2027-03-28" });
    await refused(() => release(), blockedBy("Printemps"));
    at("2027-03-28T22:00:00.000Z");
    await release();
    expect(await linksOf(id)).toEqual([]);
  });
});

describe("textes", () => {
  it("français et anglais, sans jargon, espace insécable avant « : » en français", () => {
    const fr = translateAdmin("fr", "admin.error.screenInCampaigns", { names: "Soldes" });
    const en = translateAdmin("en", "admin.error.screenInCampaigns", { names: "Soldes" });
    expect(fr).toContain("\u00a0: Soldes.");
    expect(en).toContain(": Soldes.");
    expect(en).not.toContain("\u00a0");
    for (const text of [fr, en, adminFr["admin.error.screenInCampaigns.link"], adminEn["admin.error.screenInCampaigns.link"]]) {
      expect(text).not.toMatch(/xibo|event|événement|layout|playlist|job|tâche|http|\b[45]\d\d\b/i);
    }
    expect(translateAdmin("fr", "admin.error.screenInCampaigns.link", { name: "Soldes" })).toBe(
      "Fiche du client de la campagne «\u00a0Soldes\u00a0»",
    );
    expect(translateAdmin("en", "admin.error.screenInCampaigns.link", { name: "Soldes" })).toBe(
      "Client page for the campaign “Soldes”",
    );
    // T197 : l'ancien refus général (campagne d'un autre client, sans la nommer) n'existe plus.
    expect(Object.hasOwn(adminFr, "admin.error.screenInUse")).toBe(false);
    expect(Object.hasOwn(adminEn, "admin.error.screenInUse")).toBe(false);
  });
});
