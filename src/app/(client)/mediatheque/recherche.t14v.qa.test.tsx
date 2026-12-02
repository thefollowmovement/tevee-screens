// QA T14v : parcours « je colle un nom dans la recherche de la médiathèque »
// par la page elle-même (`/mediatheque?q=…` \u2192 coupe de `q` dans la page \u2192
// `listLibrary` \u2192 `cleanSearch` + `searchableText`). Noms en forme
// décomposée (NFD, nom de fichier copié depuis le Finder d'un Mac) contre
// noms gardés en forme composée (NFC), isolation A/B et admin « dans l'espace ».
// Même banc que mediatheque.qa.test.tsx (seuls next/headers, next/navigation
// et next/cache sont simulés). Accents combinants et jamos en échappements.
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

const AIGU = "\u0301";
const GRAVE = "\u0300";
/** Syllabe hangûl U+AC01 : en jamos séparés (NFD, 3 points de code) et composée (NFC). */
const GAK_NFD = "\u1100\u1161\u11a8";
/** Longueur maximale d'une recherche (`MAX_SEARCH_LENGTH`, dépôt de la garde, non importable ici). */
const MAX_SEARCH_LENGTH = 100;
const GAK = "\uac01";

const NOMS = {
  creme: "Café crème.png",
  /** 70 syllabes hangûl (NFC) : 210 points de code en NFD, 70 en NFC. */
  coreen: `${GAK.repeat(70)}.png`,
  /** Même nom pour B : la recherche de A ne doit jamais le montrer. */
  creme_b: "Café crème.png",
} as const;

let f: AuthFixture;
let storageDir: string;
const ids = { creme: "", coreen: "", creme_b: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-recherche-t14v-qa-"));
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
  const [creme] = await db.insert(media).values({ ...base, clientId: f.ids.A, name: NOMS.creme }).returning();
  const [coreen] = await db.insert(media).values({ ...base, clientId: f.ids.A, name: NOMS.coreen }).returning();
  const [cremeB] = await db.insert(media).values({ ...base, clientId: f.ids.B, name: NOMS.creme_b }).returning();
  Object.assign(ids, { creme: creme!.id, coreen: coreen!.id, creme_b: cremeB!.id });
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

async function page(q: string): Promise<string> {
  const { default: MediathequePage } = await import("./page");
  try {
    const result = await MediathequePage({ searchParams: Promise.resolve({ q }) } as never);
    return renderToStaticMarkup(result as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `\u2192 ${error.url}`;
    throw error;
  }
}

/** Noms des cartes affichées (texte des titres, entités décodées). */
function shown(html: string): string[] {
  return [...html.matchAll(/<h2 class="[^"]*">([^<]*)<\/h2>/g)].map((m) => m[1]!.replace(/&#x27;/g, "'")).sort();
}

describe("QA T14v page — nom collé en forme décomposée", () => {
  it("client A : « Cafe + accent cre + accent » (NFD) trouve « Café crème », jamais celui de B", async () => {
    await as("a");
    const html = await page(`Cafe${AIGU} cre${GRAVE}me`);
    expect(shown(html)).toEqual([NOMS.creme]);
  });

  it("client B : même recherche, ne voit que son propre média", async () => {
    await as("b");
    const html = await page(`CAFE${AIGU} CRE${GRAVE}ME`);
    expect(shown(html)).toEqual([NOMS.creme_b]);
  });

  it("admin dans l'espace de A : même recherche, ne voit que le média de A", async () => {
    await asAdminIn(f.ids.A);
    const html = await page(`Cafe${AIGU}\u00a0cre${GRAVE}me`);
    expect(shown(html)).toEqual([NOMS.creme]);
  });

  it("recherche faite seulement d'espaces exotiques et d'invisibles : liste complète du client, sans « aucun média »", async () => {
    await as("a");
    const html = await page("\u3000\u200b\u2028\u2029\u00a0\u202f\ufeff");
    expect(shown(html)).toEqual([NOMS.coreen, NOMS.creme].sort());
    expect(html).not.toContain("Aucun média ne correspond");
  });

  // DÉFAUT NON BLOQUANT (pré-existant : la coupe est dans page.tsx, hors du
  // diff de T14v ; touche surtout le coréen, ou un nom très chargé en emojis
  // composés, collé en NFD et plus long que 200 unités UTF-16). Attendu : la
  // coupe de la page ne sépare jamais une lettre de ses accents ou jamos
  // (couper après la mise en forme, ou laisser `cleanSearch` couper seul).
  it.fails("nom hangûl de 70 syllabes collé en jamos (NFD, 214 caractères) : retrouvé", async () => {
    // Le nom (74 points de code en NFC) est sous la longueur maximale de
    // recherche : `cleanSearch` le garderait entier. Mais la page coupe `q` à
    // 200 unités UTF-16 AVANT la mise en forme NFC : la coupe tombe au milieu
    // de la 67e syllabe (deux jamos sur trois), recomposée en U+AC00 au lieu
    // de U+AC01, et le nom n'est plus trouvé.
    await as("a");
    const colle = NOMS.coreen.normalize("NFD");
    expect(colle).toBe(`${GAK_NFD.repeat(70)}.png`);
    expect(colle.length).toBe(214);
    expect(Array.from(colle.normalize("NFC")).length).toBeLessThanOrEqual(MAX_SEARCH_LENGTH);
    const html = await page(colle);
    expect(shown(html)).toEqual([NOMS.coreen]);
  });
});
