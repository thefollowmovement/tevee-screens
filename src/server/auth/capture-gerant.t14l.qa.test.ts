// QA T14l — `jobs.abandonStaleScreenshot` (vieille demande de capture) :
// isolation entre clients et comptes gérants, cas limites non couverts par le
// développeur. Client A à deux restaurants (Bastille, Montmartre) ; le gérant
// ne gère que Bastille. Client B a son propre écran « Comptoir pains ».
// - gérant sans aucun restaurant ; gérant dont le contexte cite un restaurant
//   du client B ; franchisé et admin « dans l'espace de A » sur l'écran de B ;
// - écran réattribué de B à A : la vieille demande restée au nom de B n'est
//   pas touchée par A ;
// - tâche en cours dont le bail court encore / demande récente : pas touchées ;
// - identifiants d'écran invalides : « introuvable », rien modifié.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import type { AccessContext } from "./context";
import { NotFoundError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

const DAY = 24 * 3_600_000;

let f: Fixture;
let salle: string;
let gerant: AccessContext;
let gerantId: string;
let now: Date;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  now = new Date();
  await db.update(restaurants).set({ name: "Bastille" }).where(eq(restaurants.id, f.ids.restaurantA));
  const [montmartre] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre" }).returning();
  const [screen] = await db
    .insert(screens)
    .values({ clientId: A, restaurantId: montmartre!.id, name: "Salle Montmartre", xiboDisplayId: 104 })
    .returning();
  salle = screen!.id;
  const [user] = await db
    .insert(users)
    .values({ email: "bastille-qa@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  gerantId = user!.id;
  await db.insert(userRestaurants).values({ userId: gerantId, restaurantId: f.ids.restaurantA, clientId: A });
  gerant = { userId: gerantId, role: "client", clientId: A, restaurantIds: [f.ids.restaurantA] };
});
afterEach(async () => {
  await f.handle.close();
});

async function staleCapture(screenId: string, clientId: string, extra: Partial<typeof jobs.$inferInsert> = {}) {
  const [job] = await f.handle.db
    .insert(jobs)
    .values({
      type: "screenshot",
      clientId,
      createdByRole: "client",
      status: "pending",
      payload: { screenId },
      createdAt: new Date(now.getTime() - 8 * DAY),
      ...extra,
    })
    .returning();
  return job!;
}
const jobById = async (id: string) => (await f.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const snapshot = async () => ({
  jobs: await f.handle.db.select().from(jobs),
  audit: await f.handle.db.select().from(auditLog),
});

describe("QA T14l — abandonStaleScreenshot, isolation", () => {
  it("gérant sans aucun restaurant : même son ancien écran est introuvable, rien modifié", async () => {
    await staleCapture(f.ids.screenA, f.ids.A);
    const before = await snapshot();
    const noRestaurant: AccessContext = { ...gerant, restaurantIds: [] };
    await expect(f.data.jobs.abandonStaleScreenshot(noRestaurant, f.ids.screenA, now)).rejects.toBeInstanceOf(NotFoundError);
    await expect(requestScreenshotOnce(noRestaurant, f.ids.screenA, f.data, now)).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshot()).toEqual(before);
  });

  it("écran du client B : introuvable pour le gérant de A, le franchisé A et l'admin dans l'espace de A ; la demande de B reste active", async () => {
    const ofB = await staleCapture(f.ids.screenB, f.ids.B);
    const before = await snapshot();
    // Contexte du gérant qui citerait (par erreur) le restaurant de B.
    const forged: AccessContext = { ...gerant, restaurantIds: [f.ids.restaurantA, f.ids.restaurantB] };
    for (const ctx of [gerant, forged, f.ctx.a, f.ctx.adminAsA]) {
      await expect(f.data.jobs.abandonStaleScreenshot(ctx, f.ids.screenB, now)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await snapshot()).toEqual(before);
    expect((await jobById(ofB.id)).status).toBe("pending");
    // B, lui, peut la remplacer.
    expect(await f.data.jobs.abandonStaleScreenshot(f.ctx.b, f.ids.screenB, now)).toBe(1);
  });

  it("écran libre (sans client) : introuvable pour le gérant", async () => {
    await staleCapture(f.ids.screenFree, f.ids.A);
    const before = await snapshot();
    await expect(f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenFree, now)).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshot()).toEqual(before);
  });

  it("écran réattribué de B à A (Bastille) : la vieille demande restée au nom de B n'est pas touchée, celle de A l'est", async () => {
    await f.handle.db
      .update(screens)
      .set({ clientId: f.ids.A, restaurantId: f.ids.restaurantA })
      .where(eq(screens.id, f.ids.screenB));
    const leftByB = await staleCapture(f.ids.screenB, f.ids.B);
    const ofA = await staleCapture(f.ids.screenB, f.ids.A, { status: "waiting" });

    expect(await f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenB, now)).toBe(1);
    expect((await jobById(leftByB.id)).status).toBe("pending");
    expect((await jobById(ofA.id)).status).toBe("failed");
    const audit = (await f.handle.db.select().from(auditLog)).filter((r) => r.action === "job.update");
    expect(audit.map((r) => r.targetId)).toEqual([ofA.id]);
    expect(audit[0]).toMatchObject({ clientId: f.ids.A, actorUserId: gerantId });
  });

  it.each([
    ["vide", ""],
    ["trop long", "x".repeat(500)],
    ["avec caractère de contrôle", "ecran\u0000"],
    ["inconnu", "00000000-0000-0000-0000-000000000000"],
  ])("identifiant d'écran %s : introuvable, rien modifié", async (_label, id) => {
    await staleCapture(f.ids.screenA, f.ids.A);
    const before = await snapshot();
    await expect(f.data.jobs.abandonStaleScreenshot(gerant, id, now)).rejects.toBeInstanceOf(NotFoundError);
    expect(await snapshot()).toEqual(before);
  });
});

describe("QA T14l — abandonStaleScreenshot par un gérant, demandes qui ne doivent pas bouger", () => {
  it("tâche en cours dont le bail court encore : pas touchée ; bail expiré : abandonnée", async () => {
    const leased = await staleCapture(f.ids.screenA, f.ids.A, {
      status: "running",
      runAfter: new Date(now.getTime() + 60_000),
    });
    expect(await f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenA, now)).toBe(0);
    expect((await jobById(leased.id)).status).toBe("running");
    // Le bouton répond « déjà demandée » sans créer de doublon.
    const answer = await requestScreenshotOnce(gerant, f.ids.screenA, f.data, now);
    expect(answer).toMatchObject({ created: false });
    expect(answer.job.id).toBe(leased.id);

    await f.handle.db.update(jobs).set({ runAfter: new Date(now.getTime() - 1) }).where(eq(jobs.id, leased.id));
    expect(await f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenA, now)).toBe(1);
    expect((await jobById(leased.id)).status).toBe("failed");
  });

  it("demande de 6 jours 23 h : pas touchée ; le bouton répond « déjà demandée »", async () => {
    const recent = await staleCapture(f.ids.screenA, f.ids.A, { createdAt: new Date(now.getTime() - 7 * DAY + 3_600_000) });
    expect(await f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenA, now)).toBe(0);
    const answer = await requestScreenshotOnce(gerant, f.ids.screenA, f.data, now);
    expect(answer).toMatchObject({ created: false });
    expect(answer.job.id).toBe(recent.id);
  });

  it("vieille demande de l'écran de Montmartre et de Bastille : le gérant ne remplace que celle de Bastille, puis le franchisé celle de Montmartre", async () => {
    const bastille = await staleCapture(f.ids.screenA, f.ids.A);
    const montmartre = await staleCapture(salle, f.ids.A);
    await requestScreenshotOnce(gerant, f.ids.screenA, f.data, now);
    expect((await jobById(bastille.id)).status).toBe("failed");
    expect((await jobById(montmartre.id)).status).toBe("pending");
    const answer = await requestScreenshotOnce(f.ctx.a, salle, f.data, now);
    expect(answer.created).toBe(true);
    expect((await jobById(montmartre.id)).status).toBe("failed");
  });
});
