// T14zd (QA) : avertissement « recherche de la médiathèque ». Garde et lecture
// du dépôt avec une base simulée (forme postgres.js, résultats bizarres),
// texte rendu (sans jargon, sans valeur brute dangereuse), et vraie page
// /admin (session better-auth → garde → PGlite) avec des réglages piégés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessDeniedError, createDataAccess, type AccessContext } from "@/server/auth";
import { breakQueries, createAuthFixture, visible, type AuthFixture } from "@/server/auth/auth-test-helpers";
import type { Database } from "@/server/db";
import { databaseProblems, type DatabaseProblem, type DatabaseSettings } from "@/server/db/compatibility";
import { users } from "@/server/db/schema";
import { BaseCompatible } from "./base-compatible";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  settings: null as Record<string, unknown> | null,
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

const CONTROLE = "\u0000\u0007\u001b[31m\u0008\r\n\u007f\u009b\u200b\u202e\u2028";
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
// Jargon de la base qu'un admin non technicien n'a pas à lire sur la page
// (« SQL_ASCII », nom de l'encodage montré, est admis).
const JARGON = /postgres|lc_ctype|datctype|server_version|server_encoding|pg_database|createdb|SHOW |SELECT|template0|\bsql\b|xibo|base de données|\b[45]\d\d\b/i;

const ADMIN: AccessContext = { userId: "admin-1", role: "admin", clientId: null };
const databaseCompatibilityRepository = (db: Database) => createDataAccess(db).databaseCompatibility;
const fakeDb = (execute: () => unknown) => {
  const calls: unknown[] = [];
  const db = {
    execute: vi.fn(async (q: unknown) => {
      calls.push(q);
      return execute();
    }),
  } as unknown as Database;
  return { db, calls };
};

describe("dépôt : garde avant toute lecture", () => {
  it.each<[string, AccessContext]>([
    ["commerçant", { userId: "u", role: "client", clientId: "client-a" }],
    ["gérant limité", { userId: "u", role: "client", clientId: "client-a", restaurantIds: ["r1"] }],
    ["gérant sans restaurant", { userId: "u", role: "client", clientId: "client-a", restaurantIds: [] }],
    ["admin dans l'espace d'un client", { userId: "admin-1", role: "admin", clientId: null, actingAsClientId: "client-a" }],
    ["client qui se dit admin", { userId: "u", role: "client", clientId: "client-a", actingAsClientId: "client-b" }],
    ["admin rattaché à un client", { userId: "admin-1", role: "admin", clientId: "client-a" }],
    ["rôle inconnu", { userId: "u", role: "superadmin" as never, clientId: null }],
    ["sans utilisateur", { userId: "", role: "admin", clientId: null }],
  ])("%s : refusé, et la base n'est jamais lue", async (_, ctx) => {
    const { db, calls } = fakeDb(() => [{ version: "120000", encoding: "LATIN1", ctype: "C" }]);
    await expect(databaseCompatibilityRepository(db).problems(ctx)).rejects.toThrow(AccessDeniedError);
    expect(calls).toHaveLength(0);
  });

  it("forme postgres.js (tableau de lignes) : problèmes rendus", async () => {
    const { db, calls } = fakeDb(() => [{ version: "120000", encoding: "UTF8", ctype: "POSIX" }]);
    expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([
      { kind: "version", version: "12" },
      { kind: "uppercase", setting: "POSIX" },
    ]);
    expect(calls).toHaveLength(1);
  });

  it("forme PGlite ({ rows }) : problèmes rendus", async () => {
    const { db } = fakeDb(() => ({ rows: [{ version: "160004", encoding: "SQL_ASCII", ctype: "C.UTF-8" }] }));
    expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([{ kind: "encoding", encoding: "SQL_ASCII" }]);
  });

  it.each<[string, () => unknown]>([
    ["undefined", () => undefined],
    ["null", () => null],
    ["{ rows } absent", () => ({})],
    ["rows non itérable", () => ({ rows: 42 })],
    ["rejet sans erreur", () => Promise.reject(undefined)],
    ["erreur au code piégé", () => Promise.reject(Object.assign(new Error("Secret-Factice"), { code: `57P01${CONTROLE}` }))],
  ])("résultat bizarre (%s) : liste vide, une ligne propre au journal, jamais d'exception", async (_, execute) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { db } = fakeDb(execute);
      expect(await databaseCompatibilityRepository(db).problems(ADMIN)).toEqual([]);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Vue d'ensemble admin\u00a0: impossible de vérifier que la base convient à la recherche de la médiathèque\u00a0: /);
      expect(lines[0]).not.toMatch(INVISIBLE);
      expect(lines[0]).not.toContain("Secret-Factice");
    } finally {
      warn.mockRestore();
    }
  });

  it("aucune ligne rendue : tout est « à vérifier » (pas d'exception, pas de journal)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { db } = fakeDb(() => []);
      expect((await databaseCompatibilityRepository(db).problems(ADMIN)).map((p) => p.kind)).toEqual(["version", "encoding", "uppercase"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("deux affichages : deux lectures (pas de cache)", async () => {
    const { db, calls } = fakeDb(() => [{ version: "160004", encoding: "UTF8", ctype: "C.UTF-8" }]);
    const repo = databaseCompatibilityRepository(db);
    await repo.problems(ADMIN);
    await repo.problems(ADMIN);
    expect(calls).toHaveLength(2);
  });
});

const TOUS: DatabaseProblem[] = [
  { kind: "version", version: "9.6" },
  { kind: "encoding", encoding: "SQL_ASCII" },
  { kind: "uppercase", setting: "POSIX" },
];
const ILLISIBLES: DatabaseProblem[] = [
  { kind: "version", version: null },
  { kind: "encoding", encoding: null },
  { kind: "uppercase", setting: null },
];

describe("composant : texte rendu", () => {
  it("aucun problème : rien du tout", () => {
    expect(renderToStaticMarkup(<BaseCompatible problems={[]} locale="fr" />)).toBe("");
    expect(renderToStaticMarkup(<BaseCompatible problems={[]} locale="en" />)).toBe("");
  });

  it.each(["fr", "en"] as const)("%s : un point par problème, sans jargon, sans « null »/« undefined »", (locale) => {
    for (const problems of [TOUS, ILLISIBLES]) {
      const html = renderToStaticMarkup(<BaseCompatible problems={problems} locale={locale} />);
      expect(html.match(/<li>/g)).toHaveLength(3);
      const text = visible(html);
      expect(text).not.toMatch(JARGON);
      expect(text).not.toMatch(/\bnull\b|undefined|\{|\}|\[object/);
      expect(text).not.toMatch(INVISIBLE);
    }
  });

  it("valeur brute piégée qui arriverait jusqu'au composant : échappée par React (pas de balise injectée)", () => {
    const html = renderToStaticMarkup(
      <BaseCompatible problems={[{ kind: "encoding", encoding: '<img src=x onerror="alert(1)">' }]} locale="fr" />,
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("réglages pleins de caractères de contrôle : seul le texte « n'a pas pu être lu » est montré", () => {
    const problems = databaseProblems({ version: `12${CONTROLE}`, encoding: `LATIN1${CONTROLE}`, ctype: `C${CONTROLE}` });
    const html = renderToStaticMarkup(<BaseCompatible problems={problems} locale="fr" />);
    expect(html).not.toMatch(INVISIBLE);
    expect(html).not.toContain("[31m");
    expect(html).not.toContain("LATIN1");
    expect(visible(html).replace(/&#x27;/g, "'").match(/n'a pas pu être lu/g)).toHaveLength(3);
  });
});

let f: AuthFixture;
let adminHeaders: Headers;
let storageDir: string;
beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-base-t14zd-qa-"));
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
const section = (html: string) => /<section[^>]*data-testid="base-incompatible"[\s\S]*?<\/section>/.exec(html)?.[0] ?? null;

describe("vraie page /admin", () => {
  it.each<[string, DatabaseSettings]>([
    ["caractères de contrôle", { version: `120000${CONTROLE}`, encoding: `LATIN1${CONTROLE}`, ctype: `C${CONTROLE}` }],
    ["balises", { version: "<b>12</b>", encoding: "<script>alert(1)</script>", ctype: '"><img src=x>' }],
  ])("réglages piégés (%s) : avertissement « à vérifier », aucune valeur brute dans la page", async (_, settings) => {
    state.settings = settings as Record<string, unknown>;
    const html = await adminPage();
    const s = section(html);
    expect(s).not.toBeNull();
    expect(html).not.toMatch(INVISIBLE);
    expect(html).not.toMatch(/\[31m|<script>alert|<img src=x|<b>12/);
    expect(s).not.toContain("LATIN1");
    expect(visible(s!).replace(/&#x27;/g, "'").match(/n'a pas pu être lu/g)).toHaveLength(3);
  });

  it("version 130000 pile, UTF8, C.UTF-8 : aucun avertissement", async () => {
    state.settings = { version: "130000", encoding: "UTF8", ctype: "C.UTF-8" };
    expect(section(await adminPage())).toBeNull();
  });

  it("version 129999 seule : un seul point", async () => {
    state.settings = { version: "129999", encoding: "utf8", ctype: "POSIX.UTF-8" };
    const s = section(await adminPage());
    expect(s?.match(/<li>/g)).toHaveLength(1);
    expect(visible(s!)).toContain("version 12\u00a0");
  });

  it("lecture en panne : page affichée, aucun avertissement", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const down = breakQueries(f.handle, (text) => text.includes("server_version_num"), "ETIMEDOUT");
    try {
      const html = await adminPage();
      expect(down.hits).toBe(1);
      expect(section(html)).toBeNull();
      expect(html).toContain("Vue d&#x27;ensemble");
    } finally {
      down.repair();
      warn.mockRestore();
    }
  });

  it("commerçant connecté qui ouvre /admin : page refusée (404 ou renvoi), réglages jamais lus", async () => {
    state.settings = null;
    state.headers = await f.login("b");
    const down = breakQueries(f.handle, (text) => text.includes("server_version_num"));
    try {
      await expect(adminPage()).rejects.toThrow(/^(→ |404$)/);
      expect(down.hits).toBe(0);
    } finally {
      down.repair();
    }
  });
});
