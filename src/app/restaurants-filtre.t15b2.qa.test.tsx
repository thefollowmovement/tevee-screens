// QA T15b2 : cas limites du rangement par restaurant et du filtre « par restaurant »
// sur « Mes écrans » et « Campagnes ». Pages rendues côté serveur de bout en bout :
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
import {
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  clients,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
} from "@/server/db/schema";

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
const ids = {
  aBastille: "",
  aMontmartre: "",
  bBastille: "",
  bNation: "",
  vitrine: "",
  bar: "",
  terrasse: "",
  comptoir: "",
  four: "",
};
/** Ce qui appartient à B : jamais chez A (ni chez l'admin dans l'espace de A). */
const SECRETS_B = ["Comptoir secret", "Four secret", "Nation secrète", "Crêpe secrète", "Galette secrète"];
/** Ce qui appartient à A : jamais chez B. */
const SECRETS_A = ["Vitrine", "Terrasse", "Montmartre", "Soirée", "Brunch", "Midi"];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15b2-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

const resto = async (clientId: string, name: string) =>
  (await f.handle.db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
  (await f.handle.db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n }).returning())[0]!.id;
async function campaign(clientId: string, name: string, mediaId: string, screenIds: string[], ended = false) {
  const [row] = await f.handle.db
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
  await f.handle.db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
  for (const screenId of screenIds) await f.handle.db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}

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
  await db.update(clients).set({ active: true });
  // A : Bastille (Vitrine, Bar), Montmartre (Terrasse).
  ids.aBastille = await resto(f.ids.A, "Bastille");
  ids.aMontmartre = await resto(f.ids.A, "Montmartre");
  // B : lui aussi un restaurant « Bastille » (même nom que chez A) + Nation secrète.
  ids.bBastille = await resto(f.ids.B, "Bastille");
  ids.bNation = await resto(f.ids.B, "Nation secrète");
  ids.vitrine = await screen(f.ids.A, ids.aBastille, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, ids.aBastille, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, ids.aMontmartre, "Terrasse", 3);
  ids.comptoir = await screen(f.ids.B, ids.bBastille, "Comptoir secret", 4);
  ids.four = await screen(f.ids.B, ids.bNation, "Four secret", 5);
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId })
        .returning()
    )[0]!.id;
  const menu = await mk(f.ids.A, "Menu", 11);
  const pain = await mk(f.ids.B, "Pain", 12);
  await campaign(f.ids.A, "Soirée", menu, [ids.vitrine, ids.terrasse]);
  await campaign(f.ids.A, "Midi", menu, [ids.bar], true);
  await campaign(f.ids.A, "Brunch", menu, [ids.terrasse]);
  await campaign(f.ids.B, "Crêpe secrète", pain, [ids.comptoir]);
  await campaign(f.ids.B, "Galette secrète", pain, [ids.four], true);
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

type Params = Record<string, string | string[]>;
async function rawPage(which: "ecrans" | "campagnes", searchParams: Params = {}): Promise<string> {
  const Page =
    which === "ecrans"
      ? (await import("@/app/(client)/ecrans/page")).default
      : (await import("@/app/(client)/campagnes/page")).default;
  const el = await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never);
  return renderToStaticMarkup(el as ReactElement);
}
const mesEcrans = async (p: Params = {}) => decode(await rawPage("ecrans", p));
const campagnes = async (p: Params = {}) => decode(await rawPage("campagnes", p));
async function outcome(load: () => Promise<unknown>): Promise<string> {
  try {
    await load();
    return "rendu";
  } catch (e) {
    if (e instanceof Redirected) return `→ ${e.url}`;
    throw e;
  }
}

function sectionTitles(html: string): string[] {
  return [...html.matchAll(/data-testid="section-restaurant"[^>]*><h2[^>]*>(.*?)<\/h2>/g)].map((m) =>
    visible(m[1]!).trim(),
  );
}
function cardNames(html: string): string[] {
  return [...html.matchAll(/data-testid="carte-ecran".*?<h[23][^>]*>([^<]*)<\/h[23]>/g)].map((m) => m[1]!);
}
function navLinks(html: string, label: string): { text: string; href: string; current: boolean; cls: string }[] {
  const nav = new RegExp(`<nav aria-label="${label}"[^>]*>(.*?)</nav>`).exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({
    text: m[2]!,
    href: /href="([^"]*)"/.exec(m[1]!)![1]!,
    current: m[1]!.includes('aria-current="page"'),
    cls: /class="([^"]*)"/.exec(m[1]!)?.[1] ?? "",
  }));
}
const filterLinks = (html: string) => navLinks(html, "Filtrer par restaurant");
const tabLinks = (html: string) => navLinks(html, "Filtrer les campagnes");
const campaignNames = (html: string) =>
  [...html.matchAll(/data-testid="campagne".*?<h2[^>]*>([^<]*)<\/h2>/g)].map((m) => m[1]!).sort();

const ALL_A = ["Bastille 2 écrans", "Montmartre 1 écran"];

describe("QA T15b2 — paramètre ?restaurant= hostile ou inattendu (« Mes écrans »)", () => {
  it.each<[string, () => string | string[]]>([
    ["vide", () => ""],
    ["répété (tableau de deux ids valides)", () => [ids.aBastille, ids.aMontmartre]],
    ["répété (tableau d'un seul id valide)", () => [ids.aBastille]],
    ["balise <script>", () => "<script>alert('qa-xss')</script>"],
    ["très long (100 000 caractères)", () => "x".repeat(100_000)],
    ["id valide en majuscules", () => ids.aBastille.toUpperCase()],
    ["id valide avec espaces autour", () => ` ${ids.aBastille} `],
    ["injection SQL", () => `' OR 1=1 --`],
  ])("%s : comme « Tous », sans erreur, valeur jamais recopiée", async (_label, value) => {
    await as("a");
    const v = value();
    const raw = await rawPage("ecrans", { restaurant: v });
    const html = decode(raw);
    expect(sectionTitles(html)).toEqual(ALL_A);
    expect(cardNames(html)).toHaveLength(3);
    expect(filterLinks(html).filter((l) => l.current).map((l) => l.text)).toEqual(["Tous les restaurants"]);
    expect(raw).not.toContain("<script>alert");
    expect(html).not.toContain("qa-xss");
    expect(html).not.toContain("x".repeat(200));
    expect(html).not.toContain("OR 1=1");
  });

  it("A et B ont tous deux un « Bastille » : A avec l'id du Bastille de B → « Tous », rien de B", async () => {
    await as("a");
    const html = await mesEcrans({ restaurant: ids.bBastille });
    expect(sectionTitles(html)).toEqual(ALL_A);
    expect(filterLinks(html).find((l) => l.current)?.text).toBe("Tous les restaurants");
    expect(html).not.toContain(ids.bBastille);
    expect(html).not.toContain(ids.bNation);
    for (const s of SECRETS_B) expect(html).not.toContain(s);
    // Le lien « Bastille » de A pointe vers le Bastille de A.
    expect(filterLinks(html).find((l) => l.text === "Bastille")?.href).toBe(`/ecrans?restaurant=${ids.aBastille}`);
  });

  it("B (deux restaurants) filtre sur son Bastille : seulement ses écrans, rien de A", async () => {
    await as("b");
    const html = await mesEcrans({ restaurant: ids.bBastille });
    expect(sectionTitles(html)).toEqual(["Bastille 1 écran"]);
    expect(cardNames(html)).toEqual(["Comptoir secret"]);
    expect(filterLinks(html).map((l) => l.text)).toEqual(["Tous les restaurants", "Bastille", "Nation secrète"]);
    for (const s of SECRETS_A) expect(html).not.toContain(s);
    expect(html).not.toContain(ids.aBastille);
  });

  it("filtre : chaque lien fait au moins 44 px (min-h-11) et le lien actif est le seul marqué", async () => {
    await as("a");
    const links = filterLinks(await mesEcrans({ restaurant: ids.aMontmartre }));
    expect(links).toHaveLength(3);
    for (const l of links) expect(l.cls).toContain("min-h-11");
    expect(links.filter((l) => l.current).map((l) => l.text)).toEqual(["Montmartre"]);
  });

  it("un écran hors ligne dans un restaurant non filtré garde son alerte ; le résumé reste global", async () => {
    await as("a");
    await f.handle.db.update(screens).set({ online: true, lastSeenAt: new Date(), mediaStatus: "up_to_date" });
    await f.handle.db
      .update(screens)
      .set({ lastSeenAt: new Date(Date.now() - 5 * 3_600_000) })
      .where(eq(screens.id, ids.bar));
    const html = await mesEcrans({ restaurant: ids.aMontmartre });
    expect(cardNames(html)).toEqual(["Terrasse"]);
    expect(html.match(/data-testid="alerte-hors-ligne"/g) ?? []).toHaveLength(1);
    expect(visible(html)).toContain("« Bar »");
    const resume = /data-testid="resume-ecrans"[^>]*>(.*?)<\/p>/.exec(html)?.[1] ?? "";
    expect(visible(resume)).toMatch(/3 écrans · \d+ à jour · 1 hors ligne/);
  });

  it("nom de restaurant contenant du HTML : affiché tel quel (échappé), jamais interprété", async () => {
    await f.handle.db.update(restaurants).set({ name: "<img src=x onerror=alert(1)>" }).where(eq(restaurants.id, ids.aMontmartre));
    await as("a");
    const raw = await rawPage("ecrans", { restaurant: ids.aMontmartre });
    expect(raw).not.toContain("<img src=x");
    expect(raw).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const rawC = await rawPage("campagnes", { restaurant: ids.aMontmartre, onglet: "terminees" });
    expect(rawC).not.toContain("<img src=x");
    expect(rawC).toContain("Aucune campagne terminée sur les écrans de &lt;img src=x onerror=alert(1)&gt;.");
  });

  it("client à deux restaurants dont un seul a des écrans : une seule section, pas de filtre, paramètre ignoré", async () => {
    await f.handle.db.update(screens).set({ restaurantId: ids.aBastille }).where(eq(screens.id, ids.terrasse));
    await as("a");
    const plain = await mesEcrans();
    expect(sectionTitles(plain)).toEqual(["Bastille 3 écrans"]);
    expect(plain).not.toContain("Filtrer par restaurant");
    expect(await mesEcrans({ restaurant: ids.aBastille })).toBe(plain);
    expect(await mesEcrans({ restaurant: ids.aMontmartre })).toBe(plain);
    const camp = await campagnes({ restaurant: ids.aMontmartre });
    expect(camp).not.toContain("Filtrer par restaurant");
    expect(campaignNames(camp)).toEqual(["Brunch", "Midi", "Soirée"]);
  });

  it("client désactivé : renvoyé à la connexion, même avec un filtre (rien n'est rendu)", async () => {
    await as("a");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await outcome(() => rawPage("ecrans", { restaurant: ids.aBastille }))).toMatch(/^→ \/connexion/);
    expect(await outcome(() => rawPage("campagnes", { restaurant: ids.aBastille }))).toMatch(/^→ \/connexion/);
  });

  it("admin dans l'espace d'un client désactivé : ne voit plus l'espace, même filtré", async () => {
    await asAdminIn(f.ids.A);
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await outcome(() => rawPage("ecrans", { restaurant: ids.aBastille }))).toBe("→ /admin");
  });
});

describe("QA T15b2 — admin dans l'espace", () => {
  it("admin dans l'espace de B avec ?restaurant=<id de A> → « Tous » de B, rien de A (écrans et campagnes)", async () => {
    await asAdminIn(f.ids.B);
    const ecrans = await mesEcrans({ restaurant: ids.aBastille });
    expect(sectionTitles(ecrans)).toEqual(["Bastille 1 écran", "Nation secrète 1 écran"]);
    expect(filterLinks(ecrans).find((l) => l.current)?.text).toBe("Tous les restaurants");
    const camp = await campagnes({ restaurant: ids.aBastille });
    expect(campaignNames(camp)).toEqual(["Crêpe secrète", "Galette secrète"]);
    for (const html of [ecrans, camp]) {
      for (const s of SECRETS_A) expect(html).not.toContain(s);
      expect(html).not.toContain(ids.aBastille);
    }
  });

  it("admin dans l'espace de A voit exactement le même HTML de liste que le gérant de A (filtré)", async () => {
    await as("a");
    const client = await mesEcrans({ restaurant: ids.aBastille });
    const clientCamp = await campagnes({ restaurant: ids.aBastille, onglet: "programmees" });
    await asAdminIn(f.ids.A);
    const admin = await mesEcrans({ restaurant: ids.aBastille });
    const adminCamp = await campagnes({ restaurant: ids.aBastille, onglet: "programmees" });
    expect(sectionTitles(admin)).toEqual(sectionTitles(client));
    expect(cardNames(admin)).toEqual(cardNames(client));
    expect(filterLinks(admin)).toEqual(filterLinks(client));
    expect(campaignNames(adminCamp)).toEqual(campaignNames(clientCamp));
    expect(tabLinks(adminCamp)).toEqual(tabLinks(clientCamp));
  });
});

describe("QA T15b2 — Campagnes : filtre par restaurant, cas limites", () => {
  it("?restaurant=<Bastille de B>&onglet=terminees (vu par A) : onglet gardé, restaurant ignoré, rien de B", async () => {
    await as("a");
    const html = await campagnes({ restaurant: ids.bBastille, onglet: "terminees" });
    expect(campaignNames(html)).toEqual(["Midi"]);
    expect(tabLinks(html).find((l) => l.current)?.text).toBe("Terminées");
    for (const l of tabLinks(html)) expect(l.href).not.toContain("restaurant=");
    expect(filterLinks(html)[0]).toMatchObject({ text: "Tous les restaurants", href: "/campagnes?onglet=terminees", current: true });
    expect(html).not.toContain(ids.bBastille);
    for (const s of SECRETS_B) expect(html).not.toContain(s);
  });

  it.each<[string, () => string | string[]]>([
    ["vide", () => ""],
    ["tableau", () => [ids.aBastille, ids.aMontmartre]],
    ["<script>", () => "<script>alert('qa-xss')</script>"],
    ["très long", () => "y".repeat(100_000)],
  ])("?restaurant= %s : toutes les campagnes, onglets sans paramètre restaurant", async (_l, value) => {
    await as("a");
    const raw = await rawPage("campagnes", { restaurant: value(), onglet: "toutes" });
    const html = decode(raw);
    expect(campaignNames(html)).toEqual(["Brunch", "Midi", "Soirée"]);
    for (const l of tabLinks(html)) expect(l.href).not.toContain("restaurant=");
    expect(raw).not.toContain("<script>alert");
    expect(html).not.toContain("qa-xss");
    expect(html).not.toContain("y".repeat(200));
  });

  it("onglet inconnu + restaurant valide : onglet « Toutes », filtre restaurant appliqué", async () => {
    await as("a");
    const html = await campagnes({ restaurant: ids.aMontmartre, onglet: "<b>pirate</b>" });
    expect(campaignNames(html)).toEqual(["Brunch", "Soirée"]);
    expect(tabLinks(html).find((l) => l.current)?.text).toBe("Toutes");
    expect(html).not.toContain("pirate");
  });

  it("campagne visant deux restaurants : présente dans les deux filtres, absente d'aucun", async () => {
    await as("a");
    expect(campaignNames(await campagnes({ restaurant: ids.aBastille }))).toContain("Soirée");
    expect(campaignNames(await campagnes({ restaurant: ids.aMontmartre }))).toContain("Soirée");
  });

  it("écran déplacé de restaurant : la campagne suit le restaurant actuel de l'écran", async () => {
    // Bar passe de Bastille à Montmartre : « Midi » (sur Bar) passe dans Montmartre.
    await f.handle.db.update(screens).set({ restaurantId: ids.aMontmartre }).where(eq(screens.id, ids.bar));
    await as("a");
    expect(campaignNames(await campagnes({ restaurant: ids.aBastille }))).toEqual(["Soirée"]);
    expect(campaignNames(await campagnes({ restaurant: ids.aMontmartre }))).toEqual(["Brunch", "Midi", "Soirée"]);
    const ecrans = await mesEcrans();
    expect(sectionTitles(ecrans)).toEqual(["Bastille 1 écran", "Montmartre 2 écrans"]);
  });

  it("écran passé chez un autre client : la campagne de A ne compte plus ce restaurant, B ne voit pas la campagne de A", async () => {
    // Vitrine (Bastille de A, visée par « Soirée ») passe chez B, dans son Bastille.
    await f.handle.db
      .update(screens)
      .set({ clientId: f.ids.B, restaurantId: ids.bBastille })
      .where(eq(screens.id, ids.vitrine));
    await as("a");
    // « Soirée » ne vise plus que Terrasse (Montmartre) pour A.
    const bastilleA = await campagnes({ restaurant: ids.aBastille });
    expect(campaignNames(bastilleA)).toEqual(["Midi"]);
    expect(bastilleA).not.toContain("Vitrine");
    expect(campaignNames(await campagnes({ restaurant: ids.aMontmartre }))).toEqual(["Brunch", "Soirée"]);
    await as("b");
    const bastilleB = await campagnes({ restaurant: ids.bBastille });
    expect(campaignNames(bastilleB)).toEqual(["Crêpe secrète"]);
    for (const s of SECRETS_A) expect(bastilleB).not.toContain(s);
    const ecransB = await mesEcrans({ restaurant: ids.bBastille });
    expect(cardNames(ecransB).sort()).toEqual(["Comptoir secret", "Vitrine"]);
  });

  it("campagne dont tous les écrans sont partis : visible dans « Tous », dans aucun restaurant", async () => {
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.terrasse));
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.vitrine));
    await as("a");
    expect(campaignNames(await campagnes())).toEqual(["Brunch", "Midi", "Soirée"]);
    expect(campaignNames(await campagnes({ restaurant: ids.aBastille }))).toEqual(["Midi"]);
    expect(campaignNames(await campagnes({ restaurant: ids.aMontmartre }))).toEqual([]);
  });

  it.each([
    ["Opéra", "d'Opéra"],
    ["Élysée", "d'Élysée"],
    ["Ursulines", "d'Ursulines"],
    ["Bastille Nord", "de Bastille Nord"],
  ])("élision dans le message vide : « %s » → « %s »", async (name, of) => {
    await f.handle.db.update(restaurants).set({ name }).where(eq(restaurants.id, ids.aMontmartre));
    await as("a");
    for (const [onglet, sentence] of [
      ["en-diffusion", `Aucune campagne ne passe en ce moment sur les écrans ${of}.`],
      ["terminees", `Aucune campagne terminée sur les écrans ${of}.`],
    ] as const) {
      const html = await campagnes({ restaurant: ids.aMontmartre, onglet });
      expect(campaignNames(html)).toEqual([]);
      expect(visible(html)).toContain(sentence);
    }
  });

  it("restaurant sans campagne, onglet Toutes : « Aucune campagne sur les écrans de Montmartre. »", async () => {
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.terrasse));
    await as("a");
    expect(visible(await campagnes({ restaurant: ids.aMontmartre }))).toContain(
      "Aucune campagne sur les écrans de Montmartre.",
    );
  });

  it("filtre campagnes : liens ≥ 44 px, ids en clair dans l'adresse, aucun restaurant sans écran", async () => {
    await resto(f.ids.A, "Annexe vide");
    await as("a");
    const links = filterLinks(await campagnes());
    expect(links.map((l) => l.text)).toEqual(["Tous les restaurants", "Bastille", "Montmartre"]);
    for (const l of links) expect(l.cls).toContain("min-h-11");
  });
});

describe("QA T15b2 — fonctions pures", () => {
  it("hrefWith : ignore vides/null, encode les valeurs", async () => {
    const { hrefWith } = await import("@/components/restaurant-filter");
    expect(hrefWith("/campagnes", { onglet: null, restaurant: "" })).toBe("/campagnes");
    expect(hrefWith("/campagnes", { onglet: "a&b", restaurant: "x y" })).toBe("/campagnes?onglet=a%26b&restaurant=x+y");
  });

  it("pickRestaurant : seul un id exact d'une liste d'au moins deux est retenu", async () => {
    const { pickRestaurant } = await import("@/server/restaurants/filter");
    const list = [
      { id: "r1", name: "A" },
      { id: "r2", name: "B" },
    ];
    expect(pickRestaurant(list, "r1")).toEqual({ id: "r1", name: "A" });
    expect(pickRestaurant(list, ["r1"])).toBeNull();
    expect(pickRestaurant(list, undefined)).toBeNull();
    expect(pickRestaurant(list, "")).toBeNull();
    expect(pickRestaurant([list[0]!], "r1")).toBeNull();
  });

  it("groupScreensByRestaurant : écran d'un restaurant inconnu → « Autres écrans » en dernier", async () => {
    const { groupScreensByRestaurant } = await import("@/server/screens/overview");
    const card = (id: string, restaurantId: string | null) => ({ id, restaurantId }) as never;
    const groups = groupScreensByRestaurant(
      [card("s1", "r2"), card("s2", "zz"), card("s3", "r1"), card("s4", null)],
      [
        { id: "r1", name: "A" },
        { id: "r2", name: "B" },
      ],
    );
    expect(groups.map((g) => [g.restaurant?.id ?? null, g.screens.map((s) => s.id)])).toEqual([
      ["r1", ["s3"]],
      ["r2", ["s1"]],
      [null, ["s2", "s4"]],
    ]);
  });
});
