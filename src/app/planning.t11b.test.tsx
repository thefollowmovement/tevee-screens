// T11b : page « Planning » rendue côté serveur de bout en bout (page → garde →
// session better-auth → base PGlite). Seuls `next/headers`, `next/navigation`
// et `next/cache` sont simulés ; l'horloge est figée au jeudi 26 novembre 2026,
// 10:30 à Paris.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  auditLog,
  campaigns,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { readWeekOffset } from "./(client)/planning/planning-view";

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
  usePathname: () => "/planning",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const NOW = new Date("2026-11-26T09:30:00Z");

let f: AuthFixture;
let storageDir: string;
const ids = {
  bastille: "",
  montmartre: "",
  nation: "",
  vitrine: "",
  bar: "",
  terrasse: "",
  four: "",
  soldes: "",
  midi: "",
  galette: "",
  promo: "",
  express: "",
};
/** Ce qui appartient à B : jamais dans le HTML de A. */
const SECRETS_B = () => ["Nation secrète", "Four secret", "Galette secrète", "Pain secret", ids.nation, ids.four, ids.galette];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t11b-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: false });
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string) =>
    (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.nation = await resto(f.ids.B, "Nation secrète");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 3);
  ids.four = await screen(f.ids.B, ids.nation, "Four secret", 4);
  const campaign = async (clientId: string, name: string, screenIds: string[], over: Partial<typeof campaigns.$inferInsert>) => {
    const [row] = await db
      .insert(campaigns)
      .values({ clientId, name, frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-11-01", mode: "replace", ...over })
      .returning();
    for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    return row!.id;
  };
  ids.soldes = await campaign(f.ids.A, "Soldes d'hiver", [ids.vitrine, ids.terrasse], { createdAt: new Date("2026-11-01T10:00:00Z") });
  ids.midi = await campaign(f.ids.A, "Menu midi", [ids.bar], {
    startTime: "12:00",
    endTime: "14:00",
    mode: "rotation",
    createdAt: new Date("2026-11-02T10:00:00Z"),
  });
  ids.galette = await campaign(f.ids.B, "Galette secrète", [ids.four], { startTime: "07:00", endTime: "09:00" });
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await mk(f.ids.A, "Promo café", 11);
  await mk(f.ids.B, "Pain secret", 12);
  // Diffusion express jeudi 26, 10:00 → 11:00 (Paris) sur Vitrine.
  const [e] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.A,
      mediaId: ids.promo,
      status: "active",
      startsAt: new Date("2026-11-26T09:00:00Z"),
      endsAt: new Date("2026-11-26T10:00:00Z"),
    })
    .returning();
  ids.express = e!.id;
  await db.insert(expressBroadcastScreens).values({ broadcastId: ids.express, screenId: ids.vitrine });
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
async function asGerantBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
  await as("a");
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ");

async function planning(searchParams: Record<string, string | string[]> = {}): Promise<string> {
  const Page = (await import("@/app/(client)/planning/page")).default;
  try {
    return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never)) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

/** Liens d'une barre `<nav aria-label="…">` : texte, adresse, actif. */
function navLinks(html: string, label: string): { text: string; href: string; current: boolean }[] {
  const nav = new RegExp(`<nav aria-label="${label}"[^>]*>(.*?)</nav>`).exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({
    text: m[2]!,
    href: /href="([^"]*)"/.exec(m[1]!)![1]!,
    current: m[1]!.includes('aria-current="page"'),
  }));
}
const grid = (html: string) => /data-testid="grille-planning".*?<\/section>/.exec(html)?.[0] ?? "";
const blockCount = (html: string) => (html.match(/data-testid="bloc-planning"/g) ?? []).length;
/** Lignes de la liste « téléphone », texte visible. */
const listLines = (html: string) =>
  [...html.matchAll(/<li data-testid="ligne-planning">(.*?)<\/li>/g)].map((m) => visible(m[1]!).trim());
const legendNames = (html: string) =>
  [...html.matchAll(/data-testid="entree-legende".*?<span class="[^"]*\bfont-semibold\b[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]!);

describe("T11b — page Planning (client A)", () => {
  it("semaine en cours : en-tête, 7 jours, aujourd'hui, blocs, ligne maintenant, légende, version téléphone", async () => {
    await as("a");
    const html = await planning();
    expect(html).toContain("Planning</h1>");
    expect(html).toContain("Semaine du 23 novembre 2026");
    for (const label of ["lun. 23 nov.", "mar. 24 nov.", "mer. 25 nov.", "jeu. 26 nov.", "ven. 27 nov.", "sam. 28 nov.", "dim. 29 nov."]) {
      expect(grid(html)).toContain(label);
    }
    expect(html).toMatch(/aria-current="date" data-testid="aujourdhui"[^>]*>jeu\. 26 nov\./);
    // 7 × Soldes + 7 × Menu midi + 1 diffusion express.
    expect(blockCount(html)).toBe(15);
    // Graduations 08:00 → 23:00.
    expect((grid(html).match(/data-testid="graduation"/g) ?? []).length).toBe(16);
    expect(grid(html)).toContain(">08:00</span>");
    // Soldes 18:00 → 20:00 : 10 h après 08:00 = 30rem, 2 h = 6rem.
    expect(html).toContain("top:30rem;height:max(6rem, 1.25rem)");
    // Texte complet pour les lecteurs d'écran.
    expect(html).toContain("Soldes d'hiver, jeudi 26 novembre, de 18:00 à 20:00. Remplace le contenu habituel. Écrans\u00a0: Terrasse, Vitrine.");
    expect(html).toContain("Menu midi, lundi 23 novembre, de 12:00 à 14:00. Dans la rotation. Écrans\u00a0: Bar.");
    expect(html).toContain("Diffusion express\u00a0: Promo café, jeudi 26 novembre, de 10:00 à 11:00. Diffusion express. Écrans\u00a0: Vitrine.");
    // Diffusion express : rose Tevee, texte foncé.
    expect(html).toMatch(/data-kind="express" data-color="6" class="[^"]*text-prune-noir[^"]*bg-rose/);
    // Ligne « maintenant » : une seule, jeudi 10:30 = 2,5 h après 08:00.
    expect(html.match(/data-testid="ligne-maintenant"/g)).toHaveLength(1);
    expect(html).toMatch(/data-testid="ligne-maintenant"[^>]*style="top:7.5rem"/);
    expect(html).toContain("Maintenant\u00a0: 10:30");
    // Liste téléphone.
    expect(html).toContain('data-testid="liste-planning" class="flex flex-col gap-3 md:hidden"');
    expect(html).toContain('data-testid="grille-planning" class="hidden');
    expect(listLines(html)).toContain("18:00 – 20:00 · Soldes d'hiver · Remplace le contenu habituel Écrans\u00a0: Terrasse, Vitrine");
    expect(listLines(html)).toContain("10:00 – 11:00 · Diffusion express\u00a0: Promo café · Diffusion express Écrans\u00a0: Vitrine");
    // Légende.
    expect(legendNames(html)).toEqual(["Soldes d'hiver", "Menu midi", "Diffusion express\u00a0: Promo café"]);
    expect(visible(html)).toContain("Dans la rotation");
    expect(visible(html)).toContain("Diffusion express — passe devant tout");
    expect(html).toContain("En dehors de ces créneaux, vos écrans passent leur contenu habituel.");
    // Campagnes modifiables : lien « Modifier » (légende et liste) ; jamais pour une diffusion.
    expect(html).toContain(`href="/campagnes/${ids.soldes}/modifier"`);
    expect(html).toContain(`href="/campagnes/${ids.midi}/modifier"`);
    expect(html).not.toContain(`${ids.express}/modifier`);
    for (const secret of SECRETS_B()) expect(html).not.toContain(secret);
  });

  it("navigation : précédente / suivante, pas de « Cette semaine » sur la semaine en cours ; liens ≥ 44 px", async () => {
    await as("a");
    const html = await planning();
    expect(navLinks(html, "Changer de semaine")).toEqual([
      { text: "← Semaine précédente", href: "/planning?semaine=-1", current: false },
      { text: "Semaine suivante →", href: "/planning?semaine=1", current: false },
    ]);
    const nav = /<nav aria-label="Changer de semaine"[^>]*>(.*?)<\/nav>/.exec(html)![1]!;
    expect(nav.match(/<a [^>]*class="[^"]*min-h-11/g)).toHaveLength(2);
  });

  it("autre semaine : « Cette semaine » apparaît, les filtres sont gardés, pas de ligne maintenant", async () => {
    await as("a");
    const html = await planning({ semaine: "2", restaurant: ids.bastille, ecran: ids.vitrine });
    expect(html).toContain("Semaine du 7 décembre 2026");
    const q = `restaurant=${ids.bastille}&ecran=${ids.vitrine}`;
    expect(navLinks(html, "Changer de semaine")).toEqual([
      { text: "← Semaine précédente", href: `/planning?semaine=1&${q}`, current: false },
      { text: "Cette semaine", href: `/planning?${q}`, current: false },
      { text: "Semaine suivante →", href: `/planning?semaine=3&${q}`, current: false },
    ]);
    expect(html).not.toContain('data-testid="ligne-maintenant"');
    expect(html).not.toContain('aria-current="date"');
  });

  it.each([["abc"], ["1.5"], ["--1"], [" 1"], ["1e3"], [""]])("?semaine=%j → semaine en cours", async (value) => {
    await as("a");
    expect(await planning({ semaine: value })).toContain("Semaine du 23 novembre 2026");
  });

  it("?semaine en double (tableau) → semaine en cours ; lecture du paramètre", async () => {
    await as("a");
    expect(await planning({ semaine: ["1", "2"] })).toContain("Semaine du 23 novembre 2026");
    expect(readWeekOffset("-3")).toBe(-3);
    expect(readWeekOffset("-0")).toBe(0);
    expect(readWeekOffset("abc")).toBe(0);
    expect(readWeekOffset(undefined)).toBe(0);
    expect(readWeekOffset("99999999")).toBe(0);
  });

  it("bornes : très loin dans le futur, « Semaine suivante » désactivée (pas un lien)", async () => {
    await as("a");
    const html = await planning({ semaine: "999999" });
    expect(html).toContain("Semaine du 28 décembre 2037");
    expect(navLinks(html, "Changer de semaine").map((l) => l.text)).toEqual(["← Semaine précédente", "Cette semaine"]);
    expect(html).toMatch(/<span aria-disabled="true"[^>]*>Semaine suivante →<\/span>/);
  });

  it("filtre écran : « Tous les écrans » + un lien par écran ; ?ecran=Bar → seulement Menu midi", async () => {
    await as("a");
    expect(navLinks(await planning(), "Filtrer par écran")).toEqual([
      { text: "Tous les écrans", href: "/planning", current: true },
      { text: "Bar", href: `/planning?ecran=${ids.bar}`, current: false },
      { text: "Terrasse", href: `/planning?ecran=${ids.terrasse}`, current: false },
      { text: "Vitrine", href: `/planning?ecran=${ids.vitrine}`, current: false },
    ]);
    const html = await planning({ ecran: ids.bar, semaine: "1" });
    expect(legendNames(html)).toEqual(["Menu midi"]);
    expect(blockCount(html)).toBe(7);
    const links = navLinks(html, "Filtrer par écran");
    expect(links.find((l) => l.current)).toEqual({ text: "Bar", href: `/planning?semaine=1&ecran=${ids.bar}`, current: true });
    expect(links[0]).toEqual({ text: "Tous les écrans", href: "/planning?semaine=1", current: false });
  });

  it("filtre restaurant : rangée des restaurants ; Bastille → écrans de Bastille seulement ; Montmartre → Soldes seulement", async () => {
    await as("a");
    expect(navLinks(await planning({ semaine: "1" }), "Filtrer par restaurant")).toEqual([
      { text: "Tous les restaurants", href: "/planning?semaine=1", current: true },
      { text: "Bastille", href: `/planning?semaine=1&restaurant=${ids.bastille}`, current: false },
      { text: "Montmartre", href: `/planning?semaine=1&restaurant=${ids.montmartre}`, current: false },
    ]);
    const bastille = await planning({ restaurant: ids.bastille });
    expect(navLinks(bastille, "Filtrer par écran").map((l) => l.text)).toEqual(["Tous les écrans", "Bar", "Vitrine"]);
    expect(navLinks(bastille, "Filtrer par écran")[1]!.href).toBe(`/planning?restaurant=${ids.bastille}&ecran=${ids.bar}`);
    // Changer de restaurant repart de « Tous les écrans ».
    const withScreen = await planning({ restaurant: ids.bastille, ecran: ids.vitrine });
    expect(navLinks(withScreen, "Filtrer par restaurant")[2]!.href).toBe(`/planning?restaurant=${ids.montmartre}`);
    const montmartre = await planning({ restaurant: ids.montmartre });
    expect(legendNames(montmartre)).toEqual(["Soldes d'hiver"]);
    expect(montmartre).not.toContain('data-testid="filtre-ecran"');
  });

  it("identifiants d'un autre client dans l'adresse : ignorés (tout est affiché) et jamais recopiés dans la page", async () => {
    await as("a");
    const html = await planning({ ecran: ids.four, restaurant: ids.nation, semaine: "-1" });
    expect(navLinks(html, "Filtrer par écran")[0]!.current).toBe(true);
    expect(navLinks(html, "Filtrer par restaurant")[0]!.current).toBe(true);
    for (const secret of SECRETS_B()) expect(html).not.toContain(secret);
    const forged = await planning({ ecran: '"><script>alert(1)</script>', restaurant: "../../x" });
    expect(forged).not.toContain("<script>alert");
    expect(forged).not.toContain("../../x");
  });

  it("aucun mot technique dans la page", async () => {
    await as("a");
    for (const html of [await planning(), await planning({ semaine: "-10" })]) {
      expect(html).not.toMatch(/layout|display ?group|widget|daypart|xibo/i);
    }
  });

  it("semaine vide : la phrase et « Créer une campagne », ni grille ni légende", async () => {
    await as("a");
    const html = await planning({ semaine: "-10" });
    expect(html).toContain("Rien de programmé cette semaine\u00a0: vos écrans passent leur contenu habituel.");
    expect(html).toMatch(/<a [^>]*href="\/campagnes\/nouvelle"[^>]*>Créer une campagne<\/a>/);
    expect(html).not.toContain('data-testid="grille-planning"');
    expect(html).not.toContain('data-testid="legende"');
  });

  it("téléphone : un jour sans rien affiche « Rien de programmé »", async () => {
    await as("a");
    // Sans campagne : seule la diffusion express du jeudi reste.
    await f.handle.db.delete(campaigns);
    const html = await planning();
    expect((html.match(/>Rien de programmé</g) ?? []).length).toBe(6);
    expect(listLines(html)).toEqual(["10:00 – 11:00 · Diffusion express\u00a0: Promo café · Diffusion express Écrans\u00a0: Vitrine"]);
  });
});

describe("T11b — heure répétée d'octobre", () => {
  it("bloc de durée nulle (fin murale avant le début) : seulement l'heure de début, hauteur minimale ; plage élargie à 02:00", async () => {
    // Dimanche 25 octobre 2026 : 02:30 (heure d'été, 00:30 UTC) → 02:10 (heure d'hiver, 01:10 UTC).
    const [e] = await f.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: ids.promo,
        status: "ended",
        startsAt: new Date("2026-10-25T00:30:00Z"),
        endsAt: new Date("2026-10-25T01:10:00Z"),
      })
      .returning();
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: ids.vitrine });
    await as("a");
    const html = await planning({ semaine: "-5" });
    expect(html).toContain("Semaine du 19 octobre 2026");
    expect(blockCount(html)).toBe(1);
    expect(grid(html)).toContain(">02:00</span>");
    expect(html).toContain("top:1.5rem;height:max(0rem, 1.25rem)");
    expect(html).toContain("Diffusion express\u00a0: Promo café, dimanche 25 octobre, à 02:30. Diffusion express.");
    expect(listLines(html)).toEqual(["02:30 · Diffusion express\u00a0: Promo café · Diffusion express Écrans\u00a0: Vitrine"]);
    expect(html).not.toContain("02:30 – 02:10");
  });
});

describe("T11b — isolation et comptes", () => {
  it("client B : seulement ses campagnes, rien de A ; un seul restaurant → jamais le mot « restaurant »", async () => {
    await as("b");
    const html = await planning();
    expect(legendNames(html)).toEqual(["Galette secrète"]);
    for (const secret of ["Soldes", "Menu midi", "Promo café", "Vitrine", "Terrasse", "Bastille", "Montmartre", ids.vitrine, ids.soldes, ids.express]) {
      expect(html).not.toContain(secret);
    }
    // Identifiants de A dans l'adresse : ignorés.
    const forged = await planning({ ecran: ids.vitrine, restaurant: ids.bastille });
    expect(forged).not.toContain(ids.vitrine);
    expect(forged).not.toContain(ids.bastille);
    expect(legendNames(forged)).toEqual(["Galette secrète"]);
    for (const page of [html, forged, await planning({ semaine: "-10" })]) {
      expect(page.toLowerCase()).not.toContain("restaurant");
    }
  });

  it("admin dans l'espace de A : planning de A avec bandeau, rien de B", async () => {
    await asAdminIn(f.ids.A);
    const html = await planning();
    expect(html).toMatch(/Vous êtes dans l'espace de <strong[^>]*>Le Comptoir<\/strong>/);
    expect(legendNames(html)).toEqual(["Soldes d'hiver", "Menu midi", "Diffusion express\u00a0: Promo café"]);
    for (const secret of SECRETS_B()) expect(html).not.toContain(secret);
  });

  it("admin sans espace → /admin ; non connecté → /connexion", async () => {
    expect(await planning()).toBe("→ /connexion");
    await as("admin");
    expect(await planning()).toBe("→ /admin");
  });

  it("gérant de Bastille : jamais le nom d'un écran de Montmartre ; « + 1 écran d'un autre restaurant » ; pas de lien « Modifier » pour une campagne partagée", async () => {
    await asGerantBastille();
    for (const html of [await planning(), await planning({ ecran: ids.terrasse, restaurant: ids.montmartre })]) {
      expect(html).not.toContain("Terrasse");
      expect(html).not.toContain("Montmartre");
      expect(html).not.toContain(ids.terrasse);
      expect(html).not.toContain(ids.montmartre);
      expect(html).toContain("Soldes d'hiver, jeudi 26 novembre, de 18:00 à 20:00. Remplace le contenu habituel. Écrans\u00a0: Vitrine + 1 écran d'un autre restaurant.");
      expect(html).not.toContain(`/campagnes/${ids.soldes}/modifier`);
      expect(html).toContain(`/campagnes/${ids.midi}/modifier`);
      expect(html).not.toContain('data-testid="filtre-restaurant"');
    }
  });
});
