// T85b : listes de la garde. À date (ou nom) égale, l'identifiant départage :
// l'ordre ne dépend plus de l'endroit où la base a rangé les lignes, et reste
// le même après une modification. Isolation des clients vérifiée au passage.
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  campaignScreens,
  campaigns,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  screens,
} from "@/server/db/schema";
import type { AccessContext } from "./context";
import { createFixture, type Fixture } from "./test-fixtures";

const N = 12;
/** Identifiants à égalité, dans l'ordre attendu, puis dans un ordre d'écriture mélangé. */
const ids = (client: string) => Array.from({ length: N }, (_, i) => `egal-${client}-${String(i).padStart(2, "0")}`);
const melange = (client: string) => ids(client).map((_, i) => ids(client)[(i * 5 + 3) % N]!);

let f: Fixture;
let gerant: AccessContext;
beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  gerant = { ...f.ctx.a, restaurantIds: [f.ids.restaurantA] };
  // Heure répétée d'octobre : une seule et même date pour les deux clients.
  const date = new Date("2026-10-25T01:00:00Z");
  const fin = new Date("2026-10-25T02:00:00Z");
  let ecran = 1000;
  for (let i = 0; i < N; i++) {
    for (const [c, clientId, screenId, mediaId] of [
      ["a", f.ids.A, f.ids.screenA, f.ids.mediaA],
      ["b", f.ids.B, f.ids.screenB, f.ids.mediaB],
    ] as const) {
      const id = melange(c)[i]!;
      await db.insert(campaigns).values({ id, clientId, name: id, frequency: "daily", allDay: true, startDate: "2026-11-01", mode: "replace", createdAt: date });
      await db.insert(campaignScreens).values({ campaignId: id, screenId });
      await db.insert(expressBroadcasts).values({ id, clientId, mediaId, startsAt: date, endsAt: fin });
      await db.insert(expressBroadcastScreens).values({ broadcastId: id, screenId });
      await db.insert(screens).values({
        id,
        clientId,
        restaurantId: c === "a" ? f.ids.restaurantA : f.ids.restaurantB,
        name: "Écran",
        xiboDisplayId: ecran++,
      });
    }
    await db.insert(clients).values({ id: melange("client")[i]!, name: "Même nom" });
  }
});
afterAll(() => f.handle.close());

const egales = (rows: readonly { id: string }[]) => rows.map((r) => r.id).filter((id) => id.startsWith("egal-"));

/** Chaque compte ne voit que ses lignes, dans l'ordre des identifiants. */
async function verifier(lire: (ctx: AccessContext) => Promise<readonly { id: string }[]>) {
  for (const ctx of [f.ctx.a, f.ctx.adminAsA, gerant]) expect(egales(await lire(ctx))).toEqual(ids("a"));
  expect(egales(await lire(f.ctx.b))).toEqual(ids("b"));
  expect(egales(await lire(f.ctx.admin))).toEqual([...ids("a"), ...ids("b")]);
}

describe("T85b : ordre stable à égalité, et par client", () => {
  it("campagnes de même date", async () => {
    await verifier((ctx) => f.data.campaigns.list(ctx));
    // Une ligne modifiée change de place dans la base, pas dans la liste.
    await f.handle.db.update(campaigns).set({ name: "Modifiée" }).where(inArray(campaigns.id, ["egal-a-00", "egal-b-04"]));
    await verifier((ctx) => f.data.campaigns.list(ctx));
  });

  it("diffusions express de même date", async () => {
    await verifier((ctx) => f.data.expressBroadcasts.list(ctx));
    await f.handle.db.update(expressBroadcasts).set({ status: "ended" }).where(inArray(expressBroadcasts.id, ["egal-a-00", "egal-b-04"]));
    await verifier((ctx) => f.data.expressBroadcasts.list(ctx));
  });

  it("la date passe avant l'identifiant : la plus récente reste en premier", async () => {
    const recente = new Date("2026-12-01T10:00:00Z");
    await f.handle.db.update(campaigns).set({ createdAt: recente }).where(eq(campaigns.id, "egal-a-07"));
    await f.handle.db.update(expressBroadcasts).set({ startsAt: recente, endsAt: new Date("2026-12-01T11:00:00Z") }).where(eq(expressBroadcasts.id, "egal-a-07"));
    try {
      const attendu = ["egal-a-07", ...ids("a").filter((id) => id !== "egal-a-07")];
      expect(egales(await f.data.campaigns.list(f.ctx.a))).toEqual(attendu);
      expect(egales(await f.data.expressBroadcasts.list(f.ctx.a))).toEqual(attendu);
    } finally {
      const date = new Date("2026-10-25T01:00:00Z");
      await f.handle.db.update(campaigns).set({ createdAt: date }).where(eq(campaigns.id, "egal-a-07"));
      await f.handle.db.update(expressBroadcasts).set({ startsAt: date, endsAt: new Date("2026-10-25T02:00:00Z") }).where(eq(expressBroadcasts.id, "egal-a-07"));
    }
  });

  it("écrans de même nom", async () => {
    await verifier((ctx) => f.data.screens.list(ctx));
  });

  it("clients de même nom (équipe Tevee) ; un client ne voit que le sien", async () => {
    expect(egales(await f.data.clients.list(f.ctx.admin))).toEqual(ids("client"));
    expect((await f.data.clients.list(f.ctx.a)).map((c) => c.id)).toEqual([f.ids.A]);
  });

  it("« où ce média est utilisé » : diffusions express de même date", async () => {
    const express = async (ctx: AccessContext, mediaId: string) =>
      egales((await f.data.media.usage(ctx, mediaId)).filter((u) => u.kind === "express"));
    // T112 : décision de Mehdi du 2026-12-25 — une diffusion terminée et retirée de Xibo n'est plus
    // listée (elle ne bloque plus). Les deux passées « terminées » plus haut gardent ici un
    // événement Xibo (pas encore retirées) : l'attente d'ordre est la même qu'avant.
    const ended = ["egal-a-00", "egal-b-04"];
    for (const [i, id] of ended.entries()) {
      await f.handle.db.update(expressBroadcasts).set({ xiboEventId: 870_000 + i }).where(eq(expressBroadcasts.id, id));
    }
    try {
      expect(await express(f.ctx.a, f.ids.mediaA)).toEqual(ids("a"));
      expect(await express(f.ctx.b, f.ids.mediaB)).toEqual(ids("b"));
      await expect(f.data.media.usage(f.ctx.b, f.ids.mediaA)).rejects.toThrow();
    } finally {
      await f.handle.db.update(expressBroadcasts).set({ xiboEventId: null }).where(inArray(expressBroadcasts.id, ended));
    }
  });

  it("« Revérifier » : entre deux tâches de même date, toujours la même est rendue", async () => {
    const createdAt = new Date("2026-10-25T01:00:00Z");
    await f.handle.db.insert(jobs).values(
      ["egal-2", "egal-3", "egal-1"].map((id) => ({ id, clientId: f.ids.A, type: "reconcile" as const, payload: { screenId: f.ids.screenA }, createdAt })),
    );
    expect(await f.data.jobs.requestReconcile(f.ctx.admin, f.ids.screenA)).toMatchObject({ created: false, job: { id: "egal-3" } });
  });
});
