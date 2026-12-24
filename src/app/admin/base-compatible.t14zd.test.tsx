// T14zd : avertissement « recherche de la médiathèque » sur /admin. Vraie page
// (session better-auth → garde → base PGlite) ; seuls `next/*` sont simulés,
// et les réglages lus sont remplacés quand le test en injecte.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessDeniedError, createDataAccess } from "@/server/auth";
import { breakQueries, createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import type { DatabaseSettings } from "@/server/db/compatibility";
import { sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  settings: null as DatabaseSettings | null,
  path: "/admin",
}));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`→ ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => state.path,
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// Réglages injectés : la vraie règle, sur des valeurs choisies par le test.
vi.mock("@/server/db/compatibility", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/db/compatibility")>();
  return {
    ...original,
    checkDatabaseCompatibility: (query: Parameters<typeof original.checkDatabaseCompatibility>[0]) =>
      original.checkDatabaseCompatibility(state.settings ? async () => [{ ...state.settings }] : query),
  };
});

const TITLE = "Attention\u00a0: la recherche de la médiathèque ne marche pas bien sur ce serveur.";
let f: AuthFixture;
let adminHeaders: Headers;
let storageDir: string;
beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-base-t14zd-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  adminHeaders = await f.login("admin");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  state.headers = adminHeaders;
  state.settings = null;
  state.path = "/admin";
  vi.restoreAllMocks();
  await f.handle.db.update(users).set({ locale: "fr" });
});

async function adminPage(): Promise<string> {
  const Page = (await import("./page")).default;
  return renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
}

function warning(html: string): { text: string; alert: boolean } | null {
  const section = /<section[^>]*data-testid="base-incompatible"[\s\S]*?<\/section>/.exec(html)?.[0];
  return section ? { text: visible(section).replace(/&#x27;/g, "'"), alert: section.includes('role="alert"') } : null;
}

describe("vue d'ensemble /admin", () => {
  it("vrai PGlite : aucun avertissement", async () => {
    const html = await adminPage();
    expect(warning(html)).toBeNull();
    expect(html).not.toContain("médiathèque ne marche pas");
  });

  it("PostgreSQL 12, LATIN1, C : un avertissement en français simple, un point par problème", async () => {
    state.settings = { version: "120000", encoding: "LATIN1", ctype: "C" };
    const w = warning(await adminPage());
    expect(w?.alert).toBe(true);
    expect(w?.text).toContain(TITLE);
    expect(w?.text).toContain("Le serveur de données est en version 12\u00a0: chercher un média tombe en panne. Il faut la version 13 ou plus.");
    expect(w?.text).toContain("Les données sont enregistrées en LATIN1 et non en UTF8");
    expect(w?.text).toContain("Le réglage de langue des données (C) ne connaît pas les majuscules accentuées\u00a0: chercher « CRÈME » ne trouve pas « Crème ».");
    expect(w?.text).toContain("lire le journal du service « tevee-app »");
    // Ni jargon de la base, ni Xibo, ni code HTTP.
    expect(w?.text).not.toMatch(/postgres|base de données|xibo|\b[45]\d\d\b/i);
  });

  it.each<[DatabaseSettings, string[]]>([
    [{ version: "130000", encoding: "UTF8", ctype: "C.UTF-8" }, []],
    [{ version: "160004", encoding: "UTF8", ctype: "fr_FR.UTF-8" }, []],
    [{ version: "160004", encoding: "UTF8", ctype: "en_US.utf8" }, []],
    [{ version: "160004", encoding: "SQL_ASCII", ctype: "fr_FR.UTF-8" }, ["enregistrées en SQL_ASCII"]],
    [{ version: "160004", encoding: "UTF8", ctype: "POSIX" }, ["(POSIX) ne connaît pas"]],
    [{ version: "160004", encoding: "UTF8", ctype: "c" }, ["(c) ne connaît pas"]],
    [{ version: "pas un nombre", encoding: "", ctype: null }, ["La version du serveur de données n'a pas pu être lue", "Le format d'enregistrement des données n'a pas pu être lu", "Le réglage de langue des données n'a pas pu être lu"]],
  ])("%j : %j", async (settings, expected) => {
    state.settings = settings;
    const w = warning(await adminPage());
    if (expected.length === 0) return expect(w).toBeNull();
    expect(w?.text).toContain(TITLE);
    for (const part of expected) expect(w?.text).toContain(part);
  });

  it("en anglais quand l'admin a choisi l'anglais", async () => {
    state.settings = { version: "120000", encoding: "UTF8", ctype: "C" };
    await f.handle.db.update(users).set({ locale: "en" });
    const w = warning(await adminPage());
    expect(w?.text).toContain("Warning: media library search doesn't work properly on this server.");
    expect(w?.text).toContain("The data server runs version 12");
    expect(w?.text).toContain("The data language setting (C) doesn't handle accented capital letters");
    expect(w?.text).not.toMatch(/recherche|serveur de données/);
  });

  it("lecture en panne (vraie requête refusée) : la page s'affiche, aucun avertissement, une ligne au journal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const down = breakQueries(f.handle, (text) => text.includes("server_version_num"), "57P01");
    try {
      const html = await adminPage();
      expect(down.hits).toBe(1);
      expect(warning(html)).toBeNull();
      expect(html).toContain("Vue d&#x27;ensemble");
    } finally {
      down.repair();
    }
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((m) => /médiathèque/.test(m));
    expect(lines).toEqual([expect.stringMatching(/^Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: .*\(code 57P01\)/)]);
    expect(lines[0]).not.toContain("connexion refusée");
  });
});

describe("jamais côté commerçant", () => {
  const client = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

  it("garde : refusé à un commerçant, à un gérant et à un admin dans l'espace d'un client", async () => {
    const data = createDataAccess(f.handle.db).databaseCompatibility;
    for (const ctx of [client(), { ...client(), restaurantIds: ["un-restaurant"] }, { userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A }]) {
      await expect(data.problems(ctx)).rejects.toThrow(AccessDeniedError);
    }
    expect(await data.problems({ userId: f.ids.admin, role: "admin", clientId: null })).toEqual([]);
  });

  it("médiathèque du commerçant, et de l'admin dans son espace : aucun avertissement ; /admin renvoie vers l'espace", async () => {
    state.settings = { version: "120000", encoding: "LATIN1", ctype: "C" };
    state.path = "/mediatheque";
    const { default: Mediatheque } = await import("@/app/(client)/mediatheque/page");
    const render = async () => renderToStaticMarkup((await Mediatheque({ searchParams: Promise.resolve({}) } as never)) as ReactElement);

    state.headers = await f.login("a");
    let html = await render();
    expect(html).toContain("recherche-media");
    expect(html).not.toMatch(/base-incompatible|ne marche pas bien|serveur de données/);

    state.headers = adminHeaders;
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eqUser(f.ids.admin));
    try {
      html = await render();
      expect(html).toContain("recherche-media");
      expect(html).not.toMatch(/base-incompatible|ne marche pas bien|serveur de données/);
      state.path = "/admin";
      await expect(adminPage()).rejects.toThrow("→ /ecrans");
    } finally {
      await f.handle.db.update(sessions).set({ actingAsClientId: null }).where(eqUser(f.ids.admin));
    }
  });
});

function eqUser(userId: string) {
  return eq(sessions.userId, userId);
}
