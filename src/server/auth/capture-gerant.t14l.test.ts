// T14l (reprise T14k) : `jobs.abandonStaleScreenshot` avec un compte gérant
// (limité à ses restaurants, T15c1). Client A à deux restaurants : Bastille
// (écran « Vitrine ») et Montmartre (écran « Salle ») ; le gérant ne gère que
// Bastille. La vieille demande de capture d'un écran de Montmartre est
// « introuvable » pour lui et rien n'est modifié ; celle de Bastille est
// abandonnée comme pour le franchisé.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { CAPTURE_TOO_OLD_REPLACED } from "@/server/screens/capture-errors";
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
    .values({ email: "bastille@comptoir.example.com", name: "Gérant Bastille", role: "client", clientId: A, limitedToRestaurants: true })
    .returning();
  gerantId = user!.id;
  await db.insert(userRestaurants).values({ userId: gerantId, restaurantId: f.ids.restaurantA, clientId: A });
  gerant = { userId: gerantId, role: "client", clientId: A, restaurantIds: [f.ids.restaurantA] };
});
afterEach(async () => {
  await f.handle.close();
});

const staleCapture = (screenId: string) =>
  f.handle.db
    .insert(jobs)
    .values({
      type: "screenshot",
      clientId: f.ids.A,
      createdByRole: "client",
      status: "pending",
      payload: { screenId },
      createdAt: new Date(now.getTime() - 8 * DAY),
    })
    .returning()
    .then((r) => r[0]!);
const jobById = async (id: string) => (await f.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const auditRows = () => f.handle.db.select().from(auditLog);

describe("jobs.abandonStaleScreenshot — compte gérant (T14l)", () => {
  it("écran d'un autre restaurant du même client : introuvable, ni la tâche ni l'audit ne changent", async () => {
    const stale = await staleCapture(salle);
    const before = await jobById(stale.id);
    const auditBefore = await auditRows();

    await expect(f.data.jobs.abandonStaleScreenshot(gerant, salle, now)).rejects.toBeInstanceOf(NotFoundError);
    // Même refus par le bouton « Rafraîchir la capture ».
    await expect(requestScreenshotOnce(gerant, salle, f.data, now)).rejects.toBeInstanceOf(NotFoundError);

    expect(await jobById(stale.id)).toEqual(before);
    expect(await auditRows()).toEqual(auditBefore);
    expect((await f.handle.db.select().from(jobs).where(eq(jobs.type, "screenshot"))).map((j) => j.id)).toEqual([stale.id]);
  });

  it("écran de son propre restaurant : la vieille demande est abandonnée (audit au nom du gérant)", async () => {
    const stale = await staleCapture(f.ids.screenA);
    expect(await f.data.jobs.abandonStaleScreenshot(gerant, f.ids.screenA, now)).toBe(1);
    expect(await jobById(stale.id)).toMatchObject({ status: "failed", error: CAPTURE_TOO_OLD_REPLACED, finishedAt: now });
    const audit = (await auditRows()).filter((r) => r.action === "job.update" && r.targetId === stale.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: gerantId, clientId: f.ids.A });
  });

  it("par le bouton : vieille demande de son restaurant remplacée ; celle de l'autre restaurant intacte", async () => {
    const mine = await staleCapture(f.ids.screenA);
    const other = await staleCapture(salle);
    const result = await requestScreenshotOnce(gerant, f.ids.screenA, f.data, now);
    expect(result.created).toBe(true);
    expect(result.job.id).not.toBe(mine.id);
    expect((await jobById(mine.id)).status).toBe("failed");
    expect((await jobById(other.id)).status).toBe("pending");
  });
});
