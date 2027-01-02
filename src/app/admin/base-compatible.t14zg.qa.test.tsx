// T14zg (QA) : encadré /admin pour une base au fournisseur `builtin`. Vraie
// page (session better-auth → garde → PGlite), réglages injectés comme dans
// les tests T14zd. Vérifie : phrase builtin en français et en anglais (aucun
// français dans la page anglaise), libc inchangé, ICU jamais signalé, et
// aucun texte de l'avertissement chez un commerçant ni dans l'espace d'un
// client ouvert par l'admin.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import type { DatabaseSettings } from "@/server/db/compatibility";
import { sessions, users } from "@/server/db/schema";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";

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
vi.mock("@/server/db/compatibility", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/db/compatibility")>();
  return {
    ...original,
    checkDatabaseCompatibility: (query: Parameters<typeof original.checkDatabaseCompatibility>[0]) =>
      original.checkDatabaseCompatibility(state.settings ? async () => [{ ...state.settings }] : query),
  };
});

const FR_C = "Le réglage de langue des données (C) ne connaît pas les majuscules accentuées\u00a0: chercher « CRÈME » ne trouve pas « Crème ».";
const FR_ILLISIBLE_BUILTIN = "Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C, chercher « CRÈME » ne trouve pas « Crème ».";
const FR_ILLISIBLE_LIBC = "Le réglage de langue des données n'a pas pu être lu\u00a0: s'il vaut C ou POSIX, chercher « CRÈME » ne trouve pas « Crème ».";
const EN_ILLISIBLE_BUILTIN =
  "The data language setting couldn't be read: if it is C, a search typed in accented capitals misses the same name in lowercase.";
const EN_ILLISIBLE_LIBC =
  "The data language setting couldn't be read: if it is C or POSIX, a search typed in accented capitals misses the same name in lowercase.";
/** Mots de l'encadré français qui ne doivent jamais apparaître en anglais. */
const FRANCAIS = /réglage|données|chercher|majuscules|n'a pas|vaut|serveur|journal|À faire|Attention\u00a0:|recherche|médiathèque|Crème|CRÈME|[éèêàçù]/;
/** Tout le texte que l'avertissement peut montrer (les deux langues). */
const TEXTES_AVERTISSEMENT = /base-incompatible|ne marche pas bien|serveur de données|réglage de langue|data language setting|accented capital|majuscules accentuées|tevee-app/;
const JARGON = /postgres|lc_ctype|datctype|datlocale|builtin|locale-provider|server_version|server_encoding|pg_database|createdb|SHOW |SELECT|template0|\bsql\b|xibo|base de données/i;

let f: AuthFixture;
let adminHeaders: Headers;
let storageDir: string;
beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-base-t14zg-qa-"));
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
  await f.handle.db.update(users).set({ locale: "fr" });
});

async function adminPage(): Promise<string> {
  const Page = (await import("./page")).default;
  return renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
}
const section = (html: string): string | null => {
  const s = /<section[^>]*data-testid="base-incompatible"[\s\S]*?<\/section>/.exec(html)?.[0];
  return s ? visible(s).replace(/&#x27;/g, "'") : null;
};
const builtin = (locale: unknown, more: Partial<DatabaseSettings> = {}): DatabaseSettings => ({
  version: "170002",
  encoding: "UTF8",
  ctype: "C",
  provider: "b",
  locale,
  ...more,
});

describe("dictionnaires", () => {
  it("la nouvelle clé existe en français et en anglais, textes différents, anglais sans français", () => {
    expect(adminFr["admin.database.uppercaseUnknownBuiltin"]).toBe(FR_ILLISIBLE_BUILTIN);
    expect(adminEn["admin.database.uppercaseUnknownBuiltin"]).toBe(EN_ILLISIBLE_BUILTIN);
    expect(adminEn["admin.database.uppercaseUnknownBuiltin"]).not.toMatch(FRANCAIS);
    expect(adminEn["admin.database.uppercaseUnknownBuiltin"]).not.toMatch(/POSIX/);
    expect(adminFr["admin.database.uppercaseUnknownBuiltin"]).not.toMatch(/POSIX/);
  });
});

describe("vraie page /admin, fournisseur builtin", () => {
  it.each<[string, unknown, string]>([
    ["C", "C", FR_C],
    ["c", "c", "Le réglage de langue des données (c) ne connaît pas les majuscules accentuées"],
    ["C entourée d'espaces", "  C  ", FR_C],
    ["vide", "", FR_ILLISIBLE_BUILTIN],
    ["null", null, FR_ILLISIBLE_BUILTIN],
    ["piégée", "C\u001b[31m", FR_ILLISIBLE_BUILTIN],
    ["très longue", "C".repeat(5000), FR_ILLISIBLE_BUILTIN],
  ])("locale %s : un seul point, la bonne phrase, sans POSIX ni jargon", async (_, locale, phrase) => {
    state.settings = builtin(locale);
    const text = section(await adminPage());
    expect(text).not.toBeNull();
    expect(text).toContain(phrase);
    expect(text!.match(/réglage de langue/g)).toHaveLength(1);
    expect(text).not.toContain("POSIX");
    expect(text).not.toMatch(JARGON);
    expect(text).not.toMatch(/\[31m|CCCCCC/);
  });

  it.each(["C.UTF-8", "PG_UNICODE_FAST", "POSIX"])("locale %s : aucun avertissement (LC_CTYPE C ignoré)", async (locale) => {
    state.settings = builtin(locale);
    expect(section(await adminPage())).toBeNull();
  });

  it("fournisseur « B » en majuscule : même règle que « b »", async () => {
    state.settings = builtin(null, { provider: "B" });
    expect(section(await adminPage())).toContain(FR_ILLISIBLE_BUILTIN);
  });

  it("fournisseur « BUILTIN » (valeur inconnue) : règle et phrase libc (C ou POSIX)", async () => {
    state.settings = builtin("C", { provider: "BUILTIN", ctype: null });
    const text = section(await adminPage());
    expect(text).toContain(FR_ILLISIBLE_LIBC);
  });

  it("libc et fournisseur absent, LC_CTYPE illisible : « C ou POSIX » (inchangé)", async () => {
    for (const provider of ["c", null, undefined]) {
      state.settings = { version: "160004", encoding: "UTF8", ctype: "", provider, locale: null };
      expect(section(await adminPage())).toContain(FR_ILLISIBLE_LIBC);
    }
  });

  it("ICU : jamais d'avertissement, même locale et LC_CTYPE à C ou illisibles", async () => {
    for (const [ctype, locale] of [["C", "C"], [null, null]] as const) {
      state.settings = { version: "170002", encoding: "UTF8", ctype, provider: "i", locale };
      expect(section(await adminPage())).toBeNull();
    }
  });

  it("trois problèmes dont builtin illisible : trois points", async () => {
    state.settings = builtin("", { version: "120000", encoding: "LATIN1" });
    const html = await adminPage();
    const raw = /<section[^>]*data-testid="base-incompatible"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
    expect(raw.match(/<li>/g)).toHaveLength(3);
    expect(section(html)).toContain(FR_ILLISIBLE_BUILTIN);
  });
});

describe("page anglaise : anglais complet", () => {
  beforeEach(async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
  });

  it.each<[string, unknown, string]>([
    ["C", "C", "The data language setting (C) doesn't handle accented capital letters"],
    ["illisible", null, EN_ILLISIBLE_BUILTIN],
  ])("builtin, locale %s : phrase anglaise, aucun mot français dans l'encadré", async (_, locale, phrase) => {
    state.settings = builtin(locale, { version: "120000", encoding: "LATIN1" });
    const text = section(await adminPage());
    expect(text).toContain(phrase);
    expect(text).not.toMatch(FRANCAIS);
    expect(text).not.toContain("POSIX");
    expect(text).not.toMatch(JARGON);
  });

  it("libc illisible en anglais : « C or POSIX » (inchangé)", async () => {
    state.settings = { version: "160004", encoding: "UTF8", ctype: null, provider: "c" };
    const text = section(await adminPage());
    expect(text).toContain(EN_ILLISIBLE_LIBC);
    expect(text).not.toMatch(FRANCAIS);
  });
});

describe("jamais chez un commerçant ni dans l'espace d'un client", () => {
  const mediatheque = async () => {
    const { default: Mediatheque } = await import("@/app/(client)/mediatheque/page");
    return renderToStaticMarkup((await Mediatheque({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  };

  it.each<[string, DatabaseSettings]>([
    ["locale C", builtin("C")],
    ["locale illisible", builtin(null)],
  ])("builtin %s : commerçant A et B, médiathèque sans avertissement, /admin refusé", async (_, settings) => {
    state.settings = settings;
    for (const who of ["a", "b"] as const) {
      state.headers = await f.login(who);
      state.path = "/mediatheque";
      const html = await mediatheque();
      expect(html).toContain("recherche-media");
      expect(html).not.toMatch(TEXTES_AVERTISSEMENT);
      state.path = "/admin";
      await expect(adminPage()).rejects.toThrow(/^(→ |404$)/);
    }
  });

  it("commerçant en anglais : aucun texte anglais de l'avertissement non plus", async () => {
    state.settings = builtin(null);
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    state.path = "/mediatheque";
    expect(await mediatheque()).not.toMatch(TEXTES_AVERTISSEMENT);
  });

  it("admin dans l'espace d'un client (français et anglais) : médiathèque sans avertissement, /admin renvoie vers l'espace", async () => {
    state.settings = builtin(null, { version: "120000", encoding: "LATIN1" });
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.userId, f.ids.admin));
    try {
      for (const locale of ["fr", "en"] as const) {
        await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
        state.path = "/mediatheque";
        const html = await mediatheque();
        expect(html).toContain("recherche-media");
        expect(html).not.toMatch(TEXTES_AVERTISSEMENT);
        state.path = "/admin";
        await expect(adminPage()).rejects.toThrow("→ /ecrans");
      }
    } finally {
      await f.handle.db.update(sessions).set({ actingAsClientId: null }).where(eq(sessions.userId, f.ids.admin));
    }
  });
});
