// QA T14w : la recherche de la médiathèque par la page elle-même
// (`/mediatheque?q=…` → `listLibrary` → `cleanSearch` + `searchableText`),
// depuis que la page ne coupe plus `q`. Recherche très longue, anciens noms
// avec contrôles (insérés directement, comme avant T14t), isolation A / B et
// admin « dans l'espace » de A, `q` répété dans l'adresse.
// Même banc que recherche.t14v.qa.test.tsx (seuls next/headers,
// next/navigation et next/cache sont simulés). Contrôles et jamos en échappements.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

/** Syllabe hangûl U+AC01, composée (NFC). */
const GAK = "각";

const NOMS = {
  plat: "Plat\tdu jour.png",
  happy: "Happy\r\nhour\u0007.png",
  coreen: `${GAK.repeat(70)}.png`,
  /** Même nom chez B : A ne doit jamais le voir. */
  plat_b: "Plat\tdu jour.png",
} as const;

let f: AuthFixture;
let storageDir: string;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-recherche-t14w-qa-"));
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
  await db.insert(media).values({ ...base, clientId: f.ids.A, name: NOMS.plat });
  await db.insert(media).values({ ...base, clientId: f.ids.A, name: NOMS.happy });
  await db.insert(media).values({ ...base, clientId: f.ids.A, name: NOMS.coreen });
  await db.insert(media).values({ ...base, clientId: f.ids.B, name: NOMS.plat_b });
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

async function page(q: string | string[]): Promise<string> {
  const { default: MediathequePage } = await import("./page");
  try {
    const result = await MediathequePage({ searchParams: Promise.resolve({ q }) } as never);
    return renderToStaticMarkup(result as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

/** Noms des cartes affichées (texte des titres, entités décodées, contrôles retirés par le rendu exclus). */
function shown(html: string): string[] {
  return [...html.matchAll(/<h2 class="[^"]*">([^<]*)<\/h2>/g)].map((m) => m[1]!.replace(/&#x27;/g, "'")).sort();
}
const vu = (nom: string) => nom;

describe("QA T14w page — anciens noms avec contrôles", () => {
  it("client A : « plat du jour » trouve « Plat⇥du jour », jamais celui de B", async () => {
    await as("a");
    expect(shown(await page("plat du jour"))).toEqual([vu(NOMS.plat)]);
  });

  it("client B : même recherche, ne voit que son propre média", async () => {
    await as("b");
    expect(shown(await page("PLAT DU JOUR"))).toEqual([vu(NOMS.plat_b)]);
  });

  it("admin dans l'espace de A : « Happy hour.png » trouve le nom avec CRLF et cloche, seulement chez A", async () => {
    await asAdminIn(f.ids.A);
    expect(shown(await page("Happy hour.png"))).toEqual([vu(NOMS.happy)]);
    expect(shown(await page("Plat du jour"))).toEqual([vu(NOMS.plat)]);
  });
});

describe("QA T14w page — recherche très longue", () => {
  it("20 000 invisibles et contrôles avant « Plat du jour » : trouvé, sans erreur ni lenteur", async () => {
    await as("a");
    const q = `${"​\u0001\r\n⁠".repeat(5_000)}Plat du jour`;
    const debut = performance.now();
    const html = await page(q);
    expect(performance.now() - debut).toBeLessThan(5000);
    expect(shown(html)).toEqual([vu(NOMS.plat)]);
  });

  it("q de 50 000 lettres : pas d'erreur, aucun média, message « aucun média »", async () => {
    await as("a");
    const html = await page("z".repeat(50_000));
    expect(shown(html)).toEqual([]);
    expect(html).toContain("Aucun média ne correspond");
  });

  it("q répété dans l'adresse (tableau) : ignoré, liste complète de A seulement", async () => {
    await as("a");
    const html = await page(["Plat", "Happy"]);
    expect(shown(html)).toEqual([NOMS.coreen, NOMS.happy, NOMS.plat].map(vu).sort());
  });

  // Non bloquant (régression d'affichage de T14w) : la page ne coupe plus `q`
  // et le message « Aucun média ne correspond à « … » » reprend la recherche
  // telle quelle (`search.trim()`), sans borne. Avant T14w elle était coupée
  // à 200 ; la taille reste bornée par l'adresse (en-têtes de Node), mais le
  // message peut afficher des milliers de caractères. Attendu : le message
  // reprend au plus la recherche réellement utilisée (MAX_SEARCH_LENGTH = 100).
  it.fails("message « aucun média » : la recherche affichée est bornée (au plus 100 caractères)", async () => {
    await as("a");
    const html = await page("z".repeat(5_000));
    const message = /Aucun média ne correspond à « ([^»]*) »/.exec(html);
    expect(message).not.toBeNull();
    expect(Array.from(message![1]!).length).toBeLessThanOrEqual(100);
  });

  // Non bloquant (antérieur à T14w, même parcours que le test T14v corrigé) :
  // le champ de recherche a `maxLength={100}`, que le navigateur compte en
  // unités UTF-16 et applique AU COLLAGE (Chrome coupe à 100 unités, sans
  // séparer une paire de substitution, mais en séparant les jamos d'une
  // syllabe ou une lettre de son accent). Le nom hangûl de 70 syllabes collé
  // en jamos (214 unités) arrive donc coupé à 100 unités dans `q` :
  // 33 syllabes + un jamo isolé, qui ne correspond plus au nom. `cleanSearch`
  // ne peut pas réparer une coupe faite avant lui. Attendu : nom trouvé
  // (par ex. un maxLength plus large, `cleanSearch` bornant déjà la recherche).
  it.fails("nom hangûl collé en jamos dans le champ (coupé par maxLength comme le ferait le navigateur) : retrouvé", async () => {
    await as("a");
    const vide = await page("");
    const maxLength = Number(/id="recherche-media"[^>]*maxLength="(\d+)"/i.exec(vide)?.[1] ?? Infinity);
    const colle = NOMS.coreen.normalize("NFD");
    let fin = Math.min(maxLength, colle.length);
    if (fin < colle.length && /[\ud800-\udbff]/.test(colle[fin - 1]!)) fin -= 1;
    const html = await page(colle.slice(0, fin));
    expect(shown(html)).toEqual([NOMS.coreen]);
  });
});
