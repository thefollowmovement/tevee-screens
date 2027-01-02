// T67, partie A : l'auteur de la dernière publication dans la vue d'ensemble
// (français et anglais), la date seule s'il est inconnu, nombre de requêtes fixe.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadAdminOverview } from "@/server/admin/overview";
import type { AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { screens, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let admin: AccessContext;
const older = new Date("2026-10-01T08:00:00Z");
const newer = new Date("2026-10-02T08:00:00Z");

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  await f.handle.db.insert(screens).values([
    { clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1, publishedAt: older, publishedByUserId: f.ids.admin },
    { clientId: f.ids.A, name: "Salle", xiboDisplayId: 2, publishedAt: newer, publishedByUserId: f.ids.userA },
    { clientId: f.ids.B, name: "Four", xiboDisplayId: 3, publishedAt: newer, publishedByUserId: f.ids.admin },
  ]);
  state.headers = await f.login("admin");
});
afterAll(() => f.close());

async function publishedBy(client: string): Promise<string | undefined> {
  const Page = (await import("./page")).default;
  const html = renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  const row = html.split('data-testid="ligne-client"').find((part) => part.includes(client))!;
  expect(row).toContain("<time");
  return /data-testid="publie-par"[^>]*>([^<]*)</.exec(row)?.[1]?.replace(/&#x27;/g, "'");
}

it("auteur de la publication la plus récente ; équipe Tevee dite clairement ; français et anglais", async () => {
  expect(await publishedBy("Le Comptoir")).toBe("par Gérant A");
  expect(await publishedBy("Boulangerie Martin")).toBe("par l'équipe Tevee (Admin Tevee)");
  await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
  expect(await publishedBy("Le Comptoir")).toBe("by Gérant A");
  expect(await publishedBy("Boulangerie Martin")).toBe("by the Tevee team (Admin Tevee)");
});

it("publication ancienne, sans auteur : la date seule, même si un autre écran a un auteur", async () => {
  await f.handle.db.update(screens).set({ publishedByUserId: null }).where(eq(screens.name, "Salle"));
  expect(await publishedBy("Le Comptoir")).toBeUndefined();
});

it("nombre de requêtes fixe, quel que soit le nombre d'écrans et d'auteurs", async () => {
  const count = async () => {
    const spies = (["select", "selectDistinctOn"] as const).map((m) => vi.spyOn(f.handle.db, m));
    await loadAdminOverview(admin, new Date(), { data: (await import("@/server/auth")).createDataAccess(f.handle.db) });
    const n = spies.reduce((sum, s) => sum + s.mock.calls.length, 0);
    spies.forEach((s) => s.mockRestore());
    return n;
  };
  const before = await count();
  for (let i = 0; i < 10; i++) {
    const [u] = await f.handle.db
      .insert(users)
      .values({ email: `u${i}@example.com`, name: `U${i}`, role: "client", clientId: f.ids.A })
      .returning();
    await f.handle.db
      .insert(screens)
      .values({ clientId: f.ids.A, name: `E${i}`, xiboDisplayId: 100 + i, publishedAt: newer, publishedByUserId: u!.id });
  }
  expect(await count()).toBe(before);
});
