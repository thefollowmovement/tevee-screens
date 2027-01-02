// T12 — QA : pages et actions des alertes / du journal, entrées piégées et
// isolation. Même banc que alertes.test.tsx (page → garde → session
// better-auth → PGlite) ; seuls `next/headers` et `next/navigation` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createDataAccess } from "@/server/auth";
import { alerts, auditLog, screens, sessions } from "@/server/db/schema";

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
  usePathname: () => "/alertes",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
const ids = { screenA: "", alertA: "", adminOnlyA: "", alertB: "" };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  ids.screenA = (
    await db
      .insert(screens)
      .values({ clientId: f.ids.A, name: "Terrasse", xiboDisplayId: 1, online: false, lastSeenAt: new Date(Date.now() - 3_600_000) })
      .returning()
  )[0]!.id;
  const add = async (v: typeof alerts.$inferInsert) => (await db.insert(alerts).values(v).returning())[0]!.id;
  ids.alertA = await add({
    clientId: f.ids.A,
    type: "screen_offline",
    message: "Terrasse (Xibo) ne répond plus",
    targetType: "screen",
    targetId: ids.screenA,
    details: { screenId: ids.screenA },
  });
  ids.adminOnlyA = await add({ clientId: f.ids.A, type: "screen_missing", adminOnly: true, message: "introuvable dans Xibo" });
  ids.alertB = await add({ clientId: f.ids.B, type: "job_failed", message: "Xibo 500", details: { jobType: "publish" } });
  await db.insert(auditLog).values(
    Array.from({ length: 120 }, (_, i) => ({
      actorUserId: f.ids.admin,
      clientId: i % 2 ? f.ids.A : f.ids.B,
      action: i % 3 ? "media.create" : "space.open",
      targetType: "media",
      targetId: `m${i}`,
      createdAt: new Date(Date.parse("2026-02-01T10:00:00Z") + i * 60_000),
    })),
  );
});
afterAll(async () => {
  await f?.close();
});
beforeEach(async () => {
  state.headers = new Headers();
  await f.handle.db.delete(sessions);
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function raw(run: () => unknown): Promise<string> {
  try {
    return renderToStaticMarkup((await run()) as ReactElement);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const text = (html: string) =>
  html
    .replace(/<script>addEventListener\("submit"[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

async function journal(params: Record<string, string>) {
  const { default: Page } = await import("./admin/journal/page");
  return raw(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never));
}
async function adminPage(params: Record<string, string> = {}) {
  const { default: Page } = await import("./admin/page");
  return raw(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never));
}
async function alertesPage() {
  const { default: Page } = await import("./(client)/alertes/page");
  return raw(() => Page());
}
async function marquer(alertId: unknown) {
  const { marquerAlerteTraitee } = await import("./admin/actions");
  const form = new FormData();
  if (typeof alertId === "string") form.set("alertId", alertId);
  try {
    await marquerAlerteTraitee(form);
    return "ok";
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const resolved = async (id: string) => (await f.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!.resolved;

describe("journal : pagination aux bornes", () => {
  it.each(["0", "-1", "abc", "1.5", "NaN", "Infinity", "-Infinity", "1e400", " ", "0x10"])(
    "page « %s » : page valide, aucune erreur",
    async (page) => {
      await as("admin");
      const html = await journal({ page });
      expect(html).not.toBe("404");
      expect(text(html)).toMatch(/120 lignes · page \d+ sur 3/);
    },
  );

  it("page énorme : aucune erreur, aucune ligne, lien « Page précédente » vers la dernière page", async () => {
    await as("admin");
    const html = await journal({ page: "99999999999999999999" });
    expect(text(html)).toContain("120 lignes · page 3 sur 3");
    expect(html.match(/data-testid="ligne-journal"/g)).toBeNull();
    expect(html).toContain('href="/admin/journal?page=2"');
  });

  it("dernière page : 20 lignes, pas de « Page suivante »", async () => {
    await as("admin");
    const html = await journal({ page: "3" });
    expect(html.match(/data-testid="ligne-journal"/g)).toHaveLength(20);
    expect(text(html)).not.toContain("Page suivante");
  });
});

describe("journal : filtres piégés", () => {
  it.each(["%", "_", "'", "' OR '1'='1", "media.%", "\\", "a".repeat(5000), "<script>alert(1)</script>"])(
    "action « %s » : aucune ligne, aucune erreur, texte échappé",
    async (action) => {
      await as("admin");
      const html = await journal({ action });
      expect(text(html)).toContain("Aucune ligne.");
      expect(html).not.toContain("<script>alert(1)</script>");
    },
  );

  it("action contenant un caractère NUL : aucune ligne, pas d'erreur 500", async () => {
    await as("admin");
    const html = await journal({ action: "media.create\u0000" });
    expect(text(html)).toContain("Aucune ligne.");
  });

  it("garde : recherche par action avec NUL ou caractère de contrôle refusée proprement (pas d'erreur SQL)", async () => {
    const data = createDataAccess(f.handle.db);
    const ctx = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    const r = await data.auditLog.search(ctx, { action: "a\u0000b" }).then(
      (v) => ({ ok: true, total: v.total }),
      (e: unknown) => ({ ok: false, name: (e as Error).name, message: (e as Error).message }),
    );
    // Soit zéro résultat, soit une erreur métier « introuvable » — jamais une erreur PostgreSQL.
    if (!r.ok) expect((r as { name: string }).name).toMatch(/NotFound|Validation/);
    else expect((r as { total: number }).total).toBe(0);
  });

  it.each(["%", "'", "x".repeat(129), "00000000-0000-4000-8000-000000000000"])(
    "client « %s » : aucune ligne, aucune erreur",
    async (client) => {
      await as("admin");
      expect(text(await journal({ client }))).toContain("Aucune ligne.");
    },
  );
});

describe("isolation des alertes et du journal", () => {
  it("client B : « Marquer comme traitée » sur l'alerte de A → 404, alerte inchangée ; journal → 404 (toutes pages)", async () => {
    await as("b");
    expect(await marquer(ids.alertA)).toBe("404");
    expect(await marquer(ids.adminOnlyA)).toBe("404");
    expect(await resolved(ids.alertA)).toBe(false);
    const cases: Record<string, string>[] = [{}, { page: "2" }, { client: f.ids.A }, { action: "space.open" }];
    for (const params of cases) {
      expect(await journal(params)).toBe("404");
    }
  });

  it("client B sur /alertes : rien de A (ni le nom de l'écran, ni l'alerte réservée)", async () => {
    await as("b");
    const t = text(await alertesPage());
    expect(t).not.toContain("Terrasse");
    expect(t).not.toMatch(/xibo|introuvable/i);
  });

  it("admin dans l'espace de A : voit l'alerte de A (sans l'alerte réservée, sans jargon), ne peut ni marquer ni lire le journal", async () => {
    await asAdminIn(f.ids.A);
    const t = text(await alertesPage());
    expect(t).toContain("L'écran « Terrasse » ne répond plus");
    expect(t).not.toMatch(/xibo|introuvable/i);
    expect(await marquer(ids.alertA)).toBe("→ /ecrans");
    expect(await resolved(ids.alertA)).toBe(false);
    expect(await journal({})).toBe("→ /ecrans");
  });

  it("non connecté : « Marquer comme traitée » → /connexion, rien ne change", async () => {
    await as("anonyme");
    expect(await marquer(ids.alertA)).toBe("→ /connexion");
    expect(await resolved(ids.alertA)).toBe(false);
  });

  it.each([
    ["NUL", "a\u0000b"],
    ["très long", "x".repeat(10_000)],
    ["injection SQL", "' OR '1'='1"],
    ["vide", ""],
    ["absent", undefined],
  ])("admin global, identifiant piégé (%s) : « introuvable », aucune alerte touchée", async (_label, id) => {
    await as("admin");
    expect(await marquer(id)).toBe("→ /admin?erreur=alerte-introuvable#alertes");
    expect(await resolved(ids.alertA)).toBe(false);
    expect(await resolved(ids.alertB)).toBe(false);
  });
});

describe("/admin : 50 alertes ouvertes", () => {
  it("50 cartes, chacune avec son bouton « Marquer comme traitée » nommé, total exact ; filtre piégé ignoré", async () => {
    const { db } = f.handle;
    const extra = await db
      .insert(alerts)
      .values(
        Array.from({ length: 47 }, (_, i) => ({
          clientId: f.ids.A,
          type: "screen_offline",
          message: `Écran ${i} <img src=x onerror=alert(1)> hors ligne`,
          targetType: "screen",
          targetId: `ecran-${i}`,
          details: { screenId: `ecran-${i}` },
        })),
      )
      .returning({ id: alerts.id });
    try {
      await as("admin");
      const html = await adminPage();
      expect(html.match(/data-testid="alerte-admin"/g)).toHaveLength(50);
      expect(text(html)).toContain("Alertes ouvertes (50)");
      expect(html.match(/Marquer comme traitée<span class="sr-only">/g)).toHaveLength(50);
      expect(html).not.toContain("<img src=x");
      // Type de filtre piégé : ignoré (toutes les alertes).
      const trapped = await adminPage({ type: "<script>alert(1)</script>" });
      expect(trapped.match(/data-testid="alerte-admin"/g)).toHaveLength(50);
      expect(trapped).not.toContain("<script>alert(1)</script>");
    } finally {
      for (const { id } of extra) await db.delete(alerts).where(eq(alerts.id, id));
    }
  });
});
