// T14x : la page /mediatheque réaffiche la recherche nettoyée (celle qui
// filtre réellement), dans le champ et dans le message « aucun média », et
// la borne du champ ne coupe plus une recherche collée en forme décomposée.
// Même banc que recherche.t14w.qa.test.tsx (seuls next/headers,
// next/navigation et next/cache sont simulés).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { cleanSearch, MAX_SEARCH_LENGTH } from "@/server/auth";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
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

/** Nom de A plus long que la recherche gardée : trouvé par ses 100 premiers caractères. */
const LONG_A = `${"é".repeat(MAX_SEARCH_LENGTH)}.png`;

let f: AuthFixture;
let storageDir: string;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-recherche-t14x-"));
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
  await db.insert(media).values({ ...base, clientId: f.ids.A, name: LONG_A });
  await db.insert(media).values({ ...base, clientId: f.ids.A, name: "Menu du midi.png" });
});

async function page(q: string): Promise<string> {
  const { default: MediathequePage } = await import("./page");
  const result = await MediathequePage({ searchParams: Promise.resolve({ q }) } as never);
  return renderToStaticMarkup(result as ReactElement);
}

function shown(html: string): string[] {
  return [...html.matchAll(/<h2 class="[^"]*">([^<]*)<\/h2>/g)].map((m) => m[1]!).sort();
}
function fieldValue(html: string): string | undefined {
  const input = /<input[^>]*id="recherche-media"[^>]*>/.exec(html)?.[0];
  return input === undefined ? undefined : (/ value="([^"]*)"/.exec(input)?.[1] ?? "");
}
function noMatch(html: string): string | undefined {
  return /Aucun média ne correspond à « ([^»]*) »/.exec(html)?.[1];
}

describe("T14x — recherche affichée = recherche qui filtre", () => {
  it("recherche décomposée, longue, avec invisibles : champ = `cleanSearch`, et le média trouvé est celui de cette recherche", async () => {
    state.headers = await f.login("a");
    // 150 « é » collés en forme décomposée (Mac), précédés d'invisibles.
    const q = `​\u0001  ${"é".repeat(150).normalize("NFD")}  `;
    const html = await page(q);
    const affichee = cleanSearch(q);
    expect(affichee).toBe("é".repeat(MAX_SEARCH_LENGTH));
    expect(fieldValue(html)).toBe(affichee);
    expect(shown(html)).toEqual([LONG_A]);
  });

  it("aucun résultat : message et champ reprennent la même recherche nettoyée, jamais `q` brut", async () => {
    state.headers = await f.login("a");
    const q = ` Zz‍z${"y".repeat(500)}\t`;
    const html = await page(q);
    const affichee = cleanSearch(q);
    expect(Array.from(affichee)).toHaveLength(MAX_SEARCH_LENGTH);
    expect(shown(html)).toEqual([]);
    expect(noMatch(html)).toBe(affichee);
    expect(fieldValue(html)).toBe(affichee);
  });

  it("recherche faite seulement d'invisibles : liste complète, ni message « aucun média » ni « Voir tous les médias »", async () => {
    state.headers = await f.login("a");
    const html = await page("​⁠\u0001");
    expect(shown(html)).toEqual([LONG_A, "Menu du midi.png"].sort());
    expect(noMatch(html)).toBeUndefined();
    expect(fieldValue(html)).toBe("");
    expect(html).not.toContain("Voir tous les médias");
  });

  it("client B, même recherche : ne voit jamais les médias de A ; le message reprend sa recherche nettoyée", async () => {
    state.headers = await f.login("b");
    const q = `${"é".repeat(150).normalize("NFD")}`;
    const html = await page(q);
    expect(shown(html)).toEqual([]);
    expect(noMatch(html)).toBe("é".repeat(MAX_SEARCH_LENGTH));
    expect(html).not.toContain("Menu du midi");
  });
});

describe("T14x — borne du champ de recherche", () => {
  it("assez large pour toute recherche de MAX_SEARCH_LENGTH caractères collée en forme décomposée, et bornée", async () => {
    state.headers = await f.login("a");
    const html = await page("");
    const maxLength = Number(/id="recherche-media"[^>]*maxLength="(\d+)"/i.exec(html)?.[1]);
    expect(Number.isInteger(maxLength)).toBe(true);
    // Plus longue forme décomposée d'un caractère en forme composée, en unités UTF-16.
    let pire = 0;
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const c = String.fromCodePoint(code);
      if (c.normalize("NFC") === c) pire = Math.max(pire, c.normalize("NFD").length);
    }
    expect(maxLength).toBeGreaterThanOrEqual(pire * MAX_SEARCH_LENGTH);
    // Encodée dans l'adresse (au plus 9 caractères par unité UTF-16), loin des 16 Ko d'en-têtes de Node.
    expect(maxLength * 9).toBeLessThan(12 * 1024);
  });
});

describe("T14x — `cleanSearch` appliqué deux fois donne la même recherche", () => {
  it("la garde, qui renettoie la recherche de la page, cherche exactement ce qui est affiché", () => {
    const cas = [
      "각".repeat(150).normalize("NFD"),
      `${"x".repeat(MAX_SEARCH_LENGTH - 1)}q́̂.png`,
      `${"x".repeat(MAX_SEARCH_LENGTH - 1)}\u{1F1EB}\u{1F1F7}`,
      `${"x".repeat(MAX_SEARCH_LENGTH - 1)}   fin`,
      "\u0000\t  Plat  du‍ jour 　",
      "\ud800 moitié",
    ];
    for (const q of cas) {
      const une = cleanSearch(q);
      expect(cleanSearch(une), JSON.stringify(q)).toBe(une);
    }
  });
});
