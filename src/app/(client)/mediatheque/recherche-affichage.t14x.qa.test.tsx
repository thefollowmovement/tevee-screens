// QA T14x : la page /mediatheque réaffiche la recherche nettoyée
// (`cleanSearch`), dans le champ et dans le message « Aucun média ne
// correspond à … », et c'est exactement celle qui filtre. Cas limites :
// `q` répété dans l'adresse, `q` de 16 Ko, emoji composés et drapeaux coupés
// à 100, recherche faite seulement d'espaces ou d'invisibles, balises HTML et
// guillemets (échappement), motifs de remplacement, admin dans l'espace d'un
// client (isolation), autres paramètres de l'adresse.
// Même banc que recherche.t14w.qa.test.tsx (seuls next/headers,
// next/navigation et next/cache sont simulés). Caractères spéciaux en
// échappements.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanSearch, MAX_SEARCH_LENGTH } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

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
  usePathname: () => "/mediatheque",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Famille (homme, ZWJ, femme, ZWJ, fille). */
const FAMILLE = "\u{1F468}‍\u{1F469}‍\u{1F467}";
/** Drapeau français (deux indicateurs régionaux). */
const FR = "\u{1F1EB}\u{1F1F7}";
/** Pouce levé, teinte de peau moyenne. */
const POUCE = "\u{1F44D}\u{1F3FD}";

const NOMS = {
  famille: `Promo ${FAMILLE} dimanche.png`,
  drapeau: `${"x".repeat(MAX_SEARCH_LENGTH - 1)}${FR} fête.png`,
  pouce: `Merci ${POUCE}.png`,
  balise: "<b>Menu</b> & \"carte\".png",
  menu: "Menu du midi.png",
  /** Chez B seulement : A ne doit jamais le voir. */
  secret_b: `Promo ${FAMILLE} secret B.png`,
} as const;

let f: AuthFixture;
let storageDir: string;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-recherche-t14x-qa-"));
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
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  const base = { type: "image" as const, sizeBytes: 1, mimeType: "image/png" };
  for (const [cle, nom] of Object.entries(NOMS)) {
    await db.insert(media).values({ ...base, clientId: cle.endsWith("_b") ? f.ids.B : f.ids.A, name: nom });
  }
});

async function as(who: "admin" | "a" | "b") {
  state.headers = await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

async function page(searchParams: Record<string, string | string[] | undefined>): Promise<string> {
  const { default: MediathequePage } = await import("./page");
  try {
    const result = await MediathequePage({ searchParams: Promise.resolve(searchParams) } as never);
    return renderToStaticMarkup(result as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

/** Entités HTML produites par React → texte. */
function decode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}
function shown(html: string): string[] {
  return [...html.matchAll(/<h2 class="[^"]*">([^<]*)<\/h2>/g)].map((m) => decode(m[1]!)).sort();
}
function fieldValue(html: string): string | undefined {
  const input = /<input[^>]*id="recherche-media"[^>]*>/.exec(html)?.[0];
  return input === undefined ? undefined : decode(/ value="([^"]*)"/.exec(input)?.[1] ?? "");
}
function noMatch(html: string): string | undefined {
  const m = /Aucun média ne correspond à « (.*?) »\.?<\/p>/.exec(html)?.[1];
  return m === undefined ? undefined : decode(m);
}
const TOUS_A = [NOMS.famille, NOMS.drapeau, NOMS.pouce, NOMS.balise, NOMS.menu].sort();

describe("QA T14x — `q` répété ou absent dans l'adresse", () => {
  it("`q` répété (tableau) : liste complète, champ vide, ni message ni « Voir tous les médias »", async () => {
    await as("a");
    const html = await page({ q: ["Menu", "Promo"] });
    expect(shown(html)).toEqual(TOUS_A);
    expect(fieldValue(html)).toBe("");
    expect(noMatch(html)).toBeUndefined();
    expect(html).not.toContain("Voir tous les médias");
    expect(html).toContain("5 médias");
    expect(html).not.toContain("trouvé");
  });

  it("autres paramètres de l'adresse sans `q` : ignorés, liste complète", async () => {
    await as("a");
    const html = await page({ page: "2", tri: "nom", search: "Menu" });
    expect(shown(html)).toEqual(TOUS_A);
    expect(fieldValue(html)).toBe("");
  });

  it("autres paramètres à côté de `q` : la recherche reste appliquée et réaffichée", async () => {
    await as("a");
    const html = await page({ q: "  menu   du  ", page: "2" });
    expect(shown(html)).toEqual([NOMS.menu]);
    expect(fieldValue(html)).toBe("menu du");
    expect(html).toContain("1 média trouvé");
    expect(html).toContain("Voir tous les médias");
  });
});

describe("QA T14x — `q` énorme", () => {
  it("`q` de 16 Ko : champ et message bornés à MAX_SEARCH_LENGTH caractères, égaux à `cleanSearch`, sans lenteur", async () => {
    await as("a");
    const q = "z".repeat(16 * 1024);
    const debut = performance.now();
    const html = await page({ q });
    expect(performance.now() - debut).toBeLessThan(5000);
    const attendu = "z".repeat(MAX_SEARCH_LENGTH);
    expect(cleanSearch(q)).toBe(attendu);
    expect(fieldValue(html)).toBe(attendu);
    expect(noMatch(html)).toBe(attendu);
    // Le `q` brut n'est jamais réaffiché.
    expect(html).not.toContain("z".repeat(MAX_SEARCH_LENGTH + 1));
  });

  it("`q` de 16 Ko d'emoji : coupé à MAX_SEARCH_LENGTH points de code, jamais au milieu d'un emoji (pas de moitié)", async () => {
    await as("a");
    const q = POUCE.repeat(4 * 1024);
    const html = await page({ q });
    const attendu = cleanSearch(q);
    expect(Array.from(attendu)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(attendu).toBe(POUCE.repeat(MAX_SEARCH_LENGTH / 2));
    expect(fieldValue(html)).toBe(attendu);
    expect(noMatch(html)).toBe(attendu);
    expect(attendu).not.toMatch(/\p{Cs}/u);
  });
});

describe("QA T14x — emoji composés et drapeaux", () => {
  it("famille avec liants (ZWJ) : trouve le nom, champ = recherche sans liants (celle qui filtre)", async () => {
    await as("a");
    const html = await page({ q: FAMILLE });
    expect(shown(html)).toEqual([NOMS.famille]);
    expect(fieldValue(html)).toBe(cleanSearch(FAMILLE));
    expect(fieldValue(html)).toBe("\u{1F468}\u{1F469}\u{1F467}");
  });

  it("le champ réaffiché, renvoyé tel quel (deuxième clic sur « Rechercher »), donne la même liste et le même champ", async () => {
    await as("a");
    for (const q of [FAMILLE, ` ${POUCE} `, `${"x".repeat(MAX_SEARCH_LENGTH - 1)}${FR} fête`, "<b>Menu</b>"]) {
      const premier = await page({ q });
      const second = await page({ q: fieldValue(premier)! });
      expect(shown(second), JSON.stringify(q)).toEqual(shown(premier));
      expect(fieldValue(second), JSON.stringify(q)).toBe(fieldValue(premier));
    }
  });

  it("drapeau coupé à la 100e position : champ = moitié de drapeau, le nom qui contient le drapeau entier est trouvé", async () => {
    await as("a");
    const q = `${"x".repeat(MAX_SEARCH_LENGTH - 1)}${FR} fête`;
    const html = await page({ q });
    const attendu = cleanSearch(q);
    expect(attendu).toBe(`${"x".repeat(MAX_SEARCH_LENGTH - 1)}\u{1F1EB}`);
    expect(fieldValue(html)).toBe(attendu);
    expect(shown(html)).toEqual([NOMS.drapeau]);
  });

  it("teinte de peau coupée à la 100e position : le nom avec l'emoji entier reste trouvé", async () => {
    await as("a");
    const nom = `${"y".repeat(MAX_SEARCH_LENGTH - 1)}${POUCE}.png`;
    await f.handle.db
      .insert(media)
      .values({ type: "image", sizeBytes: 1, mimeType: "image/png", clientId: f.ids.A, name: nom });
    const html = await page({ q: nom });
    expect(fieldValue(html)).toBe(`${"y".repeat(MAX_SEARCH_LENGTH - 1)}\u{1F44D}`);
    expect(shown(html)).toEqual([nom]);
  });
});

describe("QA T14x — recherche vide une fois nettoyée", () => {
  it.each([
    ["espaces insécables et idéographiques", "  　  "],
    ["liants et marques de sens", "‍‌‎‏⁠﻿"],
    ["contrôles et sauts de ligne", "\t\r\n\u0000\u0085  "],
    ["moitiés d'emoji isolées", "\ud83d \udc00\ud83d"],
  ])("%s : liste complète, champ vide, compteur sans « trouvé », pas de « Voir tous les médias »", async (_cas, q) => {
    await as("a");
    expect(cleanSearch(q)).toBe("");
    const html = await page({ q });
    expect(shown(html)).toEqual(TOUS_A);
    expect(fieldValue(html)).toBe("");
    expect(noMatch(html)).toBeUndefined();
    expect(html).toContain("5 médias");
    expect(html).not.toContain("trouvé");
    expect(html).not.toContain("Voir tous les médias");
  });
});

describe("QA T14x — balises HTML et caractères spéciaux (échappement)", () => {
  it("balise <script> sans résultat : message et champ échappés, jamais de balise injectée", async () => {
    await as("a");
    const q = `<script>alert("x")</script><img src=x onerror=alert(1)>`;
    const html = await page({ q });
    // Seul <script> de la page : celui que React ajoute lui-même pour les formulaires.
    expect(html.match(/<script>/g) ?? []).toHaveLength(1);
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(noMatch(html)).toBe(cleanSearch(q));
    expect(fieldValue(html)).toBe(cleanSearch(q));
  });

  it("guillemets dans la recherche : l'attribut value du champ n'est pas cassé", async () => {
    await as("a");
    const q = `" autofocus onfocus="alert(1)`;
    const html = await page({ q });
    const input = /<input[^>]*id="recherche-media"[^>]*>/.exec(html)![0];
    // Attributs réels de la balise (le contenu de value est échappé, donc entre guillemets).
    const attributs = [...input.matchAll(/\s([A-Za-z-]+)(?:="[^"]*")?/g)].map((m) => m[1]!.toLowerCase());
    expect(attributs).not.toContain("onfocus");
    expect(attributs).not.toContain("autofocus");
    expect(fieldValue(html)).toBe(q.trim());
  });

  it("balises dans le nom : « <b>Menu</b> » trouve le nom, affiché en texte", async () => {
    await as("a");
    const html = await page({ q: "<b>menu</b> & \"CARTE\"" });
    expect(shown(html)).toEqual([NOMS.balise]);
    expect(html).not.toContain("<b>Menu</b>");
  });

  it("motifs de remplacement et accolades ({search}, $&, $1) : réaffichés tels quels dans le message", async () => {
    await as("a");
    for (const q of ["{search}", "$& $1 $$", "{count} médias"]) {
      const html = await page({ q });
      expect(noMatch(html), q).toBe(q);
      expect(fieldValue(html), q).toBe(q);
    }
  });
});

describe("QA T14x — affiché = cherché (échantillon varié)", () => {
  it("pour chaque recherche, le champ et le message valent `cleanSearch(q)`, et la liste est celle de `cleanSearch(q)`", async () => {
    await as("a");
    const cas = [
      "ẹ́".repeat(60),
      "각".repeat(120),
      `​${"à̕".repeat(50)}`,
      `${"x".repeat(MAX_SEARCH_LENGTH - 1)}q́̂`,
      `${"x".repeat(MAX_SEARCH_LENGTH - 1)}   fin`,
      `Menu  du‍ midi`,
      "\u{1D15E}".repeat(120),
    ];
    for (const q of cas) {
      const html = await page({ q });
      const attendu = cleanSearch(q);
      expect(fieldValue(html), JSON.stringify(q)).toBe(attendu);
      expect(cleanSearch(attendu), JSON.stringify(q)).toBe(attendu);
      // La même recherche envoyée nettoyée donne exactement la même page.
      expect(await page({ q: attendu }), JSON.stringify(q)).toBe(html);
      if (shown(html).length === 0) expect(noMatch(html), JSON.stringify(q)).toBe(attendu);
    }
  });
});

describe("QA T14x — isolation des clients", () => {
  it("client A : « Promo » + famille ne trouve que son propre média, jamais celui de B", async () => {
    await as("a");
    const html = await page({ q: `promo ${FAMILLE}` });
    expect(shown(html)).toEqual([NOMS.famille]);
    expect(html).not.toContain("secret B");
  });

  it("client A : recherche « secret B » → aucun média, message = recherche nettoyée, aucun nom de B", async () => {
    await as("a");
    const html = await page({ q: "  secret  B‍ " });
    expect(shown(html)).toEqual([]);
    expect(noMatch(html)).toBe("secret B");
    expect(html).not.toContain("Promo");
  });

  it("admin dans l'espace de A : mêmes résultats que A, jamais le média de B ; champ = recherche nettoyée", async () => {
    await asAdminIn(f.ids.A);
    const html = await page({ q: `​PROMO  ${FAMILLE}` });
    expect(shown(html)).toEqual([NOMS.famille]);
    expect(fieldValue(html)).toBe(cleanSearch(`PROMO ${FAMILLE}`));
    expect(html).not.toContain("secret B");
    const vide = await page({ q: "secret B" });
    expect(shown(vide)).toEqual([]);
    expect(noMatch(vide)).toBe("secret B");
  });

  it("admin dans l'espace de B : ne trouve que le média de B", async () => {
    await asAdminIn(f.ids.B);
    const html = await page({ q: "promo" });
    expect(shown(html)).toEqual([NOMS.secret_b]);
  });

  it("admin hors de tout espace client : renvoyé vers l'administration, aucune recherche affichée", async () => {
    await as("admin");
    expect(await page({ q: "Promo" })).toBe("→ /admin");
  });

  it("personne non connectée : aucune liste", async () => {
    const html = await page({ q: "Promo" });
    expect(html.startsWith("→ ")).toBe(true);
    expect(html).not.toContain("Promo");
  });
});

describe("QA T14x — borne du champ", () => {
  it("maxLength = 1 000 unités UTF-16 (10 × MAX_SEARCH_LENGTH)", async () => {
    await as("a");
    const html = await page({});
    expect(/id="recherche-media"[^>]*maxLength="(\d+)"/i.exec(html)?.[1]).toBe(String(10 * MAX_SEARCH_LENGTH));
  });

  it("100 syllabes coréennes collées en jamos (300 unités) passent la borne et donnent 100 syllabes", () => {
    const colle = "각".repeat(MAX_SEARCH_LENGTH).normalize("NFD");
    expect(colle.length).toBe(3 * MAX_SEARCH_LENGTH);
    expect(colle.length).toBeLessThanOrEqual(10 * MAX_SEARCH_LENGTH);
    expect(cleanSearch(colle.slice(0, 10 * MAX_SEARCH_LENGTH))).toBe("각".repeat(MAX_SEARCH_LENGTH));
  });

  it("même coupée par le navigateur à 1 000 unités, une recherche reste un début de la recherche entière", () => {
    // Collage plus long que la borne (drapeaux d'Écosse : 14 unités, 1 caractère une fois nettoyé).
    const ecosse = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";
    const colle = ecosse.repeat(MAX_SEARCH_LENGTH);
    const coupe = colle.slice(0, 10 * MAX_SEARCH_LENGTH);
    expect(cleanSearch(colle).startsWith(cleanSearch(coupe))).toBe(true);
  });
});
