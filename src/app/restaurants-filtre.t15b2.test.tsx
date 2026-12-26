// T15b2 : « Mes écrans » rangé par restaurant et filtre par restaurant sur
// « Mes écrans » et « Campagnes ». Pages rendues côté serveur de bout en bout :
// page → garde → session better-auth → base PGlite. Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaignMedia, campaigns, campaignScreens, jobs, media, restaurants, screens, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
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
const ids = { bastille: "", montmartre: "", opera: "", nation: "", vitrine: "", bar: "", terrasse: "", four: "" };
/** Ce qui appartient à B : jamais dans le HTML de A (ni de l'admin dans l'espace de A). */
const SECRETS_B = ["Nation secrète", "Four secret", "Galette secrète"];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15b2-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string) =>
    (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  // A : Montmartre (Terrasse), Bastille (Vitrine, Bar), Opéra (sans écran).
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.opera = await resto(f.ids.A, "Opéra");
  // B : un seul restaurant.
  ids.nation = await resto(f.ids.B, "Nation secrète");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 3);
  ids.four = await screen(f.ids.B, ids.nation, "Four secret", 4);
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  const menu = await mk(f.ids.A, "Menu", 11);
  const pain = await mk(f.ids.B, "Pain", 12);
  const campaign = async (clientId: string, name: string, mediaId: string, screenIds: string[], ended = false) => {
    const [row] = await db
      .insert(campaigns)
      .values({
        clientId,
        name,
        frequency: "daily",
        allDay: true,
        startDate: ended ? "2020-01-01" : "2037-01-01",
        endDate: ended ? "2020-01-02" : null,
        mode: "replace",
      })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
    for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  };
  await campaign(f.ids.A, "Soirée", menu, [ids.vitrine, ids.terrasse]);
  await campaign(f.ids.A, "Midi", menu, [ids.bar], true);
  await campaign(f.ids.A, "Brunch", menu, [ids.terrasse]);
  await campaign(f.ids.B, "Galette secrète", pain, [ids.four]);
});

async function as(who: "a" | "b" | "admin") {
  state.headers = await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

async function render(load: () => unknown): Promise<string> {
  return decode(renderToStaticMarkup((await load()) as ReactElement));
}
async function mesEcrans(searchParams: Record<string, string> = {}): Promise<string> {
  const Page = (await import("@/app/(client)/ecrans/page")).default;
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
}
async function campagnes(searchParams: Record<string, string> = {}): Promise<string> {
  const Page = (await import("@/app/(client)/campagnes/page")).default;
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
}

/** Titres des sections de restaurant, dans l'ordre. */
function sectionTitles(html: string): string[] {
  return [...html.matchAll(/data-testid="section-restaurant"[^>]*><h2[^>]*>(.*?)<\/h2>/g)].map((m) =>
    visible(m[1]!).trim(),
  );
}
/** Noms des cartes d'écran, dans l'ordre. */
function cardNames(html: string): string[] {
  return [...html.matchAll(/data-testid="carte-ecran".*?<h[23][^>]*>([^<]*)<\/h[23]>/g)].map((m) => m[1]!);
}
/** Liens du filtre par restaurant : texte, adresse, actif. */
function filterLinks(html: string): { text: string; href: string; current: boolean }[] {
  const nav = /<nav aria-label="Filtrer par restaurant"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({
    text: m[2]!,
    href: /href="([^"]*)"/.exec(m[1]!)![1]!,
    current: m[1]!.includes('aria-current="page"'),
  }));
}
function tabLinks(html: string): { text: string; href: string; current: boolean }[] {
  const nav = /<nav aria-label="Filtrer les campagnes"[^>]*>(.*?)<\/nav>/.exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({
    text: m[2]!,
    href: /href="([^"]*)"/.exec(m[1]!)![1]!,
    current: m[1]!.includes('aria-current="page"'),
  }));
}
const campaignNames = (html: string) => [...html.matchAll(/data-testid="campagne".*?<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]!);

describe("T15b2 — « Mes écrans » rangé par restaurant", () => {
  it("une section par restaurant qui a des écrans, triées par nom, avec « N écrans » ; pas de section vide", async () => {
    await as("a");
    const html = await mesEcrans();
    expect(sectionTitles(html)).toEqual(["Bastille 2 écrans", "Montmartre 1 écran"]);
    expect(html).not.toContain("Opéra");
    expect(cardNames(html)).toHaveLength(3);
    const bastille = html.split('data-testid="section-restaurant"')[1]!;
    expect(bastille).toContain(">Vitrine</h3>");
    expect(bastille).toContain(">Bar</h3>");
    expect(bastille).not.toContain("Terrasse");
    // Le nom du restaurant n'est plus répété sur chaque carte (il est dans le titre).
    expect(html).not.toContain('data-testid="restaurant-carte"');
    // Résumé global inchangé.
    expect(visible(html)).toContain("3 écrans · 0 à jour");
  });

  it("filtre : « Tous les restaurants » + un lien par restaurant qui a des écrans, actif marqué", async () => {
    await as("a");
    const links = filterLinks(await mesEcrans());
    expect(links).toEqual([
      { text: "Tous les restaurants", href: "/ecrans", current: true },
      { text: "Bastille", href: `/ecrans?restaurant=${ids.bastille}`, current: false },
      { text: "Montmartre", href: `/ecrans?restaurant=${ids.montmartre}`, current: false },
    ]);
    // Zones cliquables ≥ 44 px (min-h-11).
    const nav = /<nav aria-label="Filtrer par restaurant"[^>]*>(.*?)<\/nav>/.exec(await mesEcrans())![1]!;
    expect(nav.match(/<a [^>]*class="[^"]*min-h-11/g)).toHaveLength(3);
  });

  it("?restaurant=<Montmartre> : seulement la section Montmartre, lien actif ; les alertes hors ligne restent toutes", async () => {
    await as("a");
    // Vitrine (Bastille) hors ligne : son alerte reste visible même filtré sur Montmartre.
    await f.handle.db.update(screens).set({ lastSeenAt: new Date(Date.now() - 3 * 3_600_000) });
    const html = await mesEcrans({ restaurant: ids.montmartre });
    expect(sectionTitles(html)).toEqual(["Montmartre 1 écran"]);
    expect(cardNames(html)).toEqual(["Terrasse"]);
    expect(filterLinks(html).find((l) => l.current)?.text).toBe("Montmartre");
    const alerts = html.match(/data-testid="alerte-hors-ligne"/g) ?? [];
    expect(alerts).toHaveLength(3);
    expect(visible(html)).toContain("« Vitrine »");
  });

  it.each([
    ["inconnu", "00000000-0000-4000-8000-000000000000"],
    ["mal formé", "pas-un-id'<script>"],
    ["restaurant sans écran", "opera"],
  ])("identifiant %s : comme « Tous »", async (_label, raw) => {
    await as("a");
    const value = raw === "opera" ? ids.opera : raw;
    const html = await mesEcrans({ restaurant: value });
    expect(sectionTitles(html)).toEqual(["Bastille 2 écrans", "Montmartre 1 écran"]);
    expect(filterLinks(html)[0]).toMatchObject({ text: "Tous les restaurants", current: true });
    // La valeur de l'adresse n'est jamais recopiée dans la page.
    expect(html).not.toContain("pas-un-id");
  });

  it("isolation : A avec ?restaurant=<restaurant de B> → « Tous », rien de B", async () => {
    await as("a");
    const html = await mesEcrans({ restaurant: ids.nation });
    expect(sectionTitles(html)).toEqual(["Bastille 2 écrans", "Montmartre 1 écran"]);
    expect(filterLinks(html)[0]!.current).toBe(true);
    for (const secret of SECRETS_B) expect(html).not.toContain(secret);
    expect(html).not.toContain(ids.nation);
  });

  it("admin dans l'espace de A : même rangement, même filtre, rien de B", async () => {
    await asAdminIn(f.ids.A);
    const html = await mesEcrans({ restaurant: ids.bastille });
    expect(sectionTitles(html)).toEqual(["Bastille 2 écrans"]);
    expect(filterLinks(html).find((l) => l.current)?.text).toBe("Bastille");
    const other = await mesEcrans({ restaurant: ids.nation });
    expect(sectionTitles(other)).toEqual(["Bastille 2 écrans", "Montmartre 1 écran"]);
    for (const secret of SECRETS_B) expect(other).not.toContain(secret);
  });

  it("client à un seul restaurant : rendu inchangé, même avec ?restaurant= (aucun mot « restaurant »)", async () => {
    await as("b");
    const plain = await mesEcrans();
    const withParam = await mesEcrans({ restaurant: ids.nation });
    expect(withParam).toBe(plain);
    expect(plain).not.toContain('data-testid="section-restaurant"');
    expect(plain).not.toContain("Filtrer par restaurant");
    expect(visible(plain).toLowerCase()).not.toContain("restaurant");
    expect(plain).toMatch(/<h2[^>]*>Four secret<\/h2>/);
  });
});

describe("T15b2 — Campagnes : filtre par restaurant", () => {
  it("liste complète par défaut, rangée de restaurants avec « Tous » actif", async () => {
    await as("a");
    const html = await campagnes();
    expect(campaignNames(html).sort()).toEqual(["Brunch", "Midi", "Soirée"]);
    expect(filterLinks(html)).toEqual([
      { text: "Tous les restaurants", href: "/campagnes", current: true },
      { text: "Bastille", href: `/campagnes?restaurant=${ids.bastille}`, current: false },
      { text: "Montmartre", href: `/campagnes?restaurant=${ids.montmartre}`, current: false },
    ]);
  });

  it("une campagne apparaît pour un restaurant si elle vise au moins un de ses écrans", async () => {
    await as("a");
    expect(campaignNames(await campagnes({ restaurant: ids.bastille })).sort()).toEqual(["Midi", "Soirée"]);
    expect(campaignNames(await campagnes({ restaurant: ids.montmartre })).sort()).toEqual(["Brunch", "Soirée"]);
  });

  it("combinable avec l'onglet ; chaque rangée garde l'autre paramètre", async () => {
    await as("a");
    const html = await campagnes({ onglet: "programmees", restaurant: ids.bastille });
    expect(campaignNames(html)).toEqual(["Soirée"]);
    expect(tabLinks(html)).toEqual([
      { text: "Toutes", href: `/campagnes?restaurant=${ids.bastille}`, current: false },
      { text: "En diffusion", href: `/campagnes?onglet=en-diffusion&restaurant=${ids.bastille}`, current: false },
      { text: "Programmées", href: `/campagnes?onglet=programmees&restaurant=${ids.bastille}`, current: true },
      { text: "Terminées", href: `/campagnes?onglet=terminees&restaurant=${ids.bastille}`, current: false },
    ]);
    expect(filterLinks(html)).toEqual([
      { text: "Tous les restaurants", href: "/campagnes?onglet=programmees", current: false },
      { text: "Bastille", href: `/campagnes?onglet=programmees&restaurant=${ids.bastille}`, current: true },
      { text: "Montmartre", href: `/campagnes?onglet=programmees&restaurant=${ids.montmartre}`, current: false },
    ]);
  });

  it("message vide clair quand aucune campagne pour ce restaurant", async () => {
    await as("a");
    const html = await campagnes({ onglet: "terminees", restaurant: ids.montmartre });
    expect(campaignNames(html)).toEqual([]);
    expect(visible(html)).toContain("Aucune campagne terminée sur les écrans de Montmartre.");
    await f.handle.db.delete(campaigns);
    // Sans aucune campagne : l'accueil « Pas encore de campagne » reste celui d'avant.
    expect(visible(await campagnes({ restaurant: ids.montmartre }))).toContain("Pas encore de campagne");
  });

  it("« Aucune campagne sur les écrans de Bastille. » (onglet Toutes)", async () => {
    await as("a");
    const { db } = f.handle;
    await db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.vitrine));
    await db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.bar));
    expect(visible(await campagnes({ restaurant: ids.bastille }))).toContain("Aucune campagne sur les écrans de Bastille.");
  });

  it("isolation : A avec ?restaurant=<restaurant de B> → « Tous », rien de B ; admin dans l'espace de A idem", async () => {
    for (const login of [() => as("a"), () => asAdminIn(f.ids.A)]) {
      await login();
      const html = await campagnes({ onglet: "programmees", restaurant: ids.nation });
      expect(campaignNames(html).sort()).toEqual(["Brunch", "Soirée"]);
      expect(filterLinks(html)[0]).toMatchObject({ text: "Tous les restaurants", current: true });
      for (const secret of SECRETS_B) expect(html).not.toContain(secret);
      expect(html).not.toContain(ids.nation);
    }
  });

  it("client à un seul restaurant : pas de rangée de restaurants, paramètre ignoré", async () => {
    await as("b");
    const plain = await campagnes();
    expect(await campagnes({ restaurant: ids.nation })).toBe(plain);
    expect(plain).not.toContain("Filtrer par restaurant");
    expect(visible(plain).toLowerCase()).not.toContain("restaurant");
    expect(campaignNames(plain)).toEqual(["Galette secrète"]);
  });
});
