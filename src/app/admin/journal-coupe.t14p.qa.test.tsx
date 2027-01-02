// T14p — QA : journal d'audit admin, coupe des détails à 300 unités, cas
// limites : drapeau, emoji ZWJ avec couleur de peau, emoji + modificateur,
// keycap, lettre + accent combinant, exactement 300 / 301 unités, HTML dans
// les détails, plusieurs lignes ; accès refusé à un gérant (isolation).
// Page → garde → session better-auth → base PGlite.
// (Moitié d'emoji isolée non testée : PostgreSQL la refuse dans un jsonb.)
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

async function insertNote(note: string, targetId = "m1") {
  await f.handle.db.insert(auditLog).values({
    actorUserId: f.ids.admin,
    clientId: f.ids.A,
    action: "media.create",
    targetType: "media",
    targetId,
    details: { note },
  });
}

async function render(): Promise<string> {
  const { default: Page } = await import("./journal/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement);
}

function decode(s: string) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Détails affichés (blocs en chasse fixe qui commencent par « { »), entités décodées. */
function allDetails(html: string): string[] {
  return [...html.matchAll(/<span class="block font-mono text-xs text-prune\/60">([^<]*)<\/span>/g)]
    .map((m) => decode(m[1]!))
    .filter((b) => b.startsWith("{"));
}

async function shownFor(note: string): Promise<{ html: string; shown: string }> {
  await insertNote(note);
  const html = await render();
  const blocks = allDetails(html);
  expect(blocks).toHaveLength(1);
  return { html, shown: blocks[0]! };
}

const PREFIX = '{"note":"';
/** Remplissage pour qu'un texte placé ensuite commence à l'unité `start` (1 = première) des détails JSON. */
const padTo = (start: number, ch = "a") => ch.repeat(start - 1 - PREFIX.length);

function expectClean(shown: string, html: string) {
  expect(html.isWellFormed()).toBe(true);
  expect(shown.isWellFormed()).toBe(true);
  expect(shown).not.toContain("�");
  expect(shown.length).toBeLessThanOrEqual(300);
}

describe("T14p QA — /admin/journal, coupe des détails à 300 unités", () => {
  it.each([
    ["drapeau 🇫🇷 (4 unités) sur les unités 298-301", 298, "🇫🇷"],
    ["drapeau 🇫🇷 sur les unités 299-302 (un seul indicateur tiendrait)", 299, "🇫🇷"],
    ["emoji ZWJ 👩🏽‍💻 (7 unités) sur les unités 296-302", 296, "👩🏽‍💻"],
    ["emoji ZWJ 👩🏽‍💻 dont seul le dernier emoji dépasse (👩🏽 + ZWJ tiendraient)", 295, "👩🏽‍💻"],
    ["emoji ZWJ 👩🏽‍💻 qui tiendrait, suivi d'un ZWJ en trop à l'unité 301 (il s'y rattache)", 294, "👩🏽‍💻\u200d"],
    ["👍🏽 (emoji + couleur de peau) : 👍 tiendrait, pas sa couleur", 298, "👍🏽"],
    ["keycap 1️⃣ (3 unités) sur les unités 299-301", 299, "1️⃣"],
    ["drapeau d'Écosse (séquence de tags, 14 unités) à cheval", 290, "🏴󠁧󠁢󠁳󠁣󠁴󠁿"],
  ])("%s : retiré entier, rien n'en reste", async (_name, start, grapheme) => {
    const before = padTo(start);
    const { html, shown } = await shownFor(`${before}${grapheme}zz`);
    expectClean(shown, html);
    expect(shown).toBe(`${PREFIX}${before}`);
    // Aucun morceau de l'emoji (pas d'indicateur régional seul, pas de ZWJ, pas de modificateur).
    expect(shown.slice(PREFIX.length + before.length)).toBe("");
  });

  it("lettre + accent combinant (e + ◌́) dont l'accent tomberait à l'unité 301 : la lettre part avec, pas d'accent orphelin ni de lettre sans son accent", async () => {
    const before = padTo(300);
    const { html, shown } = await shownFor(`${before}é suite`);
    expectClean(shown, html);
    expect(shown).toBe(`${PREFIX}${before}`);
    expect(shown.endsWith("e")).toBe(false);
  });

  it("emoji ZWJ 👩🏽‍💻 qui tient pile (unités 294-300) : gardé entier", async () => {
    const before = padTo(294);
    const { shown } = await shownFor(`${before}👩🏽‍💻 suite`);
    expect(shown).toBe(`${PREFIX}${before}👩🏽‍💻`);
    expect(shown.length).toBe(300);
  });

  it("emoji 👍🏽 qui tient pile (unités 297-300) : gardé entier", async () => {
    const before = padTo(297);
    const { shown } = await shownFor(`${before}👍🏽 suite`);
    expect(shown).toBe(`${PREFIX}${before}👍🏽`);
    expect(shown.length).toBe(300);
  });

  it("exactement 300 unités : affichées en entier ; 301 unités (ASCII) : coupées à 300", async () => {
    const exact = "x".repeat(300 - PREFIX.length - 2); // + '"}'
    const one = await shownFor(exact);
    expect(one.shown).toBe(`${PREFIX}${exact}"}`);
    expect(one.shown.length).toBe(300);

    await f.handle.db.delete(auditLog);
    const { shown } = await shownFor(`${exact}y`);
    expect(shown.length).toBe(300);
    expect(shown).toBe(`${PREFIX}${exact}y"`);
  });

  it("HTML dans les détails, coupé au milieu : toujours échappé (pas de balise injectée)", async () => {
    const before = padTo(290);
    const { html, shown } = await shownFor(`${before}<script>alert(1)</script>`);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<scrip");
    expect(shown).toBe(`${PREFIX}${before}<script>alert(1)</script>`.slice(0, 300));
    expect(shown.endsWith("<script>ale")).toBe(true);
  });

  it("plusieurs lignes : chacune coupée indépendamment, sans casser d'emoji", async () => {
    await insertNote(`${padTo(300)}😀 un`, "m1");
    await insertNote(`${padTo(298)}🇫🇷 deux`, "m2");
    await insertNote("court 😀", "m3");
    const html = await render();
    const blocks = allDetails(html).sort();
    expect(blocks).toHaveLength(3);
    for (const blk of blocks) {
      expect(blk.isWellFormed()).toBe(true);
      expect(blk.length).toBeLessThanOrEqual(300);
    }
    expect(blocks).toContain('{"note":"court 😀"}');
    expect(blocks).toContain(`${PREFIX}${padTo(300)}`);
    expect(blocks).toContain(`${PREFIX}${padTo(298)}`);
  });

  it("isolation : un gérant ne voit pas le journal (refus), même avec des détails longs en base", async () => {
    await insertNote(`${padTo(300)}😀 secret`);
    state.headers = await f.login("a");
    await expect(render()).rejects.toThrow(/404|redirect/);
  });
});
