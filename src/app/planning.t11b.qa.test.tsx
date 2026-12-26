// T11b QA : cas limites de la page « Planning » (rendue côté serveur de bout
// en bout : page → garde → session better-auth → base PGlite). Même montage
// que `planning.t11b.test.tsx` : seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés ; horloge figée au jeudi 26 novembre 2026, 10:30
// à Paris (sauf mention contraire).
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
  pain: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t11b-qa-"));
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

type CampaignOver = Partial<typeof campaigns.$inferInsert>;
async function campaign(clientId: string, name: string, screenIds: string[], over: CampaignOver = {}) {
  const [row] = await f.handle.db
    .insert(campaigns)
    .values({ clientId, name, frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-11-01", mode: "replace", ...over })
    .returning();
  for (const screenId of screenIds) await f.handle.db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}
async function express(clientId: string, mediaId: string, screenIds: string[], startsAt: string, endsAt: string, over: Partial<typeof expressBroadcasts.$inferInsert> = {}) {
  const [e] = await f.handle.db
    .insert(expressBroadcasts)
    .values({ clientId, mediaId, status: "active", startsAt: new Date(startsAt), endsAt: new Date(endsAt), ...over })
    .returning();
  for (const screenId of screenIds) await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId });
  return e!.id;
}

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
  const resto = async (clientId: string, name: string) => (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.nation = await resto(f.ids.B, "Nation secrète");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 3);
  ids.four = await screen(f.ids.B, ids.nation, "Four secret", 4);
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
  ids.pain = await mk(f.ids.B, "Pain secret", 12);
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
/** Sans le script d'aide aux formulaires que React ajoute à la fin (pas du contenu de la page). */
const noScripts = (html: string) => html.replace(/<script>.*?<\/script>/g, "");
const visible = (html: string) => noScripts(html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** HTML brut (non décodé) de la page. */
async function raw(searchParams: Record<string, string | string[]> = {}): Promise<string> {
  const Page = (await import("@/app/(client)/planning/page")).default;
  try {
    return noScripts(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never)) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const planning = async (searchParams: Record<string, string | string[]> = {}) => decode(await raw(searchParams));

/** Liens d'une barre `<nav aria-label="…">` : texte, adresse, actif. */
function navLinks(html: string, label: string): { text: string; href: string; current: boolean }[] {
  const nav = new RegExp(`<nav aria-label="${label}"[^>]*>(.*?)</nav>`).exec(html)?.[1] ?? "";
  return [...nav.matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map((m) => ({
    text: m[2]!,
    href: /href="([^"]*)"/.exec(m[1]!)![1]!,
    current: m[1]!.includes('aria-current="page"'),
  }));
}
const weekNav = (html: string) => navLinks(html, "Changer de semaine");
/** Toutes les adresses des liens de la page. */
const allHrefs = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((m) => m[1]!);
/** Identifiant aléatoire de la base (`randomUUID`). */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const grid = (html: string) => /data-testid="grille-planning".*?<\/section>/.exec(html)?.[0] ?? "";
/** Blocs de la grille : style et texte pour lecteur d'écran. */
const blocks = (html: string) =>
  [...grid(html).matchAll(/<div role="listitem" data-testid="bloc-planning" data-kind="([^"]*)" data-color="([^"]*)" class="[^"]*" style="([^"]*)"><button[^>]*><span class="sr-only">([^<]*)<\/span>/g)].map(
    (m) => ({ kind: m[1]!, color: Number(m[2]!), style: m[3]!, label: m[4]! }),
  );
const listLines = (html: string) => [...html.matchAll(/<li data-testid="ligne-planning">(.*?)<\/li>/g)].map((m) => visible(m[1]!).trim());
const legendNames = (html: string) =>
  [...html.matchAll(/data-testid="entree-legende".*?<span class="[^"]*\bfont-semibold\b[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]!);
const graduations = (html: string) => [...grid(html).matchAll(/data-testid="graduation"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]!);

describe("T11b QA — ?semaine= dans l'adresse", () => {
  it.each([
    ["-0", 0],
    ["+1", 0],
    ["0x10", 0],
    ["1e3", 0],
    ["1_000", 0],
    ["١", 0], // chiffre arabe-indien : pas un entier « écrit tel quel »
    ["Infinity", 0],
    ["NaN", 0],
    ["000002", 2],
    ["-000001", -1],
    ["-0000000", 0],
    ["9999999", 0],
  ])("readWeekOffset(%j) = %j", (value, expected) => {
    expect(readWeekOffset(value)).toBe(expected);
    expect(Object.is(readWeekOffset(value), -0)).toBe(false);
  });

  it("readWeekOffset : valeurs non textuelles → 0", () => {
    for (const v of [null, 3, ["1"], ["-1", "2"], {}, true]) expect(readWeekOffset(v)).toBe(0);
  });

  it("?semaine=-0 : semaine en cours, sans « Cette semaine », liens -1 / 1 (jamais « -0 »)", async () => {
    await as("a");
    const html = await planning({ semaine: "-0" });
    expect(html).toContain("Semaine du 23 novembre 2026");
    expect(weekNav(html)).toEqual([
      { text: "← Semaine précédente", href: "/planning?semaine=-1", current: false },
      { text: "Semaine suivante →", href: "/planning?semaine=1", current: false },
    ]);
    expect(html).not.toContain("semaine=-0");
  });

  it("?semaine=000002 : liens canoniques (semaine=1, semaine=3), pas de zéros recopiés", async () => {
    await as("a");
    const html = await planning({ semaine: "000002" });
    expect(html).toContain("Semaine du 7 décembre 2026");
    expect(weekNav(html).map((l) => l.href)).toEqual(["/planning?semaine=1", "/planning", "/planning?semaine=3"]);
  });

  it.each([["+1"], ["0x10"], ["1e3"], ["%31"], ["1 "], ["<script>"]])("?semaine=%j → semaine en cours, valeur jamais recopiée", async (value) => {
    await as("a");
    const html = await planning({ semaine: value });
    expect(html).toContain("Semaine du 23 novembre 2026");
    // Témoin : les liens de semaine sont bien là (sinon la boucle ne vérifierait rien).
    expect(weekNav(html).map((l) => l.href)).toEqual(["/planning?semaine=-1", "/planning?semaine=1"]);
    for (const href of allHrefs(html)) {
      // 1. Le paramètre `semaine` de chaque lien : absent ou entier canonique, jamais la valeur reçue.
      for (const week of new URL(href, "http://localhost").searchParams.getAll("semaine")) {
        expect(week).not.toBe(value);
        expect(week).toMatch(/^-?[1-9]\d*$/);
      }
      // 2. Ailleurs dans l'adresse : jamais, une fois masqués les identifiants (UUID
      //    aléatoires, qui peuvent contenir « 1e3 » par hasard).
      const withoutIds = href.replace(UUID, "<id>");
      expect(withoutIds).not.toContain(encodeURIComponent(value));
      expect(withoutIds).not.toContain(value);
    }
    expect(html).not.toContain("<script>");
  });

  it("?semaine en tableau d'un seul élément → semaine en cours (pas d'erreur)", async () => {
    await as("a");
    expect(await planning({ semaine: ["2"] })).toContain("Semaine du 23 novembre 2026");
  });

  it("?semaine=-99999 : bloqué au 3 janvier 2000, « précédente » désactivée, « suivante » = décalage réel + 1", async () => {
    await as("a");
    const html = await planning({ semaine: "-99999" });
    expect(html).toContain("Semaine du 3 janvier 2000");
    expect(html).toMatch(/<span aria-disabled="true"[^>]*>← Semaine précédente<\/span>/);
    const links = weekNav(html);
    expect(links.map((l) => l.text)).toEqual(["Cette semaine", "Semaine suivante →"]);
    // Le décalage réel (et non -99999) : la suivante est la semaine du 10 janvier 2000.
    const next = new URL(links[1]!.href, "http://localhost").searchParams.get("semaine")!;
    expect(Number(next)).toBeGreaterThan(-2100);
    vi.setSystemTime(NOW);
    expect(await planning({ semaine: next })).toContain("Semaine du 10 janvier 2000");
  });

  it("décembre 2037 : avant-dernière semaine → « suivante » active ; dernière (28 décembre) → désactivée", async () => {
    await as("a");
    const last = await planning({ semaine: "999999" });
    const prev = new URL(weekNav(last)[0]!.href, "http://localhost").searchParams.get("semaine")!;
    const before = await planning({ semaine: prev });
    expect(before).toContain("Semaine du 21 décembre 2037");
    expect(weekNav(before).map((l) => l.text)).toEqual(["← Semaine précédente", "Cette semaine", "Semaine suivante →"]);
    const next = new URL(weekNav(before)[2]!.href, "http://localhost").searchParams.get("semaine")!;
    const atEnd = await planning({ semaine: next });
    expect(atEnd).toContain("Semaine du 28 décembre 2037");
    expect(atEnd).toMatch(/<span aria-disabled="true"[^>]*>Semaine suivante →<\/span>/);
    // Au-delà de la borne : toujours la même dernière semaine.
    expect(await planning({ semaine: String(Number(next) + 1) })).toContain("Semaine du 28 décembre 2037");
  });
});

describe("T11b QA — ?ecran= et ?restaurant= ignorés ou retenus", () => {
  it.each([
    ['"><script>alert(1)</script>'],
    ["' onmouseover='x"],
    ["Vitrine"],
    ["javascript:alert(1)"],
  ])("?ecran=%j (et ?restaurant= idem) : ignoré, jamais recopié, échappé", async (value) => {
    await as("a");
    const html = await raw({ ecran: value, restaurant: value });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("onmouseover='x");
    expect(html).not.toContain("javascript:alert");
    for (const href of allHrefs(html)) {
      expect(href).not.toContain("ecran=Vitrine");
      expect(href).not.toContain("script");
    }
    expect(navLinks(decode(html), "Filtrer par écran")[0]).toMatchObject({ text: "Tous les écrans", current: true });
  });

  it("?ecran en double (tableau) : ignoré, liens de semaine et de restaurant sans ecran=", async () => {
    await as("a");
    const html = await planning({ ecran: [ids.bar, ids.vitrine] });
    expect(navLinks(html, "Filtrer par écran")[0]).toMatchObject({ text: "Tous les écrans", current: true });
    for (const l of [...weekNav(html), ...navLinks(html, "Filtrer par restaurant")]) expect(l.href).not.toContain("ecran=");
    expect(legendNames(html)).toEqual(["Soldes d'hiver", "Menu midi"]);
  });

  it("restaurant + écran incohérents (Montmartre + Bar de Bastille) : l'écran gagne, le restaurant n'est recopié dans aucun lien", async () => {
    await as("a");
    const html = await planning({ restaurant: ids.montmartre, ecran: ids.bar, semaine: "1" });
    expect(legendNames(html)).toEqual(["Menu midi"]);
    expect(navLinks(html, "Filtrer par restaurant")[0]).toMatchObject({ text: "Tous les restaurants", current: true });
    for (const l of weekNav(html)) {
      expect(l.href).toContain(`ecran=${ids.bar}`);
      expect(l.href).not.toContain("restaurant=");
    }
    // Filtre écran : la liste complète (aucun restaurant retenu).
    expect(navLinks(html, "Filtrer par écran").map((l) => l.text)).toEqual(["Tous les écrans", "Bar", "Terrasse", "Vitrine"]);
  });

  it("restaurant + écran cohérents : « Tous les écrans » garde le restaurant ; « Tous les restaurants » efface les deux", async () => {
    await as("a");
    const html = await planning({ restaurant: ids.bastille, ecran: ids.bar });
    expect(navLinks(html, "Filtrer par écran")[0]).toEqual({ text: "Tous les écrans", href: `/planning?restaurant=${ids.bastille}`, current: false });
    expect(navLinks(html, "Filtrer par restaurant")[0]).toEqual({ text: "Tous les restaurants", href: "/planning", current: false });
    expect(navLinks(html, "Filtrer par restaurant")[1]).toMatchObject({ text: "Bastille", current: true });
  });

  it("restaurant de B dans l'adresse de A, avec un écran valide de A : écran gardé, restaurant de B absent partout", async () => {
    await as("a");
    const html = await planning({ restaurant: ids.nation, ecran: ids.vitrine });
    expect(legendNames(html)).toEqual(["Soldes d'hiver"]);
    expect(html).not.toContain(ids.nation);
    expect(html).not.toContain("Nation secrète");
  });

  it("filtre sur un écran sans rien cette semaine : message de semaine vide, filtres toujours là pour revenir", async () => {
    await as("a");
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.bar));
    const html = await planning({ ecran: ids.bar });
    expect(html).toContain("Rien de programmé cette semaine\u00a0: vos écrans passent leur contenu habituel.");
    expect(navLinks(html, "Filtrer par écran")[0]).toEqual({ text: "Tous les écrans", href: "/planning", current: false });
  });
});

describe("T11b QA — noms spéciaux, beaucoup de blocs", () => {
  it("nom de campagne avec <, &, guillemets : échappé partout (grille, liste, légende, lien Modifier)", async () => {
    await as("a");
    const nasty = `<img src=x onerror=alert(1)> & "Café" l'été`;
    await f.handle.db.update(campaigns).set({ name: nasty }).where(eq(campaigns.id, ids.midi));
    const html = await raw();
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Café&quot; l&#x27;été");
    const dec = decode(html);
    expect(legendNames(html).map(decode)).toContain(nasty);
    expect(dec).toContain(`Modifier<span class="sr-only"> la campagne ${nasty}</span>`);
    expect(dec).toContain(`${nasty}, lundi 23 novembre, de 12:00 à 14:00. Dans la rotation. Écrans\u00a0: Bar.`);
  });

  it("nom très long (300 caractères sans espace) : présent en entier, avec césure (wrap-anywhere) dans la grille et la légende", async () => {
    await as("a");
    const long = "A".repeat(300);
    await f.handle.db.update(campaigns).set({ name: long }).where(eq(campaigns.id, ids.midi));
    const html = await planning();
    expect(html).toContain(`<span aria-hidden="true" class="block font-semibold wrap-anywhere">${long}</span>`);
    expect(html).toContain(`<span class="min-w-0 font-semibold wrap-anywhere text-prune-noir">${long}</span>`);
    expect(listLines(html).some((l) => l.includes(long))).toBe(true);
  });

  it("8 campagnes simultanées : 8 colonnes distinctes de 12,5 %, couleurs 0→5 puis 0, 1 ; légende dans l'ordre de création", async () => {
    await as("a");
    await f.handle.db.delete(campaigns);
    const names: string[] = [];
    for (let i = 0; i < 8; i++) {
      names.push(`C${i}`);
      await campaign(f.ids.A, `C${i}`, [ids.vitrine], { startTime: "15:00", endTime: "16:00", createdAt: new Date(Date.UTC(2026, 10, 1, i)) });
    }
    const html = await planning();
    expect(legendNames(html)).toEqual(names);
    const monday = blocks(html).filter((b) => b.label.includes("lundi 23 novembre"));
    expect(monday).toHaveLength(8);
    expect(monday.map((b) => b.color)).toEqual([0, 1, 2, 3, 4, 5, 0, 1]);
    const lefts = monday.map((b) => /left:([^;]*)/.exec(b.style)![1]);
    expect(new Set(lefts).size).toBe(8);
    for (const b of monday) expect(b.style).toContain("width:calc(12.5% - 2px)");
    expect(lefts).toContain("calc(87.5% + 1px)");
  });
});

describe("T11b QA — diffusions express sur plusieurs jours, minuit", () => {
  it("diffusion du mardi 20:00 au jeudi 10:00 : 3 blocs (20:00 – minuit, 00:00 – minuit, 00:00 – 10:00), une seule entrée de légende, plage dès 00:00", async () => {
    await as("a");
    await f.handle.db.delete(campaigns);
    // Semaine du 30 novembre : mardi 1er décembre 20:00 → jeudi 3 décembre 10:00 (Paris = UTC+1).
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-12-01T19:00:00Z", "2026-12-03T09:00:00Z", { status: "pending" });
    const html = await planning({ semaine: "1" });
    expect(blocks(html).map((b) => b.label)).toEqual([
      "Diffusion express\u00a0: Promo café, mardi 1 décembre, de 20:00 à minuit. Diffusion express. Écrans\u00a0: Vitrine.",
      "Diffusion express\u00a0: Promo café, mercredi 2 décembre, de 00:00 à minuit. Diffusion express. Écrans\u00a0: Vitrine.",
      "Diffusion express\u00a0: Promo café, jeudi 3 décembre, de 00:00 à 10:00. Diffusion express. Écrans\u00a0: Vitrine.",
    ]);
    expect(legendNames(html)).toEqual(["Diffusion express\u00a0: Promo café"]);
    expect(graduations(html)[0]).toBe("00:00");
    expect(graduations(html)).toHaveLength(24);
    // Bloc d'une journée entière : 24 h × 3rem.
    expect(blocks(html)[1]!.style).toContain("top:0rem;height:max(72rem, 1.25rem)");
    expect(listLines(html)).toEqual([
      "20:00 – minuit · Diffusion express : Promo café · Diffusion express Écrans : Vitrine",
      "00:00 – minuit · Diffusion express : Promo café · Diffusion express Écrans : Vitrine",
      "00:00 – 10:00 · Diffusion express : Promo café · Diffusion express Écrans : Vitrine",
    ]);
    // Jamais de lien « Modifier » pour une diffusion.
    expect(html).not.toContain("Modifier");
  });

  it("diffusion à cheval sur deux semaines (dimanche 22:00 → lundi 02:00) : visible dans les deux semaines", async () => {
    await as("a");
    await f.handle.db.delete(campaigns);
    // Dimanche 6 décembre 22:00 → lundi 7 décembre 02:00 (Paris).
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-12-06T21:00:00Z", "2026-12-07T01:00:00Z", { status: "pending" });
    const w1 = await planning({ semaine: "1" });
    expect(blocks(w1).map((b) => b.label)).toEqual(["Diffusion express\u00a0: Promo café, dimanche 6 décembre, de 22:00 à minuit. Diffusion express. Écrans\u00a0: Vitrine."]);
    const w2 = await planning({ semaine: "2" });
    expect(blocks(w2).map((b) => b.label)).toEqual(["Diffusion express\u00a0: Promo café, lundi 7 décembre, de 00:00 à 02:00. Diffusion express. Écrans\u00a0: Vitrine."]);
  });

  it("diffusion express annulée (pas remplacée) : absente ; diffusion de B : absente", async () => {
    await as("a");
    await f.handle.db.delete(campaigns);
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "cancelled" });
    await express(f.ids.B, ids.pain, [ids.four], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    const html = await planning();
    expect(html).toContain("Rien de programmé cette semaine");
    expect(html).not.toContain("Pain secret");
  });
});

describe("T11b QA — ligne « maintenant »", () => {
  it("23:59 : ligne en bas de la grille (≈ 47,95rem)", async () => {
    vi.setSystemTime(new Date("2026-11-26T22:59:00Z"));
    await as("a");
    const html = await planning();
    expect(html).toMatch(/data-testid="ligne-maintenant"[^>]*style="top:47.9(5|49+\d*)rem"/);
    expect(html).toContain("Maintenant\u00a0: 23:59");
  });

  it("00:30 un lundi avec une diffusion depuis minuit : ligne visible sur lundi (plage élargie à 00:00)", async () => {
    vi.setSystemTime(new Date("2026-11-22T23:30:00Z")); // lundi 23 novembre 00:30 à Paris
    await as("a");
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-11-22T23:00:00Z", "2026-11-23T01:00:00Z");
    const html = await planning();
    expect(html).toContain("Maintenant\u00a0: 00:30");
    expect(html).toMatch(/data-testid="ligne-maintenant"[^>]*style="top:1.5rem"/);
    // Sur la colonne du lundi.
    expect(html).toMatch(/aria-label="lundi 23 novembre"[^>]*>(?:(?!role="list").)*data-testid="ligne-maintenant"/);
  });

  it("dimanche 23:30 : « aujourd'hui » = dimanche 29, une seule ligne", async () => {
    vi.setSystemTime(new Date("2026-11-29T22:30:00Z"));
    await as("a");
    const html = await planning();
    expect(html).toContain("Semaine du 23 novembre 2026");
    expect(html).toMatch(/data-testid="aujourdhui"[^>]*>dim\. 29 nov\./);
    expect(html.match(/data-testid="ligne-maintenant"/g)).toHaveLength(1);
  });
});

describe("T11b QA — changements d'heure", () => {
  it("semaine du 23 mars 2026 (passage à l'heure d'été le dimanche 29) : 18:00 – 20:00 tous les jours, aucun NaN", async () => {
    vi.setSystemTime(new Date("2026-03-25T11:00:00Z"));
    await f.handle.db.update(campaigns).set({ startDate: "2026-01-01" }).where(eq(campaigns.id, ids.soldes));
    await as("a");
    const html = await planning();
    expect(html).toContain("Semaine du 23 mars 2026");
    const soldes = blocks(html).filter((b) => b.label.startsWith("Soldes d'hiver"));
    expect(soldes).toHaveLength(7);
    for (const b of soldes) {
      expect(b.label).toContain("de 18:00 à 20:00");
      expect(b.style).toContain("top:30rem;height:max(6rem, 1.25rem)");
    }
    expect(html).not.toMatch(/NaN|undefined|Invalid/);
  });

  it("dimanche 29 mars 2026, campagne 01:30 → 04:00 (l'heure 02:00–03:00 n'existe pas) : bloc cohérent, sans NaN", async () => {
    vi.setSystemTime(new Date("2026-03-25T11:00:00Z"));
    await as("a");
    await f.handle.db.delete(campaigns);
    await campaign(f.ids.A, "Nuit", [ids.vitrine], { frequency: "once", startDate: "2026-03-29", endDate: "2026-03-29", startTime: "01:30", endTime: "04:00" });
    const html = await planning();
    const b = blocks(html);
    expect(b).toHaveLength(1);
    expect(b[0]!.label).toBe("Nuit, dimanche 29 mars, de 01:30 à 04:00. Remplace le contenu habituel. Écrans\u00a0: Vitrine.");
    expect(graduations(html)[0]).toBe("01:00");
    expect(html).not.toMatch(/NaN|undefined/);
  });

  it("dimanche 25 octobre 2026 : maintenant = 02:30 (deuxième passage, heure d'hiver) → ligne à 02:30 sur dimanche", async () => {
    vi.setSystemTime(new Date("2026-10-25T01:30:00Z")); // 02:30 CET
    await as("a");
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-10-25T00:00:00Z", "2026-10-25T02:00:00Z"); // 02:00 CEST → 03:00 CET
    const html = await planning();
    expect(html).toContain("Semaine du 19 octobre 2026");
    expect(html).toContain("Maintenant\u00a0: 02:30");
    expect(blocks(html).map((b) => b.label)).toContain(
      "Diffusion express\u00a0: Promo café, dimanche 25 octobre, de 02:00 à 03:00. Diffusion express. Écrans\u00a0: Vitrine.",
    );
  });
});

describe("T11b QA — comptes, isolation, lien « Modifier »", () => {
  it("admin dans l'espace de A : bandeau + liens « Modifier » sur les campagnes de A ; aucune trace de B", async () => {
    await asAdminIn(f.ids.A);
    const html = await planning();
    expect(html).toMatch(/Vous êtes dans l'espace de/);
    expect(html).toContain(`href="/campagnes/${ids.soldes}/modifier"`);
    expect(html).toContain(`href="/campagnes/${ids.midi}/modifier"`);
    for (const s of ["Galette secrète", "Four secret", "Nation secrète", ids.galette, ids.four]) expect(html).not.toContain(s);
  });

  it("admin dans l'espace de B, adresse avec les identifiants de A : rien de A, aucun lien vers une campagne de A", async () => {
    await asAdminIn(f.ids.B);
    const html = await planning({ ecran: ids.vitrine, restaurant: ids.bastille });
    expect(legendNames(html)).toEqual(["Galette secrète"]);
    for (const s of ["Soldes", "Menu midi", "Vitrine", "Bastille", ids.vitrine, ids.bastille, ids.soldes, ids.midi]) expect(html).not.toContain(s);
  });

  it("B ne voit jamais la campagne de A, même en semaine lointaine ou avec ?ecran= de A", async () => {
    await as("b");
    for (const q of [{}, { semaine: "1" }, { ecran: ids.terrasse }, { restaurant: ids.montmartre, ecran: ids.bar }] as Record<string, string>[]) {
      const html = await planning(q);
      expect(html).not.toContain(ids.soldes);
      expect(html).not.toContain("Soldes");
      expect(html).not.toContain("Terrasse");
    }
  });

  it("gérant de Bastille : diffusion express sur Vitrine + Terrasse → « Vitrine + 1 écran d'un autre restaurant », jamais « Terrasse » ; diffusion sur Terrasse seule → invisible", async () => {
    await f.handle.db.delete(campaigns);
    await express(f.ids.A, ids.promo, [ids.vitrine, ids.terrasse], "2026-11-27T09:00:00Z", "2026-11-27T10:00:00Z", { status: "pending" });
    const montmartreMedia = (
      await f.handle.db.insert(media).values({ clientId: f.ids.A, name: "Affiche Montmartre", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 99 }).returning()
    )[0]!.id;
    await express(f.ids.A, montmartreMedia, [ids.terrasse], "2026-11-28T09:00:00Z", "2026-11-28T10:00:00Z", { status: "pending" });
    await asGerantBastille();
    const html = await planning();
    expect(html).toContain("Diffusion express\u00a0: Promo café, vendredi 27 novembre, de 10:00 à 11:00. Diffusion express. Écrans\u00a0: Vitrine + 1 écran d'un autre restaurant.");
    expect(html).not.toContain("Terrasse");
    expect(html).not.toContain("Affiche Montmartre");
    expect(html).not.toContain(montmartreMedia);
    expect(legendNames(html)).toEqual(["Diffusion express\u00a0: Promo café"]);
  });

  it("gérant : campagne propre à Bastille → « Modifier » dans la légende ET la liste ; partagée → aucun des deux", async () => {
    await asGerantBastille();
    const html = await planning();
    const midiLinks = (html.match(new RegExp(`href="/campagnes/${ids.midi}/modifier"`, "g")) ?? []).length;
    // 1 dans la légende + 7 lignes de la liste téléphone.
    expect(midiLinks).toBe(8);
    expect(html).not.toContain(`/campagnes/${ids.soldes}/`);
    // La campagne partagée reste affichée (pas de lien, mais bien là).
    expect(legendNames(html)).toContain("Soldes d'hiver");
  });

  it("gérant : ?ecran=Terrasse seul ou ?restaurant=Montmartre seul → ignorés, aucun lien ne les contient", async () => {
    await asGerantBastille();
    for (const q of [{ ecran: ids.terrasse }, { restaurant: ids.montmartre }, { restaurant: ids.montmartre, semaine: "1" }] as Record<string, string>[]) {
      const html = await planning(q);
      expect(html).not.toContain(ids.terrasse);
      expect(html).not.toContain(ids.montmartre);
      expect(html).not.toContain("Montmartre");
    }
  });
});

describe("T11b QA — accessibilité et vocabulaire", () => {
  it("tous les liens de la page Planning (hors menu) ont min-h-11", async () => {
    await as("a");
    for (const html of [await planning({ semaine: "1" }), await planning({ semaine: "-10" })]) {
      const main = html.slice(html.indexOf("Planning</h1>"));
      const anchors = [...main.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
      expect(anchors.length).toBeGreaterThan(0);
      for (const a of anchors) expect(a).toMatch(/min-h-11/);
    }
  });

  it("aucun mot technique, y compris gérant, semaine vide et semaine avec diffusion express", async () => {
    await express(f.ids.A, ids.promo, [ids.vitrine], "2026-11-27T09:00:00Z", "2026-11-27T10:00:00Z");
    await as("a");
    const pages = [await planning(), await planning({ semaine: "-10" }), await planning({ semaine: "999999" })];
    await asGerantBastille();
    pages.push(await planning());
    // « NaN » en casse exacte et en mot entier (« Maintenant » le contient sinon).
    for (const html of pages) {
      expect(visible(html)).not.toMatch(/layout|display ?group|widget|daypart|xibo/i);
      expect(visible(html)).not.toMatch(/\b(undefined|null|NaN)\b/);
    }
  });

  it("client à un seul restaurant avec deux écrans : filtre par écran sans le mot « restaurant »", async () => {
    await f.handle.db.insert(screens).values({ clientId: f.ids.B, restaurantId: ids.nation, name: "Caisse secrète", xiboDisplayId: 5 });
    await as("b");
    const html = await planning();
    expect(navLinks(html, "Filtrer par écran").map((l) => l.text)).toEqual(["Tous les écrans", "Caisse secrète", "Four secret"]);
    expect(html.toLowerCase()).not.toContain("restaurant");
  });
});
