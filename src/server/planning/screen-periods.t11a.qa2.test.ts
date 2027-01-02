// T11a QA tour 2 : lecture gardée `expressBroadcasts.screenPeriods` côté
// gérant et admin, cas limites (gérant sans restaurant, gérant à deux
// restaurants, restaurant forgé d'un autre client, troisième restaurant,
// diffusion reprise partout, admin dans l'espace, identifiants en double ou
// inexistants), et effet sur le planning de la semaine.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext } from "@/server/auth";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { expressBroadcastScreens, expressBroadcasts, restaurants, screens } from "@/server/db/schema";
import { loadPlanningWeek } from "./load";

let f: Fixture;
let bastille: string;
let montmartre: string;
let vitrine: string;
let salle: string;
let opera: string;
beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  bastille = f.ids.restaurantA;
  const [m] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  montmartre = m!.id;
  vitrine = f.ids.screenA;
  await db.update(screens).set({ restaurantId: bastille }).where(eq(screens.id, vitrine));
  salle = await addScreen("Salle Montmartre", montmartre, 2);
  const [o] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Opéra" }).returning();
  opera = await addScreen("Écran Opéra", o!.id, 3);
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const now = new Date("2026-11-26T09:30:00Z");

async function addScreen(name: string, restaurantId: string, n: number) {
  const [s] = await f.handle.db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId, name, xiboDisplayId: 800 + n, xiboDisplayGroupId: 900 + n })
    .returning();
  return s!.id;
}

/** Diffusion active du client A, mercredi 25 novembre 15:00–17:00 à Paris. */
async function broadcast(links: { screenId: string; releasedAt?: Date | null }[]) {
  const { db } = f.handle;
  const [e] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.A,
      mediaId: f.ids.mediaA,
      status: "active",
      startsAt: new Date("2026-11-25T14:00:00Z"),
      endsAt: new Date("2026-11-25T16:00:00Z"),
    })
    .returning();
  await db
    .insert(expressBroadcastScreens)
    .values(links.map((l) => ({ broadcastId: e!.id, screenId: l.screenId, releasedAt: l.releasedAt ?? null })));
  return e!.id;
}

const gerant = (restaurantIds: string[]): AccessContext => ({
  userId: f.ids.userA,
  role: "client",
  clientId: f.ids.A,
  restaurantIds,
});

const screenIdsOf = (m: Map<string, { screenId: string }[]>, id: string) => (m.get(id) ?? []).map((p) => p.screenId).sort();

describe("screenPeriods : gérant", () => {
  it("gérant limité à aucun restaurant : rien, même pour une diffusion sur un seul écran", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }, { screenId: opera }]);
    const libre = await broadcast([{ screenId: opera }]);
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([]), [tous, libre, f.ids.expressA, f.ids.expressB]);
    expect(periods.size).toBe(0);
  });

  it("gérant à deux restaurants : écrans des deux, jamais l'écran d'un troisième restaurant ni ceux de B", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }, { screenId: opera }]);
    const libre = await broadcast([{ screenId: opera }]);
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([bastille, montmartre]), [tous, libre, f.ids.expressB]);
    expect([...periods.keys()]).toEqual([tous]);
    expect(screenIdsOf(periods, tous)).toEqual([vitrine, salle].sort());
    expect(JSON.stringify([...periods])).not.toContain(opera);
    expect(JSON.stringify([...periods])).not.toContain(f.ids.screenB);
  });

  it("gérant qui se dit d'un restaurant de B (contexte forgé) : rien de A ni de B", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }]);
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([f.ids.restaurantB]), [tous, f.ids.expressA, f.ids.expressB]);
    expect(periods.size).toBe(0);
  });

  it("gérant de B avec un restaurant de A (contexte forgé) : rien de A", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }]);
    const forged: AccessContext = { userId: f.ids.userB, role: "client", clientId: f.ids.B, restaurantIds: [bastille, montmartre] };
    const periods = await f.data.expressBroadcasts.screenPeriods(forged, [tous, f.ids.expressA, f.ids.expressB]);
    expect(periods.has(tous)).toBe(false);
    expect(periods.has(f.ids.expressA)).toBe(false);
  });

  it("diffusion reprise partout : le gérant la voit encore, avec les heures de reprise de ses seuls écrans", async () => {
    const t1 = new Date("2026-11-25T14:30:00Z");
    const t2 = new Date("2026-11-25T15:00:00Z");
    const reprise = await broadcast([
      { screenId: vitrine, releasedAt: t1 },
      { screenId: salle, releasedAt: t2 },
    ]);
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([bastille]), [reprise]);
    expect(periods.get(reprise)).toEqual([{ screenId: vitrine, releasedAt: t1 }]);
  });

  it("reprise partielle chez un gérant à deux restaurants : écran repris avec son heure, l'autre encore visé", async () => {
    const t1 = new Date("2026-11-25T14:30:00Z");
    const partielle = await broadcast([{ screenId: vitrine, releasedAt: t1 }, { screenId: salle }]);
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([bastille, montmartre]), [partielle]);
    const sorted = [...(periods.get(partielle) ?? [])].sort((a, b) => a.screenId.localeCompare(b.screenId));
    const expected = [
      { screenId: vitrine, releasedAt: t1 },
      { screenId: salle, releasedAt: null },
    ].sort((a, b) => a.screenId.localeCompare(b.screenId));
    expect(sorted).toEqual(expected);
  });

  it("identifiants en double ou inexistants : une seule entrée par écran, inconnus ignorés", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }]);
    const inconnu = "00000000-0000-4000-8000-000000000000";
    const periods = await f.data.expressBroadcasts.screenPeriods(gerant([bastille]), [tous, tous, inconnu, tous]);
    expect([...periods.keys()]).toEqual([tous]);
    expect(periods.get(tous)).toEqual([{ screenId: vitrine, releasedAt: null }]);
  });

  it("restaurantIds invalide (contexte forgé) : refus, jamais tout le client", async () => {
    const tous = await broadcast([{ screenId: vitrine }]);
    const forged = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: "tous" } as unknown as AccessContext;
    await expect(f.data.expressBroadcasts.screenPeriods(forged, [tous])).rejects.toThrow();
  });
});

describe("screenPeriods : admin", () => {
  it("admin dans l'espace de A : tous les écrans de A (trois restaurants), jamais B", async () => {
    const tous = await broadcast([{ screenId: vitrine }, { screenId: salle }, { screenId: opera }]);
    const periods = await f.data.expressBroadcasts.screenPeriods(f.ctx.adminAsA, [tous, f.ids.expressA, f.ids.expressB]);
    expect([...periods.keys()].sort()).toEqual([tous, f.ids.expressA].sort());
    expect(screenIdsOf(periods, tous)).toEqual([vitrine, salle, opera].sort());
  });

  it("admin dans l'espace avec restaurantIds (contexte forgé) : refus", async () => {
    const tous = await broadcast([{ screenId: vitrine }]);
    const forged: AccessContext = { ...f.ctx.adminAsA, restaurantIds: [bastille] };
    await expect(f.data.expressBroadcasts.screenPeriods(forged, [tous])).rejects.toThrow();
  });

  it("admin global : les deux clients", async () => {
    const periods = await f.data.expressBroadcasts.screenPeriods(f.ctx.admin, [f.ids.expressA, f.ids.expressB]);
    expect([...periods.keys()].sort()).toEqual([f.ids.expressA, f.ids.expressB].sort());
  });

  it("liste vide : carte vide sans requête, mais contexte non connecté toujours refusé", async () => {
    expect((await f.data.expressBroadcasts.screenPeriods(f.ctx.adminAsA, [])).size).toBe(0);
    const anonymous = { userId: "", role: "client", clientId: f.ids.A } as AccessContext;
    await expect(f.data.expressBroadcasts.screenPeriods(anonymous, [])).rejects.toThrow();
  });
});

describe("planning : gérant à deux restaurants et gérant sans restaurant", () => {
  it("la diffusion partagée apparaît pour le gérant des deux restaurants, pas pour le gérant sans restaurant", async () => {
    await broadcast([{ screenId: vitrine }, { screenId: salle }]);
    const both = await loadPlanningWeek(gerant([bastille, montmartre]), {}, now, f.data);
    const wednesday = both.days.find((d) => d.day === "2026-11-25");
    expect(wednesday?.blocks.some((b) => b.kind === "express")).toBe(true);
    const none = await loadPlanningWeek(gerant([]), {}, now, f.data);
    expect(none.days.flatMap((d) => d.blocks)).toEqual([]);
    expect(none.screens).toEqual([]);
  });
});
