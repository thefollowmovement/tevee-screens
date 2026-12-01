// QA T15c2 (tour 1) : pages et actions serveur des campagnes et de la
// diffusion express pour un gérant limité à Bastille, cas limites non couverts
// par `gerant-actions.t15c1.qa.test.tsx` : campagne mixte en cours de
// suppression ou en échec de mise à jour, « Réessayer l'arrêt » d'une
// diffusion mixte, « Jusqu'à la fermeture » limité à ses restaurants,
// identifiants forgés (autre client, texte invalide). Même montage : action →
// session better-auth → garde → PGlite ; seuls `next/*` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { CAMPAIGN_SHARED_DENIED, EXPRESS_SHARED_DENIED } from "@/server/auth";
import { CAMPAIGN_NOT_FOUND } from "@/app/(client)/campagnes/campaign-state";
import { EXPRESS_CHOICE_NOT_FOUND, EXPRESS_NOT_FOUND } from "@/app/(client)/diffusion-express/express-state";
import { EXPRESS_SHARED_NOTE } from "@/server/restaurants/shared-labels";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", vitrine: "", terrasse: "", itemTerrasse: "", menu: "", libre: "", campaign: "", mediaB: "" };
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15c2-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false });
  const resto = async (name: string) => (await db.insert(restaurants).values({ clientId: f.ids.A, name }).returning())[0]!.id;
  ids.bastille = await resto("Bastille");
  ids.montmartre = await resto("Montmartre");
  await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" });
  const screen = async (restaurantId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId: f.ids.A, restaurantId, name, xiboDisplayId: n, xiboPlaylistId: 300 + n, xiboDisplayGroupId: 200 + n })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(ids.montmartre, "Terrasse secrète", 2);
  for (const screenId of [ids.vitrine, ids.terrasse]) {
    await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId })
        .returning()
    )[0]!.id;
  ids.menu = await mk(f.ids.A, "Menu Montmartre affiché", 11);
  ids.libre = await mk(f.ids.A, "Affiche libre", 12);
  ids.mediaB = await mk(f.ids.B, "Pain de B", 13);
  ids.itemTerrasse = (await db.insert(screenItems).values({ screenId: ids.terrasse, mediaId: ids.menu, position: 0 }).returning())[0]!.id;
  const [campaign] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, name: "Campagne Montmartre", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
    .returning();
  ids.campaign = campaign!.id;
  await db.insert(campaignMedia).values({ campaignId: campaign!.id, mediaId: ids.menu, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: campaign!.id, screenId: ids.terrasse });
});

async function limitToBastille(restaurantIds: string[] = [ids.bastille]) {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.delete(userRestaurants).where(eq(userRestaurants.userId, f.ids.userA));
  for (const restaurantId of restaurantIds) {
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId, clientId: f.ids.A });
  }
}

/** Formulaire envoyé depuis l'espace de A (le champ d'espace est celui de la page). */
function form(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  fd.set("espaceClientId", f.ids.A);
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

async function asGerant() {
  await limitToBastille();
  state.headers = await f.login("a");
}

/** Campagne mixte (Vitrine + Terrasse) et diffusion mixte, du franchisé. */
async function shared() {
  const { db } = f.handle;
  const [mixte] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, name: "Campagne mixte", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: mixte!.id, mediaId: ids.libre, position: 0 });
  await db.insert(campaignScreens).values([
    { campaignId: mixte!.id, screenId: ids.vitrine },
    { campaignId: mixte!.id, screenId: ids.terrasse },
  ]);
  const live = { clientId: f.ids.A, mediaId: ids.libre, status: "active" as const, startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000) };
  const [eMixte] = await db.insert(expressBroadcasts).values({ ...live, xiboEventId: 5001 }).returning();
  await db.insert(expressBroadcastScreens).values([
    { broadcastId: eMixte!.id, screenId: ids.vitrine },
    { broadcastId: eMixte!.id, screenId: ids.terrasse },
  ]);
  return { mixte: mixte!.id, eMixte: eMixte!.id };
}

const idle = { status: "idle" } as never;

describe("QA T15c2 — campagne mixte en échec ou en cours de suppression", () => {
  it("mise à jour en échec : pas de « Réessayer la mise à jour » pour le gérant (le franchisé l'a)", async () => {
    const { mixte } = await shared();
    await f.handle.db
      .insert(jobs)
      .values({ clientId: f.ids.A, type: "sync_campaign", status: "failed", error: "Xibo 500 sur Terrasse secrète", payload: { campaignId: mixte } });
    state.headers = await f.login("a");
    const franchise = await render(async () => (await import("@/app/(client)/campagnes/page")).default());
    expect(franchise).toContain("Réessayer la mise à jour de « Campagne mixte »");
    await asGerant();
    const liste = await render(async () => (await import("@/app/(client)/campagnes/page")).default());
    expect(liste).toContain("Campagne mixte");
    expect(liste).not.toContain("Réessayer la mise à jour de « Campagne mixte »");
    expect(liste).not.toContain("Terrasse secrète");
    expect(liste).not.toContain("Xibo 500");
  });

  it("en cours de suppression avec échec : ni « Réessayer la suppression » ni action forgée ; « Modifier » ouvert à la main : phrase lisible", async () => {
    const { mixte } = await shared();
    await f.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, mixte));
    await f.handle.db
      .insert(jobs)
      .values({ clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: mixte } });
    state.headers = await f.login("a");
    expect(await render(async () => (await import("@/app/(client)/campagnes/page")).default())).toContain(
      "Réessayer la suppression de « Campagne mixte »",
    );
    await asGerant();
    const liste = await render(async () => (await import("@/app/(client)/campagnes/page")).default());
    expect(liste).toContain("Campagne mixte");
    expect(liste).not.toContain("Réessayer la suppression de « Campagne mixte »");
    const c = await import("@/app/(client)/campagnes/actions");
    expect(await c.supprimer(idle, form({ campaignId: mixte }))).toEqual({ status: "error", message: CAMPAIGN_SHARED_DENIED });
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.status, "pending"))).toEqual([]);
    const page = (await import("@/app/(client)/campagnes/[id]/modifier/page")).default;
    const modifier = await render(async () => page({ params: Promise.resolve({ id: mixte }) } as never));
    expect(modifier).not.toMatch(/^→|^404$/);
    expect(modifier).not.toContain("Terrasse secrète");
    expect(modifier).not.toContain(`name="screenIds"`);
  });
});

describe("QA T15c2 — diffusion express : « Réessayer l'arrêt », fermeture, identifiants forgés", () => {
  it("diffusion mixte annulée mais encore dans Xibo : pas de « Réessayer l'arrêt » pour le gérant, phrase à la place ; action forgée refusée", async () => {
    const { eMixte } = await shared();
    await f.handle.db.update(expressBroadcasts).set({ status: "cancelled" }).where(eq(expressBroadcasts.id, eMixte));
    state.headers = await f.login("a");
    const franchise = await render(async () => (await import("@/app/(client)/diffusion-express/page")).default());
    expect(franchise).toMatch(/Réessayer l(’|')arrêt/);
    await asGerant();
    const page = await render(async () => (await import("@/app/(client)/diffusion-express/page")).default());
    expect(page).not.toMatch(/Réessayer l(’|')arrêt/);
    expect(page).toContain(EXPRESS_SHARED_NOTE);
    expect(page).not.toContain("Terrasse secrète");
    const { annulerDiffusion } = await import("@/app/(client)/diffusion-express/actions");
    expect(await annulerDiffusion(idle, form({ id: eMixte }))).toEqual({ status: "error", message: EXPRESS_SHARED_DENIED });
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).toEqual([]);
  });

  it("formulaire : « Jusqu'à la fermeture » ne propose que Bastille (jamais le nom Montmartre)", async () => {
    // Heure figée en pleine journée (12:00 à Paris) : sinon, entre 23:00 et
    // 06:00, le restaurant serait vu « déjà fermé » et l'option grisée (T14a).
    // Seule la date est simulée : les minuteries réelles restent en place.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T11:00:00Z"));
    try {
      await f.handle.db.update(restaurants).set({ closingTime: "23:00" });
      // Le visuel partagé du jeu de données s'appelle « Menu Montmartre affiché » : renommé pour ce test.
      await f.handle.db.update(media).set({ name: "Menu du jour" }).where(eq(media.id, ids.menu));
      await asGerant();
      const page = await render(async () => (await import("@/app/(client)/diffusion-express/page")).default());
      expect(page).not.toMatch(/^→|^404$/);
      expect(page).not.toContain("Montmartre");
      expect(page).not.toContain(ids.montmartre);
      expect(page).toContain("Vitrine");
      expect(page).toContain("Jusqu'à la fermeture (23:00)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("identifiants forgés : diffusion / campagne d'un autre client, texte invalide → introuvable, jamais la page d'erreur", async () => {
    const { db } = f.handle;
    const [screenB] = await db
      .insert(screens)
      .values({
        clientId: f.ids.B,
        restaurantId: (await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B)))[0]!.id,
        name: "Écran de B",
        xiboDisplayId: 9,
        xiboPlaylistId: 309,
        xiboDisplayGroupId: 209,
      })
      .returning();
    const [eB] = await db
      .insert(expressBroadcasts)
      .values({ clientId: f.ids.B, mediaId: ids.mediaB, status: "active", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + 3_600_000), xiboEventId: 5002 })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: eB!.id, screenId: screenB!.id });
    const [cB] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.B, name: "Campagne de B", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
      .returning();
    await db.insert(campaignScreens).values({ campaignId: cB!.id, screenId: screenB!.id });
    await asGerant();
    const { annulerDiffusion, lancerDiffusion } = await import("@/app/(client)/diffusion-express/actions");
    const c = await import("@/app/(client)/campagnes/actions");
    for (const id of [eB!.id, "pas-un-identifiant", ""]) {
      const r = await annulerDiffusion(idle, form({ id }));
      expect(r.status).toBe("error");
      expect(JSON.stringify(r)).not.toContain("Écran de B");
    }
    expect(await annulerDiffusion(idle, form({ id: eB!.id }))).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    for (const action of [c.mettreEnPause, c.reprendre, c.dupliquer, c.supprimer]) {
      expect(await action(idle, form({ campaignId: cB!.id }))).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
      expect((await action(idle, form({ campaignId: "x' OR 1=1 --" }))).status).toBe("error");
    }
    const launch = await lancerDiffusion(idle, form({ screenIds: [screenB!.id], mediaId: ids.libre, fin: "duree", dureeMinutes: "30" }));
    expect(launch).toMatchObject({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND });
    expect((await db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, eB!.id)))[0]!.status).toBe("active");
    expect((await db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.B))).length).toBe(1);
    expect(await db.select().from(jobs).where(eq(jobs.type, "sync_express"))).toEqual([]);
  });
});
