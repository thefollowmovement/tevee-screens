// QA T15c1 : un gérant limité à Bastille forge des identifiants de Montmartre
// dans les ACTIONS SERVEUR et routes existantes (pas seulement les pages) :
// modifier / publier un écran, capture d'écran, réglages, médiathèque,
// diffusion express, campagnes. Montage de bout en bout : action → session
// better-auth (relue en base) → garde → base PGlite. Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createDataAccess, MEDIA_USED_ELSEWHERE, RESTRICTED_ACCOUNT_DENIED } from "@/server/auth";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15c1-qa-"));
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

describe("QA T15c1 — actions de la page d'un écran (Terrasse de Montmartre forgée)", () => {
  it("ajouter, modifier, retirer, réordonner, annuler, publier : introuvable, rien d'écrit", async () => {
    await asGerant();
    const a = await import("@/app/(client)/ecrans/[id]/actions");
    const idle = { status: "idle", message: null } as never;
    const results = [
      await a.ajouterMedia(idle, form({ screenId: ids.terrasse, mediaId: ids.libre })),
      await a.modifierElement(idle, form({ screenId: ids.terrasse, itemId: ids.itemTerrasse, duree: "33" })),
      await a.retirerElement(idle, form({ screenId: ids.terrasse, itemId: ids.itemTerrasse })),
      await a.reordonnerElements(idle, form({ screenId: ids.terrasse, itemIds: [ids.itemTerrasse] })),
      await a.annulerModifications(idle, form({ screenId: ids.terrasse })),
      await a.publierEcran(idle, form({ screenId: ids.terrasse })),
    ];
    for (const r of results) {
      expect(r).toMatchObject({ status: "error" });
      expect(JSON.stringify(r)).not.toContain("Terrasse");
      expect(JSON.stringify(r)).not.toContain("Montmartre");
    }
    const { db } = f.handle;
    const items = await db.select().from(screenItems).where(eq(screenItems.screenId, ids.terrasse));
    expect(items).toEqual([expect.objectContaining({ id: ids.itemTerrasse, durationSeconds: null })]);
    const publish = await db.select().from(jobs).where(eq(jobs.type, "publish"));
    expect(publish).toEqual([]);
  });

  it("sa Vitrine : ajouter un média partagé puis publier fonctionne (le parcours normal du gérant)", async () => {
    await asGerant();
    const a = await import("@/app/(client)/ecrans/[id]/actions");
    const idle = { status: "idle", message: null } as never;
    expect(await a.ajouterMedia(idle, form({ screenId: ids.vitrine, mediaId: ids.menu }))).toMatchObject({ status: "ok" });
    expect(await a.publierEcran(idle, form({ screenId: ids.vitrine }))).toMatchObject({ status: "ok" });
    const [job] = await f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));
    expect(job!.payload).toMatchObject({ screenId: ids.vitrine });
    // Un média de B, lui, reste introuvable.
    expect(await a.ajouterMedia(idle, form({ screenId: ids.vitrine, mediaId: ids.mediaB }))).toMatchObject({ status: "error" });
  });
});

describe("QA T15c1 — capture d'écran", () => {
  it("demande de capture sur la Terrasse : introuvable, aucune tâche ; l'image de la Terrasse : 404 (le franchisé : 200)", async () => {
    const rel = `screenshots/${randomUUID()}.png`;
    await mkdir(path.join(storageDir, "screenshots"), { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    await writeFile(path.join(storageDir, rel), png);
    await f.handle.db.update(screens).set({ lastScreenshotPath: rel }).where(eq(screens.id, ids.terrasse));
    const route = await import("@/app/(client)/ecrans/[id]/capture/route");
    const get = () => route.GET(new Request("http://localhost/x"), { params: Promise.resolve({ id: ids.terrasse }) } as never);

    state.headers = await f.login("a");
    expect((await get()).status).toBe(200);

    await limitToBastille();
    expect((await get()).status).toBe(404);
    const { rafraichirCapture } = await import("@/app/(client)/ecrans/actions");
    const r = await rafraichirCapture({ status: "idle" } as never, form({ screenId: ids.terrasse }));
    expect(r).toMatchObject({ status: "error" });
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "screenshot"))).toEqual([]);
  });
});

describe("QA T15c1 — réglages", () => {
  it("enregistrer Montmartre (nom et heure de fermeture) : introuvable, rien d'écrit ; Bastille : enregistré", async () => {
    await asGerant();
    const { enregistrerRestaurant } = await import("@/app/(client)/reglages/actions");
    const r = await enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.montmartre, nom: "Piraté", fermeture: "02:00" }));
    expect(r).toMatchObject({ status: "error" });
    const [m] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, ids.montmartre));
    expect(m).toMatchObject({ name: "Montmartre", closingTime: null });
    const ok = await enregistrerRestaurant({ status: "idle" } as never, form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "23:00" }));
    expect(ok).toMatchObject({ status: "ok" });
  });
});

describe("QA T15c1 — médiathèque", () => {
  it("supprimer le menu utilisé à Montmartre : message « utilisé ailleurs », sans nommer la Terrasse ni la campagne", async () => {
    await asGerant();
    const { supprimerMedia } = await import("@/app/(client)/mediatheque/actions");
    const r = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.menu }));
    expect(r).toEqual({ status: "error", message: MEDIA_USED_ELSEWHERE });
    const [m] = await f.handle.db.select().from(media).where(eq(media.id, ids.menu));
    expect(m!.deletingAt).toBeNull();
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);
  });

  it("supprimer le média de B : introuvable ; supprimer l'affiche libre : demandé", async () => {
    await asGerant();
    const { supprimerMedia } = await import("@/app/(client)/mediatheque/actions");
    expect(await supprimerMedia({ status: "idle" }, form({ mediaId: ids.mediaB }))).toMatchObject({ status: "error" });
    expect(await supprimerMedia({ status: "idle" }, form({ mediaId: ids.libre }))).toMatchObject({ status: "ok" });
    const del = await f.handle.db.select().from(jobs).where(and(eq(jobs.type, "delete_media"), eq(jobs.clientId, f.ids.A)));
    expect(del.map((j) => j.payload.mediaId)).toEqual([ids.libre]);
  });

  it("fichier du média de B demandé par le gérant : 404", async () => {
    await asGerant();
    const route = await import("@/app/api/medias/[id]/fichier/route");
    const resB = await route.GET(new Request("http://localhost/x"), { params: Promise.resolve({ id: ids.mediaB }) } as never);
    expect(resB.status).toBe(404);
  });
});

describe("QA T15c1 — campagnes et diffusion express (fermées au gérant)", () => {
  it("lancer une diffusion sur sa Vitrine ou la Terrasse : refusée avec le message simple, rien créé", async () => {
    await asGerant();
    const { lancerDiffusion } = await import("@/app/(client)/diffusion-express/actions");
    for (const screenId of [ids.vitrine, ids.terrasse]) {
      const r = await lancerDiffusion({ status: "idle" } as never, form({ screenIds: [screenId], mediaId: ids.libre, fin: "duree", dureeMinutes: "30" }));
      expect(r).toMatchObject({ status: "error" });
      expect(JSON.stringify(r)).not.toContain("Terrasse");
    }
    expect(await f.handle.db.select().from(expressBroadcasts)).toEqual([]);
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).toEqual([]);
  });

  it("mettre en pause / supprimer / dupliquer la campagne de Montmartre : refusé, la campagne n'a pas bougé", async () => {
    await asGerant();
    const c = await import("@/app/(client)/campagnes/actions");
    const idle = { status: "idle" } as never;
    for (const action of [c.mettreEnPause, c.supprimer, c.dupliquer, c.reprendre]) {
      const r = await action(idle, form({ campaignId: ids.campaign }));
      expect(r).toMatchObject({ status: "error", message: RESTRICTED_ACCOUNT_DENIED });
    }
    const rows = await f.handle.db.select().from(campaigns);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Campagne Montmartre", status: "active", deletingAt: null });
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).toEqual([]);
  });

  it("pages « Nouvelle campagne » et « Planning » : rendues sans rien de Montmartre", async () => {
    await asGerant();
    const nouvelle = await render(async () => (await import("@/app/(client)/campagnes/nouvelle/page")).default());
    const planning = await render(async () => (await import("@/app/(client)/planning/page")).default());
    for (const html of [nouvelle, planning]) {
      expect(html).not.toMatch(/^→|^404$/);
      expect(html).not.toContain("Terrasse secrète");
      expect(html).not.toContain(ids.terrasse);
      expect(html).not.toContain(ids.montmartre);
    }
    expect(nouvelle).toContain("Vitrine");
  });

  it("page « Modifier » de la campagne de Montmartre : ne montre rien de la campagne (refus ou introuvable)", async () => {
    await asGerant();
    const page = (await import("@/app/(client)/campagnes/[id]/modifier/page")).default;
    let html = "";
    try {
      html = await render(async () => page({ params: Promise.resolve({ id: ids.campaign }) } as never));
    } catch (error) {
      // Refus de la garde : page d'erreur générique de Next (pas de données).
      expect((error as Error).message).toBe(RESTRICTED_ACCOUNT_DENIED);
      return;
    }
    expect(html).not.toContain("Campagne Montmartre");
    expect(html).not.toContain("Terrasse secrète");
  });
});

describe("QA T15c1 — droits changés pendant la session", () => {
  it("Vitrine déplacée vers Montmartre par l'équipe Tevee pendant que le gérant est connecté : page et actions introuvables à la requête suivante", async () => {
    await asGerant();
    const ecran = async (id: string) =>
      render(async () =>
        (await import("@/app/(client)/ecrans/[id]/page")).default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never),
      );
    expect(await ecran(ids.vitrine)).toContain("Vitrine");
    const [admin] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.admin));
    const data = createDataAccess(f.handle.db);
    await data.screens.moveToRestaurant({ userId: admin!.id, role: "admin", clientId: null }, ids.vitrine, ids.montmartre);
    expect(await ecran(ids.vitrine)).toBe("404");
    const a = await import("@/app/(client)/ecrans/[id]/actions");
    expect(await a.publierEcran({ status: "idle", message: null } as never, form({ screenId: ids.vitrine }))).toMatchObject({ status: "error" });
    const list = await render(async () => (await import("@/app/(client)/ecrans/page")).default({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never));
    expect(list).not.toContain("Vitrine");
  });

  it("réglage par l'équipe Tevee (setRestaurantAccess) : Montmartre ajouté puis retiré, effet sans reconnexion", async () => {
    await asGerant();
    const data = createDataAccess(f.handle.db);
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    const ecran = async (id: string) =>
      render(async () =>
        (await import("@/app/(client)/ecrans/[id]/page")).default({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never),
      );
    expect(await ecran(ids.terrasse)).toBe("404");
    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: true, restaurantIds: [ids.bastille, ids.montmartre] });
    expect(await ecran(ids.terrasse)).toContain("Terrasse secrète");
    await data.users.setRestaurantAccess(admin, f.ids.userA, { limited: true, restaurantIds: [ids.bastille] });
    expect(await ecran(ids.terrasse)).toBe("404");
  });
});
