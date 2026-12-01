// T14p : journal d'audit admin — détails coupés à 300 unités SANS casser un
// emoji (coupe partagée de `src/server/text.ts`). Page → garde → session
// better-auth → base PGlite ; seuls `next/headers` et `next/navigation` sont simulés.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, sessions } from "@/server/db/schema";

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
  usePathname: () => "/admin/journal",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f?.close();
});
beforeEach(async () => {
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  state.headers = await f.login("admin");
});

/** Ligne du journal dont les détails valent `{"note": note}` (JSON : 9 unités avant la note). */
async function journalWithNote(note: string): Promise<string> {
  await f.handle.db.insert(auditLog).values({
    actorUserId: f.ids.admin,
    clientId: f.ids.A,
    action: "media.create",
    targetType: "media",
    targetId: "m1",
    details: { note },
  });
  const { default: Page } = await import("./journal/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement);
}

/** Texte des détails affichés (bloc en police à chasse fixe de la colonne « cible »), entités décodées. */
function details(html: string): string {
  const blocks = [...html.matchAll(/<span class="block font-mono text-xs text-prune\/60">([^<]*)<\/span>/g)]
    .map((m) => m[1]!.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&"))
    .filter((b) => b.startsWith("{"));
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
}

const PREFIX = '{"note":"';

describe("/admin/journal — détails coupés sans casser un emoji (T14p)", () => {
  it("emoji à cheval sur la 300e unité : retiré entier, jamais une moitié ni « � »", async () => {
    // L'emoji (2 unités) occupe les unités 299 et 300 : `.slice(0, 300)` l'aurait coupé en deux.
    const before = "a".repeat(300 - PREFIX.length - 1);
    const html = await journalWithNote(`${before}😀 suite`);
    const shown = details(html);
    expect(html.isWellFormed()).toBe(true);
    expect(shown.isWellFormed()).toBe(true);
    expect(shown).not.toContain("�");
    expect(shown).not.toContain("😀");
    expect(shown).toBe(`${PREFIX}${before}`);
    expect(shown.length).toBe(299);
  });

  it("emoji composé (famille) à cheval sur la limite : retiré entier", async () => {
    const family = "👨‍👩‍👧";
    const before = "b".repeat(300 - PREFIX.length - 3);
    const html = await journalWithNote(`${before}${family} fin`);
    const shown = details(html);
    expect(shown.isWellFormed()).toBe(true);
    expect(shown).toBe(`${PREFIX}${before}`);
    expect(shown).not.toContain("‍");
  });

  it("emoji qui tient entier dans les 300 unités : gardé", async () => {
    const before = "c".repeat(300 - PREFIX.length - 2);
    const html = await journalWithNote(`${before}😀 suite`);
    const shown = details(html);
    expect(shown).toBe(`${PREFIX}${before}😀`);
    expect(shown.length).toBe(300);
  });

  it("détails courts : affichés en entier", async () => {
    const html = await journalWithNote("court 😀");
    expect(details(html)).toBe('{"note":"court 😀"}');
  });
});
