// T108a QA : cas limites de la règle « seules les campagnes non terminées
// bloquent le retrait d'un écran ». Garde seule (base PGlite, sans Xibo).
// Dates fixes avec horloge figée (règle T38 : la base suit `Date`).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminFr } from "@/i18n/admin/fr";
import { auditLog, campaignScreens, campaignXiboEvents, campaigns, expressBroadcasts, screens } from "@/server/db/schema";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { ScreenInCampaignsError, ValidationError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

type CampaignInsert = typeof campaigns.$inferInsert;

/** Jeudi 24 décembre 2026, 15:00 à Paris (UTC+1). */
const NOW = new Date("2026-12-24T14:00:00.000Z");
const blockedBy = (names: string) => adminFr["admin.error.screenInCampaigns"].replace("{names}", names);

let f: Fixture;
let eventIds = 51_000;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.delete(expressBroadcasts);
  await db.delete(campaignScreens);
  await db.delete(auditLog);
}, 30_000);
afterEach(async () => {
  vi.useRealTimers();
  await f?.handle.close();
});

const at = (instant: Date | string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(instant) });

async function campaign(values: Partial<CampaignInsert> & { name: string }, events: number[] = []): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, frequency: "once", allDay: true, startDate: "2026-12-24", mode: "replace", ...values })
    .returning();
  await db.insert(campaignScreens).values({ campaignId: row!.id, screenId: f.ids.screenA });
  for (const displayGroupId of events) {
    await db.insert(campaignXiboEvents).values({ campaignId: row!.id, xiboEventId: ++eventIds, displayGroupId });
  }
  return row!.id;
}

const release = () => assignScreenWithoutXiboJob(f.handle.db, f.ctx.admin, f.ids.screenA, null);
const giveToB = () => assignScreenWithoutXiboJob(f.handle.db, f.ctx.admin, f.ids.screenA, f.ids.B);
const owner = async () => (await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId;
const linkCount = async () => (await f.handle.db.select().from(campaignScreens)).length;
const failureOf = (run: () => Promise<unknown>) =>
  run().then(
    () => null,
    (e: unknown) => e,
  );

describe("T108a QA : campagne récurrente dont le dernier jour est aujourd'hui", () => {
  it("tous les jours, plage 18:00-20:00 aujourd'hui (à venir) : bloque", async () => {
    at(NOW);
    await campaign({ name: "Apéro", frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-24", allDay: false, startTime: "18:00", endTime: "20:00" });
    const error = await failureOf(release);
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect((error as Error).message).toBe(blockedBy("Apéro"));
    expect(await owner()).toBe(f.ids.A);
  });

  it("tous les jours, plage 08:00-11:00 aujourd'hui (passée) : ne bloque plus", async () => {
    at(NOW);
    await campaign({ name: "Matin", frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-24", allDay: false, startTime: "08:00", endTime: "11:00" });
    await release();
    expect(await owner()).toBeNull();
    expect(await linkCount()).toBe(0);
  });

  it("tous les jours, plage en cours (14:00-16:00) le dernier jour : bloque", async () => {
    at(NOW);
    await campaign({ name: "Goûter", frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-24", allDay: false, startTime: "14:00", endTime: "16:00" });
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
  });

  it("certains jours (lundi seulement), fin aujourd'hui jeudi : dernier lundi passé, ne bloque plus", async () => {
    at(NOW);
    await campaign({ name: "Lundis", frequency: "weekdays", weekdays: [1], startDate: "2026-12-01", endDate: "2026-12-24" });
    await release();
    expect(await owner()).toBeNull();
  });

  it("certains jours (jeudi), fin aujourd'hui jeudi, plage du soir à venir : bloque", async () => {
    at(NOW);
    await campaign({ name: "Jeudis", frequency: "weekdays", weekdays: [4], startDate: "2026-12-01", endDate: "2026-12-24", allDay: false, startTime: "19:00", endTime: "21:00" });
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
  });
});

describe("T108a QA : minuit exact et statuts", () => {
  it("journée entière finie hier : bloque à 23:59:59.999, libre à 00:00:00.000 (Paris)", async () => {
    at("2026-12-23T22:59:59.999Z");
    await campaign({ name: "Veille", startDate: "2026-12-23" });
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
    at("2026-12-23T23:00:00.000Z");
    await release();
    expect(await owner()).toBeNull();
  });

  it("en pause et à venir : bloque (la pause ne libère pas l'écran)", async () => {
    at(NOW);
    await campaign({ name: "Plus tard", status: "paused", startDate: "2027-01-10" });
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
  });

  it("sans date de fin, commencée il y a longtemps : bloque", async () => {
    at(NOW);
    await campaign({ name: "Pour toujours", frequency: "daily", startDate: "2025-01-01", endDate: null });
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
  });

  it("terminée ET en cours de suppression avec un passage encore sur le groupe de l'écran : bloque (règle 3)", async () => {
    at(NOW);
    await campaign({ name: "Ancienne", startDate: "2026-11-01", deletingAt: NOW }, [201]);
    const error = await failureOf(release);
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect(await linkCount()).toBe(1);
  });

  it("écran sans groupe d'écrans : une campagne en suppression avec un passage sur n'importe quel groupe bloque", async () => {
    at(NOW);
    await f.handle.db.update(screens).set({ xiboDisplayGroupId: null }).where(eq(screens.id, f.ids.screenA));
    await campaign({ name: "Sans groupe", startDate: "2026-11-01", deletingAt: NOW }, [987_654]);
    expect(await failureOf(release)).toBeInstanceOf(ScreenInCampaignsError);
  });
});

describe("T108a QA : noms dangereux et caractères spéciaux", () => {
  it("nom avec <script>, guillemets et & : nommé tel quel (texte brut, jamais du HTML), lien vers la fiche du client", async () => {
    at(NOW);
    const name = `<script>alert("x")</script> & "Soldes" l'été`;
    await campaign({ name, startDate: "2027-01-10" });
    const error = (await failureOf(release)) as ScreenInCampaignsError;
    expect(error).toBeInstanceOf(ScreenInCampaignsError);
    expect(error.message).toBe(blockedBy(name));
    expect(error.campaigns.map((c) => c.clientId)).toEqual([f.ids.A]);
    // Non énumérable : la liste ne fuit pas dans une sérialisation générique de l'erreur.
    expect(Object.keys(error)).not.toContain("campaigns");
    expect(JSON.stringify(error)).not.toContain("script");
  });
});

describe("T108a QA : retrait puis réattribution, concurrence", () => {
  it("retrait (campagne terminée) puis attribution à B : B ne voit jamais la campagne de A ni son nom", async () => {
    at(NOW);
    const id = await campaign({ name: "Secret de A", startDate: "2026-12-20" }, [201]);
    await release();
    await assignScreenWithoutXiboJob(f.handle.db, f.ctx.admin, f.ids.screenA, f.ids.B);
    expect(await owner()).toBe(f.ids.B);
    const listB = await f.data.campaigns.list(f.ctx.b);
    expect(listB.map((c) => c.id)).not.toContain(id);
    expect(JSON.stringify(listB)).not.toContain("Secret de A");
    const screenOfB = await f.data.screens.get(f.ctx.b, f.ids.screenA);
    expect(JSON.stringify(screenOfB)).not.toContain("Secret de A");
    // Le retour chez A (nouvelle attribution) ne recrée aucun lien.
    expect(await linkCount()).toBe(0);
  });

  it("deux retraits simultanés : un seul passe, une seule ligne de journal, aucun lien restant", async () => {
    at(NOW);
    await campaign({ name: "Finie", startDate: "2026-12-20" });
    const results = await Promise.allSettled([release(), release()]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
    expect(await owner()).toBeNull();
    expect(await linkCount()).toBe(0);
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "screen.unassign"));
    expect(audits).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ValidationError);
  });

  it("retrait et attribution à B simultanés avec une campagne terminée : état final cohérent, jamais de lien restant", async () => {
    at(NOW);
    await campaign({ name: "Finie", startDate: "2026-12-20" });
    await Promise.allSettled([release(), giveToB()]);
    expect([null, f.ids.B]).toContain(await owner());
    expect(await linkCount()).toBe(0);
  });
});
