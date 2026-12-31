// T196 (3) — diffusion express de A reprise partout (son écran repris par une
// diffusion plus récente), avec un lien posé par erreur vers l'écran de B, jamais
// repris. Avant T196, ce lien comptait comme « encore visé » pour un gérant : la
// diffusion lui était cachée alors que les autres comptes de A la voyaient.
// Données cohérentes (écran d'un autre restaurant de A encore visé) : inchangé.
// Aucune date fixe (règle T38) : tout est relatif à `Date.now()`.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expressBroadcastScreens, expressBroadcasts, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import type { AccessContext } from "../context";
import { createFixture, type Fixture } from "../test-fixtures";

let f: Fixture;
let gerant: AccessContext;
let gerantB: AccessContext;
const B_NAME = "Comptoir pains";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  const [g] = await db
    .insert(users)
    .values({ email: "gerant196@comptoir.example.com", name: "Gérant 196", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  const [gb] = await db
    .insert(users)
    .values({ email: "gerant196@martin.example.com", name: "Gérant B 196", role: "client", clientId: f.ids.B, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: gb!.id, restaurantId: f.ids.restaurantB, clientId: f.ids.B });
  gerantB = { userId: gb!.id, role: "client", clientId: f.ids.B, restaurantIds: [f.ids.restaurantB] };
  const now = Date.now();
  // Diffusion de A remplacée partout : l'écran de A repris, la diffusion annulée « remplacée ».
  await db
    .update(expressBroadcasts)
    .set({ status: "cancelled", cancelReason: "replaced", startsAt: new Date(now - 600_000), endsAt: new Date(now + 3_600_000) })
    .where(eq(expressBroadcasts.id, f.ids.expressA));
  await db
    .update(expressBroadcastScreens)
    .set({ releasedAt: new Date(now - 60_000) })
    .where(and(eq(expressBroadcastScreens.broadcastId, f.ids.expressA), eq(expressBroadcastScreens.screenId, f.ids.screenA)));
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

const textOf = (value: unknown) =>
  JSON.stringify(value, (_k, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v instanceof Set ? [...v] : v));

describe("T196 — lien vers l'écran de B, jamais repris, sur une diffusion de A reprise partout", () => {
  beforeEach(async () => {
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
  });

  it("gérant de A : la diffusion lui est visible avec son seul écran, modifiable, aucun écran d'ailleurs", async () => {
    expect((await f.data.expressBroadcasts.list(gerant)).map((b) => b.id)).toContain(f.ids.expressA);
    // Plus dans la carte « reprise » (diffusions qui ne visent plus ses écrans) : elle est dans la liste normale.
    expect((await f.data.expressBroadcasts.takenBackNow(gerant, new Date())).map((b) => b.id)).not.toContain(f.ids.expressA);
    const byBroadcast = await f.data.expressBroadcasts.screensByBroadcast(gerant, [f.ids.expressA]);
    expect(byBroadcast.get(f.ids.expressA)).toEqual([f.ids.screenA]);
    const access = await f.data.expressBroadcasts.accessInfo(gerant, [f.ids.expressA]);
    expect(access.get(f.ids.expressA)).toEqual({ editable: true, otherScreenCount: 0 });
    const text = textOf([byBroadcast, access]);
    expect(text).not.toContain(f.ids.screenB);
    expect(text).not.toContain(B_NAME);
  });

  it("compte sans limite et admin global : même résultat (rien ne change pour eux)", async () => {
    for (const ctx of [f.ctx.a, f.ctx.admin]) {
      expect((await f.data.expressBroadcasts.screensByBroadcast(ctx, [f.ids.expressA])).get(f.ids.expressA)).toEqual([f.ids.screenA]);
    }
  });

  it("isolation : ni B ni son gérant ne voient la diffusion de A, même liée à l'écran de B", async () => {
    for (const ctx of [f.ctx.b, gerantB]) {
      expect((await f.data.expressBroadcasts.list(ctx)).map((b) => b.id)).not.toContain(f.ids.expressA);
      expect((await f.data.expressBroadcasts.screensByBroadcast(ctx, [f.ids.expressA])).size).toBe(0);
      expect((await f.data.expressBroadcasts.accessInfo(ctx, [f.ids.expressA])).size).toBe(0);
    }
  });
});

describe("T196 — données cohérentes : inchangé", () => {
  let elsewhere = "";
  beforeEach(async () => {
    const { db } = f.handle;
    const [r2] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Nation" }).returning();
    elsewhere = (
      await db.insert(screens).values({ clientId: f.ids.A, restaurantId: r2!.id, name: "Terrasse", xiboDisplayId: 196, xiboDisplayGroupId: 296 }).returning()
    )[0]!.id;
  });

  it("écran d'un autre restaurant de A encore visé : la diffusion reste cachée au gérant (elle n'est pas reprise partout)", async () => {
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: elsewhere });
    expect((await f.data.expressBroadcasts.list(gerant)).map((b) => b.id)).not.toContain(f.ids.expressA);
    expect((await f.data.expressBroadcasts.screensByBroadcast(f.ctx.a, [f.ids.expressA])).get(f.ids.expressA)).toEqual([elsewhere]);
    // Toujours montrée au gérant comme « reprise » depuis son écran (T77b), inchangé.
    expect((await f.data.expressBroadcasts.takenBackNow(gerant, new Date())).map((b) => b.id)).toContain(f.ids.expressA);
  });

  it("écran d'un autre restaurant de A repris lui aussi : reprise partout, visible par le gérant mais pas modifiable (1 écran d'ailleurs)", async () => {
    await f.handle.db
      .insert(expressBroadcastScreens)
      .values({ broadcastId: f.ids.expressA, screenId: elsewhere, releasedAt: new Date(Date.now() - 60_000) });
    expect((await f.data.expressBroadcasts.list(gerant)).map((b) => b.id)).toContain(f.ids.expressA);
    expect((await f.data.expressBroadcasts.accessInfo(gerant, [f.ids.expressA])).get(f.ids.expressA)).toEqual({
      editable: false,
      otherScreenCount: 1,
    });
  });
});
