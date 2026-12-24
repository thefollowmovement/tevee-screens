// T96a — QA : parcours /admin quand la base pose problème. Vraie page (session
// better-auth → garde → base PGlite) ; seuls `next/*` sont simulés. La lecture
// des réglages est soit remplacée (valeurs injectées), soit rendue muette (la
// vraie requête ne répond jamais) pour vérifier le délai propre de 3 s.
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

const TITLE = "Attention\u00a0: la recherche de la médiathèque ne marche pas bien sur ce serveur.";
const LENT = 60_000;
let f: AuthFixture;
let adminHeaders: Headers;
let storageDir: string;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-base-t96a-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  adminHeaders = await f.login("admin");
}, LENT);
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

function warning(html: string): string | null {
  const section = /<section[^>]*data-testid="base-incompatible"[\s\S]*?<\/section>/.exec(html)?.[0];
  return section ? visible(section).replace(/&#x27;/g, "'") : null;
}

/** La vraie requête des réglages ne répond plus jamais (les autres passent). */
function muteSettings() {
  const client = (f.handle.db as unknown as { $client: { query: (...a: unknown[]) => Promise<unknown> } }).$client;
  const query = client.query;
  const down = { hits: 0, repair: () => void (client.query = query) };
  client.query = (...args: unknown[]) => {
    if (String(args[0]).includes("server_version_num")) {
      down.hits++;
      return new Promise<never>(() => {});
    }
    return query.apply(client, args);
  };
  return down;
}

const lignesMediatheque = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((c) => String(c[0])).filter((m) => /médiathèque/.test(m));

describe("parcours /admin", () => {
  it("LC_CTYPE C en libc et locale C en builtin : encadré affiché, aucune commande ni option de la base", async () => {
    for (const settings of [
      { version: "160004", encoding: "UTF8", ctype: "C" },
      { version: "170000", encoding: "UTF8", ctype: "C.UTF-8", provider: "b", locale: "C" },
      { version: "120000", encoding: "LATIN1", ctype: "POSIX" },
    ] satisfies DatabaseSettings[]) {
      state.settings = settings;
      const html = await adminPage();
      const w = warning(html);
      expect(w, JSON.stringify(settings)).toContain(TITLE);
      expect(w).not.toMatch(/createdb|template0|--|UTF-8|fr_FR|lc-ctype|LC_CTYPE|locale-provider|builtin/i);
      expect(html).not.toMatch(/createdb|template0/);
    }
  });

  it(
    "base muette : la page s'affiche après le délai (pas d'attente sans fin), sans encadré, une ligne ETIMEDOUT ; second affichage : pas de 2e ligne ; retour à la normale puis nouvelle panne : nouvelle ligne",
    async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let down = muteSettings();
      try {
        const debut = Date.now();
        const html = await adminPage();
        const duree = Date.now() - debut;
        expect(down.hits).toBe(1);
        expect(duree).toBeGreaterThanOrEqual(2_900);
        expect(duree).toBeLessThan(8_000);
        expect(warning(html)).toBeNull();
        expect(html).toContain("Vue d&#x27;ensemble");
        expect(lignesMediatheque(warn)).toEqual([expect.stringMatching(/^Vue d'ensemble admin\u00a0: impossible de vérifier .*\(code ETIMEDOUT\)/)]);

        expect(warning(await adminPage())).toBeNull();
        expect(down.hits).toBe(2);
        expect(lignesMediatheque(warn)).toHaveLength(1);
      } finally {
        down.repair();
      }

      // Base revenue, réglages mauvais : l'encadré revient, aucune ligne de plus.
      state.settings = { version: "160004", encoding: "UTF8", ctype: "C" };
      expect(warning(await adminPage())).toContain(TITLE);
      expect(lignesMediatheque(warn)).toHaveLength(1);

      // Nouvelle panne : une nouvelle ligne.
      state.settings = null;
      down = muteSettings();
      try {
        expect(warning(await adminPage())).toBeNull();
      } finally {
        down.repair();
      }
      expect(lignesMediatheque(warn)).toHaveLength(2);
      expect(lignesMediatheque(warn).join("\n")).not.toMatch(/select|pg_database|Mdp|postgres:\/\//i);
    },
    LENT,
  );

  it(
    "trois affichages /admin en même temps pendant la panne : trois pages sans encadré, une seule ligne",
    async () => {
      // Clôt toute panne en cours (état du dépôt partagé du processus).
      await adminPage();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const down = muteSettings();
      try {
        const pages = await Promise.all([adminPage(), adminPage(), adminPage()]);
        expect(pages.map(warning)).toEqual([null, null, null]);
        expect(down.hits).toBe(3);
      } finally {
        down.repair();
      }
      expect(lignesMediatheque(warn)).toHaveLength(1);
    },
    LENT,
  );
});

describe("jamais chez un commerçant ni dans l'espace d'un client", () => {
  it("commerçant : /admin introuvable (404), jamais d'encadré ni de lecture des réglages", async () => {
    state.settings = null;
    const down = muteSettings();
    try {
      state.headers = await f.login("a");
      const err = await adminPage().then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toBe("404");
      expect(down.hits).toBe(0);
    } finally {
      down.repair();
    }
  });

  it("admin dans l'espace d'un client : /admin renvoie vers l'espace, aucune lecture des réglages", async () => {
    state.settings = null;
    const down = muteSettings();
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.userId, f.ids.admin));
    try {
      const debut = Date.now();
      await expect(adminPage()).rejects.toThrow("→ /ecrans");
      expect(Date.now() - debut).toBeLessThan(2_500);
      expect(down.hits).toBe(0);
    } finally {
      down.repair();
      await f.handle.db.update(sessions).set({ actingAsClientId: null }).where(eq(sessions.userId, f.ids.admin));
    }
  });
});
