// QA T84b : la page « Journal » elle-même. Actions réelles dans une seule
// transaction, pages parcourues une à une, filtres, anciennes lignes de même
// date, changements d'heure, et refus pour un client.
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
let admin: AccessContext;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
});
afterAll(() => f?.close());
beforeEach(async () => {
  await f.handle.db.delete(sessions);
  state.headers = await f.login("admin");
  await f.handle.db.delete(auditLog);
});

async function page(params: Record<string, string> = {}): Promise<string> {
  const { default: Page } = await import("./journal/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never)) as ReactElement);
}
/** Numéros des lignes de test affichées (`repere-0001`…), dans l'ordre de la page. */
const reperes = (html: string) => [...html.matchAll(/repere-(\d{4})/g)].map((m) => Number(m[1]));
async function toutesLesPages(params: Record<string, string>, pages: number): Promise<number[]> {
  const vues: number[] = [];
  for (let p = 1; p <= pages; p++) vues.push(...reperes(await page({ ...params, page: String(p) })));
  expect(reperes(await page({ ...params, page: String(pages + 1) }))).toEqual([]);
  return vues;
}
const ligne = (n: number, extra: Partial<typeof auditLog.$inferInsert> = {}): typeof auditLog.$inferInsert => ({
  actorUserId: f.ids.admin,
  clientId: n % 3 === 0 ? f.ids.B : f.ids.A,
  action: n % 2 === 0 ? "client.update" : "screen.update",
  targetType: "client",
  targetId: String(n),
  details: { note: `repere-${String(n).padStart(4, "0")}` },
  ...extra,
});
const decroissant = (n: number, garder: (i: number) => boolean = () => true) =>
  Array.from({ length: n }, (_, i) => n - 1 - i).filter(garder);

describe("QA T84b : page Journal", () => {
  it("120 lignes d'une même transaction : sur trois pages, dans l'ordre inverse d'écriture, avec et sans filtre", async () => {
    await f.handle.db.transaction(async (tx) => {
      for (let n = 0; n < 120; n++) await tx.insert(auditLog).values(ligne(n));
    });
    expect(await toutesLesPages({}, 3)).toEqual(decroissant(120));
    expect(await toutesLesPages({ client: f.ids.A }, 2)).toEqual(decroissant(120, (n) => n % 3 !== 0));
    expect(await toutesLesPages({ client: f.ids.B }, 1)).toEqual(decroissant(120, (n) => n % 3 === 0));
    expect(await toutesLesPages({ action: "client.update" }, 2)).toEqual(decroissant(120, (n) => n % 2 === 0));
    expect(await toutesLesPages({ client: f.ids.A, action: "screen.update" }, 1)).toEqual(decroissant(120, (n) => n % 3 !== 0 && n % 2 === 1));
  });

  it("120 anciennes lignes de la même date : chacune une seule fois, même ordre à chaque lecture, les nouvelles au-dessus", async () => {
    const createdAt = new Date("2026-03-29T01:00:00Z"); // passage à l'heure d'été
    await f.handle.db.insert(auditLog).values(Array.from({ length: 120 }, (_, n) => ligne(n, { createdAt })));
    await f.handle.db.insert(auditLog).values(ligne(5000));
    const vues = await toutesLesPages({}, 3);
    expect(vues[0]).toBe(5000);
    expect(vues.slice(1).toSorted((a, b) => a - b)).toEqual(Array.from({ length: 120 }, (_, n) => n));
    expect(await toutesLesPages({}, 3)).toEqual(vues);
    // Filtrée, la liste garde le même ordre.
    expect(await toutesLesPages({ client: f.ids.A }, 2)).toEqual(vues.filter((n) => n % 3 !== 0));
  });

  it("heure répétée d'octobre : ordre réel, pas celui de l'heure affichée", async () => {
    // 2 h 50 (heure d'été), 2 h 10 (heure d'hiver, vingt minutes plus tard), 3 h 05.
    const dates = ["2026-10-25T00:50:00Z", "2026-10-25T01:10:00Z", "2026-10-25T02:05:00Z"];
    for (const n of [1, 0, 2]) await f.handle.db.insert(auditLog).values(ligne(n, { createdAt: new Date(dates[n]!) }));
    expect(reperes(await page())).toEqual([2, 1, 0]);
  });

  it("vraie action de l'équipe : passer d'un espace à l'autre écrit deux lignes, « ouvert » au-dessus de « quitté »", async () => {
    const session = async () => (await f.service.getSession(state.headers))!;
    for (let essai = 0; essai < 10; essai++) {
      await f.handle.db.update(sessions).set({ actingAsClientId: null });
      await f.handle.db.delete(auditLog);
      await f.service.openClientSpace(await session(), f.ids.A);
      await f.service.openClientSpace(await session(), f.ids.B);
      const { rows } = await createDataAccess(f.handle.db).auditLog.search(admin, {});
      // B ouvert, A quitté (même transaction), A ouvert.
      expect(rows.map((r) => [r.action, r.targetId])).toEqual([
        ["space.open", f.ids.B],
        ["space.close", f.ids.A],
        ["space.open", f.ids.A],
      ]);
    }
  });

  it("client : page refusée, et sa liste ne contient que ses lignes, dans l'ordre", async () => {
    await f.handle.db.transaction(async (tx) => {
      for (let n = 0; n < 30; n++) await tx.insert(auditLog).values(ligne(n));
    });
    const data = createDataAccess(f.handle.db);
    for (const [userId, clientId, garder] of [
      [f.ids.userA, f.ids.A, (n: number) => n % 3 !== 0],
      [f.ids.userB, f.ids.B, (n: number) => n % 3 === 0],
    ] as const) {
      const ctx: AccessContext = { userId, role: "client", clientId };
      expect((await data.auditLog.list(ctx)).map((r) => Number(r.targetId))).toEqual(decroissant(30, garder));
      await expect(data.auditLog.search(ctx, {})).rejects.toThrow();
      await expect(data.auditLog.search(ctx, { clientId })).rejects.toThrow();
    }
    const [autre] = await f.handle.db.select().from(auditLog).where(and(eq(auditLog.clientId, f.ids.B)));
    await expect(data.auditLog.get({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, autre!.id)).rejects.toThrow();
    state.headers = await f.login("a");
    await expect(page()).rejects.toThrow(/404|redirect/);
  });

  it("numéros de page et filtres fantaisistes : aucune erreur", async () => {
    await f.handle.db.insert(auditLog).values(ligne(7));
    for (const p of ["0", "-3", "abc", "1.9", ""]) expect(reperes(await page({ page: p }))).toEqual([7]);
    for (const params of [{ page: "99999999" }, { client: "inconnu" }, { action: "x\u0000" }] as Record<string, string>[]) {
      expect(reperes(await page(params))).toEqual([]);
    }
  });
});
