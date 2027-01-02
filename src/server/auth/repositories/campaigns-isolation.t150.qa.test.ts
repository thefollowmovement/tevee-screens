// T150 (QA) — cas limites de « une campagne ne reste jamais liée à l'écran
// d'un autre client », par la garde seule (base PGlite, sans Xibo).
// Lien posé à la main : campagne « Petit-déj » de A → écran « Comptoir pains »
// de B. Dates fixes seulement là où elles sont passées en paramètre (`now`
// du planning, changements d'heure) : rien ne dépend de la vraie date (T38,
// `TEST_AVANCE_JOURS=366`).
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listCampaignRows, loadCampaignFormValues } from "@/server/campaigns/overview";
import { auditLog, campaignScreens, campaignXiboEvents, campaigns, expressBroadcastScreens, expressBroadcasts, screens, userRestaurants, users } from "@/server/db/schema";
import { expressReplacementPreview } from "@/server/express/overview";
import { listExpressBroadcasts } from "@/server/express/service";
import { loadPlanningWeek } from "@/server/planning/load";
import type { AccessContext } from "../context";
import { AccessDeniedError, NotFoundError, ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";

let f: Fixture;
let gerant: AccessContext;
let accountsOfA: [string, AccessContext][];
const B_NAME = "Comptoir pains";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  const [g] = await db
    .insert(users)
    .values({ email: "gerant150qa@comptoir.example.com", name: "Gérant QA", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  accountsOfA = [
    ["compte sans limite", f.ctx.a],
    ["admin dans l'espace de A", f.ctx.adminAsA],
    ["gérant limité", gerant],
  ];
  await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

function textOf(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v));
}
function expectNothingOfB(value: unknown, label: string) {
  const text = textOf(value);
  expect(text, label).not.toContain(f.ids.screenB);
  expect(text, label).not.toContain(B_NAME);
}
async function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}
const linksOf = async (campaignId: string) =>
  (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();
const save = (screenIds: string[]) => ({
  rule: {
    name: "Petit-déj",
    frequency: "daily" as const,
    allDay: false,
    startTime: "08:00",
    endTime: "11:00",
    startDate: "2026-11-23",
    endDate: null,
    weekdays: [],
    mode: "replace" as const,
  },
  mediaIds: [f.ids.mediaA],
  screenIds,
});

describe("T150 QA — un commerçant de B ne voit jamais la campagne de A", () => {
  it("liste, fiche, écrans, page Campagnes, planning : rien de la campagne de A pour B", async () => {
    const b = f.ctx.b;
    expect((await f.data.campaigns.list(b)).map((c) => c.id)).not.toContain(f.ids.campaignA);
    expect(await errorOf(f.data.campaigns.get(b, f.ids.campaignA))).toBeInstanceOf(NotFoundError);
    expect(await errorOf(f.data.campaigns.listScreens(b, f.ids.campaignA))).toBeInstanceOf(NotFoundError);
    expect((await f.data.campaigns.screensByCampaign(b, [f.ids.campaignA])).has(f.ids.campaignA)).toBe(false);
    expect((await f.data.campaigns.accessInfo(b, [f.ids.campaignA])).has(f.ids.campaignA)).toBe(false);
    const rows = await listCampaignRows(b, new Date(), { data: f.data, library: [] });
    expect(textOf(rows)).not.toContain("Petit-déj");
    expect(textOf(rows)).not.toContain(f.ids.campaignA);
    // L'écran de B n'est pas compté deux fois chez B, ni nommé dans une campagne de A.
    const row = rows.find((r) => r.id === f.ids.campaignB);
    expect(row?.screenNames).toEqual([B_NAME]);
    const week = await loadPlanningWeek(b, {}, new Date(), f.data);
    expect(textOf(week)).not.toContain("Petit-déj");
    expect(textOf(week)).not.toContain(f.ids.campaignA);
  });

  it("B ne peut ni modifier, ni copier, ni supprimer, ni mettre en pause la campagne de A", async () => {
    const b = f.ctx.b;
    for (const attempt of [
      f.data.campaigns.setScreens(b, f.ids.campaignA, [f.ids.screenB]),
      f.data.campaigns.updateWithSyncJob(b, f.ids.campaignA, save([f.ids.screenB])),
      f.data.campaigns.duplicate(b, f.ids.campaignA),
      f.data.campaigns.requestDeletion(b, f.ids.campaignA),
      f.data.campaigns.setStatusWithSyncJob(b, f.ids.campaignA, "paused"),
    ]) {
      expect(await errorOf(attempt)).toBeInstanceOf(NotFoundError);
    }
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA, f.ids.screenB].sort());
  });
});

describe("T150 QA — ajouter l'écran d'un autre client : « Écran introuvable. »", () => {
  it.each(["compte sans limite", "admin dans l'espace de A", "gérant limité"])("%s : création, modification, liste d'écrans", async (label) => {
    const ctx = accountsOfA.find(([l]) => l === label)![1];
    for (const foreign of [f.ids.screenB, f.ids.screenFree]) {
      for (const attempt of [
        f.data.campaigns.createWithSyncJob(ctx, save([f.ids.screenA, foreign])),
        f.data.campaigns.updateWithSyncJob(ctx, f.ids.campaignA, save([f.ids.screenA, foreign])),
        f.data.campaigns.setScreens(ctx, f.ids.campaignA, [f.ids.screenA, foreign]),
      ]) {
        const e = await errorOf(attempt);
        expect(e, label).toBeInstanceOf(NotFoundError);
        expect((e as Error).message, label).toBe("Écran introuvable.");
      }
    }
    // Rien n'a changé (lien posé à la main gardé, aucune campagne créée).
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA, f.ids.screenB].sort());
    expect((await f.handle.db.select().from(campaigns)).length).toBe(2);
  });

  // Admin global (équipe Tevee) : refus déjà existant « Cet écran appartient à un autre client » (pas un commerçant).
  it("admin global qui crée une campagne pour A avec l'écran de B : refusé, rien d'écrit", async () => {
    const e = await errorOf(f.data.campaigns.createWithSyncJob(f.ctx.admin, { ...save([f.ids.screenA, f.ids.screenB]), clientId: f.ids.A }));
    expect(e).toBeInstanceOf(AccessDeniedError);
    expect((await f.handle.db.select().from(campaigns)).length).toBe(2);
  });

  it("écriture brute d'une diffusion express (admin global) avec l'écran de B : refusée, rien d'écrit", async () => {
    const now = Date.now();
    const e = await errorOf(
      f.data.expressBroadcasts.create(f.ctx.admin, {
        clientId: f.ids.A,
        mediaId: f.ids.mediaA,
        startsAt: new Date(now),
        endsAt: new Date(now + 3_600_000),
        screenIds: [f.ids.screenA, f.ids.screenB],
      } as never),
    );
    expect(e).toBeInstanceOf(AccessDeniedError);
    expect((await f.handle.db.select().from(expressBroadcasts)).length).toBe(2);
  });
});

describe("T150 QA — campagne dont TOUS les écrans sont étrangers", () => {
  beforeEach(async () => {
    await f.handle.db.delete(campaignScreens).where(and(eq(campaignScreens.campaignId, f.ids.campaignA), eq(campaignScreens.screenId, f.ids.screenA)));
  });

  it("aucun écran rendu, pour tous les comptes (y compris l'admin global)", async () => {
    for (const [label, ctx] of [["compte sans limite", f.ctx.a], ["admin dans l'espace de A", f.ctx.adminAsA], ["admin global", f.ctx.admin]] as const) {
      expect(await f.data.campaigns.listScreens(ctx, f.ids.campaignA), label).toEqual([]);
      expect((await f.data.campaigns.screensByCampaign(ctx, [f.ids.campaignA])).get(f.ids.campaignA) ?? [], label).toEqual([]);
      const form = await loadCampaignFormValues(ctx, f.ids.campaignA, f.data);
      expect(form.values.screenIds, label).toEqual([]);
      expectNothingOfB(form, label);
    }
    const rows = await listCampaignRows(f.ctx.a, new Date(), { data: f.data, library: [] });
    expect(rows.find((r) => r.id === f.ids.campaignA)?.screenNames).toEqual([]);
    expectNothingOfB(rows, "liste");
  });

  it("le gérant limité ne voit pas la campagne (le lien étranger ne la rend pas visible)", async () => {
    expect(await errorOf(f.data.campaigns.get(gerant, f.ids.campaignA))).toBeInstanceOf(NotFoundError);
    expect((await f.data.campaigns.list(gerant)).map((c) => c.id)).not.toContain(f.ids.campaignA);
  });

  it("copie : créée sans écran pour un compte non limité, jamais avec l'écran de B", async () => {
    const copy = await f.data.campaigns.duplicate(f.ctx.a, f.ids.campaignA);
    expect(copy.clientId).toBe(f.ids.A);
    expect(await linksOf(copy.id)).toEqual([]);
  });
});

describe("T150 QA — copie d'une campagne qui contient un lien étranger", () => {
  it.each(["compte sans limite", "admin dans l'espace de A", "gérant limité"])("%s : la copie ne garde que l'écran de A", async (label) => {
    const ctx = accountsOfA.find(([l]) => l === label)![1];
    const copy = await f.data.campaigns.duplicate(ctx, f.ids.campaignA);
    expect(await linksOf(copy.id), label).toEqual([f.ids.screenA]);
    expect(copy.status).toBe("paused");
    // L'original garde son lien (jamais modifié par une copie).
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA, f.ids.screenB].sort());
  });

  it("admin global : la copie ne garde que l'écran de A", async () => {
    const copy = await f.data.campaigns.duplicate(f.ctx.admin, f.ids.campaignA);
    expect(copy.clientId).toBe(f.ids.A);
    expect(await linksOf(copy.id)).toEqual([f.ids.screenA]);
  });
});

describe("T150 QA — campagne en pause, terminée, en cours de suppression", () => {
  it.each([
    ["en pause", { status: "paused" as const }],
    ["terminée", { startDate: "2026-01-05", endDate: "2026-01-10" }],
    ["en cours de suppression", { deletingAt: new Date() }],
  ])("%s : seulement l'écran de A, rien de B, pour chaque compte de A", async (label, patch) => {
    await f.handle.db.update(campaigns).set(patch).where(eq(campaigns.id, f.ids.campaignA));
    for (const [who, ctx] of accountsOfA) {
      expect(await f.data.campaigns.listScreens(ctx, f.ids.campaignA), `${label} / ${who}`).toEqual([f.ids.screenA]);
      const rows = await listCampaignRows(ctx, new Date(), { data: f.data, library: [] });
      expectNothingOfB(rows, `${label} / ${who}`);
      expect(rows.find((r) => r.id === f.ids.campaignA)?.otherScreenCount ?? 0, `${label} / ${who}`).toBe(0);
    }
  });

  it("le gérant peut demander la suppression de la campagne malgré le lien étranger", async () => {
    const { campaign } = await f.data.campaigns.requestDeletion(gerant, f.ids.campaignA);
    expect(campaign.deletingAt).not.toBeNull();
  });

  it("le gérant peut mettre en pause la campagne malgré le lien étranger", async () => {
    const { campaign } = await f.data.campaigns.setStatusWithSyncJob(gerant, f.ids.campaignA, "paused");
    expect(campaign.status).toBe("paused");
  });
});

describe("T150 QA — planning de la semaine aux changements d'heure (Europe/Paris)", () => {
  // Campagne de A (jeu de données) : tous les jours 08:00-11:00 depuis le 23 novembre 2026, sans fin.
  it.each([
    ["passage à l'heure d'été (dimanche 28 mars 2027)", new Date("2027-03-26T10:00:00Z"), "2027-03-28"],
    ["passage à l'heure d'hiver (dimanche 31 octobre 2027)", new Date("2027-10-29T10:00:00Z"), "2027-10-31"],
  ])("%s : un seul écran (celui de A), 08:00-11:00 heure murale, rien de B", async (_label, now, sunday) => {
    for (const [who, ctx] of accountsOfA) {
      const week = await loadPlanningWeek(ctx, {}, now, f.data);
      expectNothingOfB(week, who);
      const day = week.days.find((d) => d.day === sunday);
      expect(day, who).toBeDefined();
      const block = day!.blocks.find((x) => x.sourceId === f.ids.campaignA);
      expect(block, who).toBeDefined();
      expect([block!.from, block!.to], who).toEqual([8 * 60, 11 * 60]);
      expect(block!.screenNames, who).toEqual(["Vitrine"]);
      expect(block!.screenCount, who).toBe(1);
      expect(block!.otherScreenCount, who).toBe(0);
    }
  });

  it("créneau de nuit 23:00-01:00 qui traverse le changement d'heure de mars : jamais l'écran de B", async () => {
    await f.handle.db.update(campaigns).set({ startTime: "23:00", endTime: "01:00" }).where(eq(campaigns.id, f.ids.campaignA));
    const week = await loadPlanningWeek(f.ctx.a, {}, new Date("2027-03-26T10:00:00Z"), f.data);
    expectNothingOfB(week, "nuit");
    const blocks = week.days.flatMap((d) => d.blocks.filter((x) => x.sourceId === f.ids.campaignA));
    expect(blocks.length).toBeGreaterThan(0);
    for (const x of blocks) expect(x.screenCount).toBe(1);
  });
});

describe("T150 QA — l'écran étranger revient chez A : le lien retiré ne ressuscite pas", () => {
  it("retrait de l'écran de B (lien retiré), puis attribution à A : la campagne de A ne le vise pas", async () => {
    const { db } = f.handle;
    await db.delete(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignB));
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.screenId, f.ids.screenB));
    await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, null);
    await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, f.ids.A, { name: "Retour" });
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA]);
    expect(await f.data.campaigns.listScreens(f.ctx.a, f.ids.campaignA)).toEqual([f.ids.screenA]);
  });

  it("déplacement direct de B à A (sans libération) : le lien étranger est retiré, la campagne ne vise pas l'écran", async () => {
    const { db } = f.handle;
    await db.delete(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignB));
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.screenId, f.ids.screenB));
    await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, f.ids.A, { name: "Retour" });
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA]);
    expect(await f.data.campaigns.listScreens(f.ctx.a, f.ids.campaignA)).toEqual([f.ids.screenA]);
  });
});

describe("T150 QA — retrait de l'écran de B quand la campagne de A y a un passage enregistré", () => {
  // T197 (règle changée) : le refus, montré seulement à l'équipe Tevee, nomme la campagne de A et son client.
  it("refus qui nomme la campagne de A avec son client, rien modifié", async () => {
    const { db } = f.handle;
    await db.delete(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignB));
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.screenId, f.ids.screenB));
    await db.insert(campaignXiboEvents).values({ campaignId: f.ids.campaignA, xiboEventId: 9_150, displayGroupId: 202 });
    const e = await errorOf(f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, null));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe(
      "Cet écran est encore lié à des campagnes d'un autre client que le sien (client entre parenthèses)\u00a0: Petit-déj (Le Comptoir). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
    );
    expect((await db.select().from(screens).where(eq(screens.id, f.ids.screenB)))[0]!.clientId).toBe(f.ids.B);
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA, f.ids.screenB].sort());
    expect((await db.select().from(auditLog).where(eq(auditLog.action, "screen.unassign"))).length).toBe(0);
  });

  it("deux campagnes de A liées par erreur, une seule avec un passage : refus, aucune des deux détachée", async () => {
    const { db } = f.handle;
    await db.delete(campaignScreens).where(eq(campaignScreens.campaignId, f.ids.campaignB));
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.screenId, f.ids.screenB));
    const [other] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Goûter", frequency: "daily", allDay: true, startDate: "2026-11-23", mode: "replace" })
      .returning();
    await db.insert(campaignScreens).values({ campaignId: other!.id, screenId: f.ids.screenB });
    await db.insert(campaignXiboEvents).values({ campaignId: f.ids.campaignA, xiboEventId: 9_151, displayGroupId: 202 });
    expect(await errorOf(f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenB, null))).toBeInstanceOf(ValidationError);
    expect(await linksOf(other!.id)).toEqual([f.ids.screenB]);
    expect(await linksOf(f.ids.campaignA)).toEqual([f.ids.screenA, f.ids.screenB].sort());
  });
});

describe("T150 QA — diffusion express de A liée par erreur à l'écran de B", () => {
  beforeEach(async () => {
    const now = Date.now();
    await f.handle.db
      .update(expressBroadcasts)
      .set({ status: "active", startsAt: new Date(now - 600_000), endsAt: new Date(now + 3_600_000) })
      .where(eq(expressBroadcasts.id, f.ids.expressA));
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
  });

  it("B ne voit jamais la diffusion de A", async () => {
    const list = await listExpressBroadcasts(f.ctx.b, { data: f.data });
    expect(textOf(list)).not.toContain(f.ids.expressA);
    expect(await errorOf(f.data.expressBroadcasts.listScreens(f.ctx.b, f.ids.expressA))).toBeInstanceOf(NotFoundError);
    expect((await f.data.expressBroadcasts.screensByBroadcast(f.ctx.b, [f.ids.expressA])).has(f.ids.expressA)).toBe(false);
  });

  // DÉFAUT QA T150 n° 2 (corrigé au tour 2 du développeur, remis en `it`) : `findReplacements` compte le lien vers l'écran de B dans
  // `remainingScreenIds` → « continue ailleurs » au lieu de « s'arrêterait ».
  it("[DÉFAUT QA T150 n° 2] aperçu « Remplacera la diffusion en cours » : rien de B, et la diffusion n'a plus d'écran de A (elle s'arrêterait)", async () => {
    for (const [who, ctx] of [["compte sans limite", f.ctx.a], ["gérant limité", gerant]] as const) {
      const preview = await expressReplacementPreview(ctx, [f.ids.screenA], { data: f.data });
      expectNothingOfB(preview, who);
      const item = preview.find((p) => p.id === f.ids.expressA);
      expect(item?.screenNames, who).toEqual(["Vitrine"]);
      // Le lien vers l'écran de B est ignoré partout ailleurs : il ne doit pas faire croire qu'elle continue.
      expect(item?.fullyReplaced, who).toBe(true);
    }
  });

  // DÉFAUT QA T150 n° 2 (corrigé au tour 2 du développeur, remis en `it`) : la garde rend l'identifiant de l'écran de B.
  it("[DÉFAUT QA T150 n° 2] replacementsFor (garde) : jamais l'identifiant de l'écran de B, même pour un compte non limité", async () => {
    const found = await f.data.expressBroadcasts.replacementsFor(f.ctx.a, [f.ids.screenA], new Date());
    expectNothingOfB(found, "replacementsFor");
  });
});

describe("T150 QA — « Utilisé par » d'un design (gérant) avec un lien étranger", () => {
  it("la campagne de A reste listée comme la sienne (le lien vers l'écran de B n'en fait pas une campagne « d'ailleurs »)", async () => {
    const usage = await f.data.media.usage(gerant, f.ids.mediaA);
    expect(usage.filter((u) => u.kind === "campaign").map((u) => u.id)).toEqual([f.ids.campaignA]);
    expectNothingOfB(usage, "usage");
  });
});
