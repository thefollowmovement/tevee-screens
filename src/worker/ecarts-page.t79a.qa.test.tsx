// QA T79a (point 1, parcours) : page « Écarts avec Xibo » (/admin/ecarts) avec
// un écart « mise en page introuvable » dont la mise en page recréée diffuse
// (`stillShowing = 1`) chez A et un écart d'avant chez B : chaque carte a sa
// phrase, en français et en anglais ; un gérant n'y a jamais accès.
// Même banc que ecarts-page.t14m : page → garde → session better-auth → PGlite.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, restaurants, screens, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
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
    throw new NotFound();
  },
  usePathname: () => "/admin/ecarts",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let screenIds: string[] = [];

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f?.close();
});

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ active: true, locale: "fr" });
  screenIds = (await db.select({ id: screens.id }).from(screens).orderBy(screens.xiboDisplayId)).map((s) => s.id);
  if (screenIds.length < 2) {
    const rows = await db
      .insert(screens)
      .values([
        { xiboDisplayId: 9791, name: "T79a 1" },
        { xiboDisplayId: 9792, name: "T79a 2" },
      ])
      .returning({ id: screens.id });
    screenIds = rows.map((r) => r.id);
  }
});

const db = () => f.handle.db;

async function render(): Promise<string> {
  const page = (await import("@/app/admin/ecarts/page")).default;
  let result: unknown;
  try {
    result = await page();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
  return renderToStaticMarkup(result as ReactElement)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}
const cards = (html: string) => html.split('data-testid="ecart-ecran"').slice(1);

async function attach(screenId: string, clientId: string, name: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, clientId)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId, restaurantId: r!.id, name }).where(eq(screens.id, screenId));
}
function layoutAlert(screenId: string, clientId: string, showing: boolean) {
  return {
    clientId,
    type: "reconcile_drift",
    level: "critical" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:layout_missing`,
    details: { screenId, kind: "layout_missing", key: "layout_missing", scope: "objects", layoutId: 30, ...(showing ? { stillShowing: 1, recreatedLayoutId: 50 } : {}) },
    message: showing ? "Écran : … diffuse quand même sa liste …" : "Écran : … introuvable dans Xibo …",
  };
}

describe("QA T79a — page des écarts, mise en page recréée", () => {
  beforeEach(async () => {
    const [s1, s2] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine A");
    await attach(s2!, f.ids.B, "Comptoir B");
    await db().insert(alerts).values([layoutAlert(s1!, f.ids.A, true), layoutAlert(s2!, f.ids.B, false)]);
  });

  it("en français : phrase « diffuse quand même » sur la carte de A seulement, phrase d'avant sur celle de B", async () => {
    state.headers = await f.login("admin");
    const html = await render();
    const all = cards(html);
    const ofA = all.find((c) => c.includes("Vitrine A"))!;
    const ofB = all.find((c) => c.includes("Comptoir B"))!;
    expect(ofA).toContain(adminFr["admin.drift.layout_missing_showing"]);
    expect(ofA).not.toContain(adminFr["admin.drift.layout_missing"]);
    expect(ofB).toContain(adminFr["admin.drift.layout_missing"]);
    expect(ofB).not.toContain(adminFr["admin.drift.layout_missing_showing"]);
  });

  it("en anglais : les deux phrases anglaises, aucune phrase française", async () => {
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).toContain(adminEn["admin.drift.layout_missing_showing"]);
    expect(html).toContain(adminEn["admin.drift.layout_missing"]);
    expect(html).not.toContain(adminFr["admin.drift.layout_missing_showing"]);
    expect(html).not.toContain(adminFr["admin.drift.layout_missing"]);
  });

  it.each(["a", "b"] as const)("gérant %s : aucun accès à la page des écarts", async (who) => {
    state.headers = await f.login(who);
    const html = await render();
    expect(html).not.toContain(adminFr["admin.drift.layout_missing_showing"]);
    expect(html).not.toContain("Vitrine A");
    expect(html).not.toContain("Comptoir B");
  });
});
