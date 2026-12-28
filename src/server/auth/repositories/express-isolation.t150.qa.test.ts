// T150 (QA, tour 2) — essais de casse des corrections du tour 2 : reprise d'une
// campagne en pause, remplacement d'une diffusion express, arrêt, liste des
// écrans d'une diffusion remplacée partout. Lien posé à la main : campagne
// « Petit-déj » et diffusion express de A → écran « Comptoir pains » de B.
// Comptes : sans limite, admin dans l'espace de A, gérant limité, admin global.
// Aucune date fixe (règle T38) : tout est relatif à `Date.now()`.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { campaigns, campaignScreens, expressBroadcastScreens, expressBroadcasts, jobs, screens, userRestaurants, users } from "@/server/db/schema";
import { expressReplacementPreview } from "@/server/express/overview";
import { listExpressBroadcasts } from "@/server/express/service";
import { makeExpressReady } from "@/test-utils/express-ready";
import type { AccessContext } from "../context";
import { ValidationError } from "../errors";
import { createFixture, type Fixture } from "../test-fixtures";

let f: Fixture;
let gerant: AccessContext;
const B_NAME = "Comptoir pains";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ restaurantId: f.ids.restaurantB }).where(eq(screens.id, f.ids.screenB));
  const [g] = await db
    .insert(users)
    .values({ email: "gerant150qa2@comptoir.example.com", name: "Gérant QA 2", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  await db.insert(userRestaurants).values({ userId: g!.id, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  gerant = { userId: g!.id, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  const now = Date.now();
  await db
    .update(expressBroadcasts)
    .set({ status: "active", startsAt: new Date(now - 600_000), endsAt: new Date(now + 3_600_000) })
    .where(eq(expressBroadcasts.id, f.ids.expressA));
  await db.insert(campaignScreens).values({ campaignId: f.ids.campaignA, screenId: f.ids.screenB });
  await db.insert(expressBroadcastScreens).values({ broadcastId: f.ids.expressA, screenId: f.ids.screenB });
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
function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => null,
    (e: unknown) => e,
  );
}
const accounts = (): [string, AccessContext][] => [
  ["compte sans limite", f.ctx.a],
  ["admin dans l'espace de A", f.ctx.adminAsA],
  ["gérant limité", gerant],
  ["admin global", f.ctx.admin],
];

describe("T150 QA tour 2 — « Remplacera la diffusion en cours » quand l'identifiant de l'écran de B est demandé", () => {
  // Défense en profondeur de la garde : même si un appel lui passe l'identifiant
  // de l'écran de B (la page ne le fait pas aujourd'hui), elle ne le rend jamais.
  it("compte sans limite, admin dans l'espace de A, admin global : rien de B, seul l'écran de A est repris", async () => {
    for (const [label, ctx, clientId] of [
      ["compte sans limite", f.ctx.a, undefined],
      ["admin dans l'espace de A", f.ctx.adminAsA, undefined],
      ["admin global (client A)", f.ctx.admin, f.ids.A],
    ] as [string, AccessContext, string | undefined][]) {
      const found = await f.data.expressBroadcasts.replacementsFor(ctx, [f.ids.screenA, f.ids.screenB], new Date(), clientId);
      expectNothingOfB(found, label);
      const mine = found.find((r) => r.broadcastId === f.ids.expressA);
      expect(mine, label).toMatchObject({ screenIds: [f.ids.screenA], remainingScreenIds: [] });
    }
  });

  it("aperçu de la page, écran de B demandé : ni son nom ni son identifiant, « remplacée partout »", async () => {
    for (const [label, ctx] of [
      ["compte sans limite", f.ctx.a],
      ["admin dans l'espace de A", f.ctx.adminAsA],
      ["gérant limité", gerant],
    ] as [string, AccessContext][]) {
      const preview = await expressReplacementPreview(ctx, [f.ids.screenA, f.ids.screenB], { data: f.data });
      expectNothingOfB(preview, label);
      expect(preview.find((p) => p.id === f.ids.expressA), label).toMatchObject({ screenNames: ["Vitrine"], fullyReplaced: true });
    }
  });

  it("la diffusion de A n'est trouvée par aucun compte de A si seul l'écran de B est demandé", async () => {
    for (const [label, ctx, clientId] of [
      ["compte sans limite", f.ctx.a, undefined],
      ["admin global (client A)", f.ctx.admin, f.ids.A],
    ] as [string, AccessContext, string | undefined][]) {
      expect(await f.data.expressBroadcasts.replacementsFor(ctx, [f.ids.screenB], new Date(), clientId), label).toEqual([]);
    }
  });
});

describe("T150 QA tour 2 — diffusion de A remplacée partout, lien vers l'écran de B jamais repris", () => {
  beforeEach(async () => {
    // État laissé par `replaceOnScreens` corrigé : l'écran de A est repris, le
    // lien étranger (ignoré) n'est pas marqué, la diffusion est annulée « remplacée ».
    const { db } = f.handle;
    await db
      .update(expressBroadcasts)
      .set({ status: "cancelled", cancelReason: "replaced" })
      .where(eq(expressBroadcasts.id, f.ids.expressA));
    await db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date() })
      .where(and(eq(expressBroadcastScreens.broadcastId, f.ids.expressA), eq(expressBroadcastScreens.screenId, f.ids.screenA)));
  });

  it("écrans de la diffusion : l'écran de A (où elle passait), jamais celui de B, pour chaque compte", async () => {
    for (const [label, ctx] of accounts()) {
      const byBroadcast = await f.data.expressBroadcasts.screensByBroadcast(ctx, [f.ids.expressA]);
      expectNothingOfB(byBroadcast, label);
      // Le gérant peut ne pas la voir ; si elle est rendue, c'est avec l'écran de A seulement.
      if (byBroadcast.has(f.ids.expressA) || label !== "gérant limité") {
        expect(byBroadcast.get(f.ids.expressA), label).toEqual([f.ids.screenA]);
      }
    }
  });

  it("page « Diffusion express » de A : rien de l'écran de B", async () => {
    for (const [label, ctx] of accounts().slice(0, 3)) {
      expectNothingOfB(await listExpressBroadcasts(ctx, { data: f.data }), label);
    }
  });
});

describe("T150 QA tour 2 — arrêt d'une diffusion liée par erreur à l'écran de B", () => {
  it.each(["compte sans limite", "admin dans l'espace de A", "gérant limité", "admin global"])(
    "%s : la tâche d'arrêt ne vise que l'écran de A",
    async (label) => {
      const ctx = accounts().find(([l]) => l === label)![1];
      const { job } = await f.data.expressBroadcasts.requestCancel(ctx, f.ids.expressA, new Date());
      expect(job.payload.screenIds, label).toEqual([f.ids.screenA]);
      const all = await f.handle.db.select().from(jobs).where(eq(jobs.clientId, f.ids.A));
      expectNothingOfB(all, label);
    },
  );
});

describe("T150 QA tour 2 — reprise d'une campagne en pause liée par erreur à l'écran de B", () => {
  const RESUME_MISSING = translate("fr", "campaignError.screensMissingResume");
  beforeEach(async () => {
    const { db } = f.handle;
    await makeExpressReady(db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    // L'écran de B n'est pas prêt pour Xibo (il ne doit jamais être contrôlé ni nommé).
    await db.update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, f.ids.screenB));
  });

  it.each(["compte sans limite", "admin dans l'espace de A", "gérant limité", "admin global"])(
    "%s : reprise acceptée sur l'écran de A, l'écran de B n'y change rien",
    async (label) => {
      const ctx = accounts().find(([l]) => l === label)![1];
      await f.handle.db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
      const outcome = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx, f.ids.campaignA, "active"));
      expect(textOf(outcome && (outcome as Error).message), label).not.toContain(B_NAME);
      expect(outcome, label).toBeNull();
      const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
      expect(row!.status, label).toBe("active");
      expectNothingOfB(await f.handle.db.select().from(jobs).where(eq(jobs.clientId, f.ids.A)), label);
    },
  );

  it("l'écran de A n'est plus prêt : refus (jamais « sauvée » par le lien vers l'écran de B), sans nommer l'écran de B", async () => {
    const { db } = f.handle;
    await db.update(screens).set({ xiboPlaylistId: null }).where(eq(screens.id, f.ids.screenA));
    for (const [label, ctx] of accounts()) {
      await db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
      const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx, f.ids.campaignA, "active"));
      expect(error, label).toBeInstanceOf(ValidationError);
      expect((error as Error).message, label).not.toContain(B_NAME);
      expect((await db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA)))[0]!.status, label).toBe("paused");
    }
  });

  it("seul l'écran de B reste lié : « choisissez au moins un écran », pour chaque compte, campagne toujours en pause", async () => {
    const { db } = f.handle;
    await db
      .delete(campaignScreens)
      .where(and(eq(campaignScreens.campaignId, f.ids.campaignA), eq(campaignScreens.screenId, f.ids.screenA)));
    await db.update(campaigns).set({ status: "paused" }).where(eq(campaigns.id, f.ids.campaignA));
    const syncsOfA = async () => (await db.select().from(jobs).where(and(eq(jobs.type, "sync_campaign"), eq(jobs.clientId, f.ids.A)))).length;
    const before = await syncsOfA();
    for (const [label, ctx] of accounts()) {
      const error = await errorOf(f.data.campaigns.setStatusWithSyncJob(ctx, f.ids.campaignA, "active"));
      // Le gérant ne voit plus la campagne (aucun écran de ses restaurants) : refus d'accès admis.
      if (label === "gérant limité" && !(error instanceof ValidationError)) {
        expect(error, label).not.toBeNull();
        continue;
      }
      expect(error, label).toBeInstanceOf(ValidationError);
      expect((error as Error).message, label).toBe(RESUME_MISSING);
    }
    expect((await db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA)))[0]!.status).toBe("paused");
    expect(await syncsOfA()).toBe(before);
  });
});
