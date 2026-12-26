// QA T14m : page « Écarts avec Xibo » (/admin/ecarts) — bornes 499 / 500 /
// 501 / 502 de la mention « Trop d'écarts », lignes qui ne doivent pas compter,
// et bandeau « Aucun écart » selon la DERNIÈRE revérification de chaque écran.
// Banc : page → garde → session better-auth → PGlite (comme les tests T14m).
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
        { xiboDisplayId: 9401, name: "QA T14m 1" },
        { xiboDisplayId: 9402, name: "QA T14m 2" },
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

async function attach(screenId: string, clientId: string, name: string) {
  const [r] = await db().select().from(restaurants).where(eq(restaurants.clientId, clientId)).orderBy(restaurants.createdAt);
  await db().update(screens).set({ clientId, restaurantId: r!.id, name }).where(eq(screens.id, screenId));
}

function driftRow(screenId: string, clientId: string, i: number, createdAt: Date, message: string, extra: object = {}) {
  return {
    clientId,
    type: "reconcile_drift",
    level: "warning" as const,
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:qaT14m-${i}`,
    details: { screenId, kind: "orphan_event", key: `qaT14m-${i}`, scope: "events:orphans" },
    message,
    createdAt,
    ...extra,
  };
}

const BANNER = "Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.";
const MENTION = "Trop d'écarts ouverts\u00a0: seuls les 500 plus anciens sont affichés.";
const driftCards = (html: string) => html.match(/data-testid="ecart"/g) ?? [];

/** n écarts ouverts sur l'écran 1 (client A), du plus ancien au plus récent. */
async function seedOpen(n: number) {
  const [s1] = screenIds;
  await attach(s1!, f.ids.A, "Vitrine");
  const now = Date.now();
  await db()
    .insert(alerts)
    .values(Array.from({ length: n }, (_, i) => driftRow(s1!, f.ids.A, i, new Date(now - (n - i) * 60_000), `QA écart n°${i}.`)));
  return s1!;
}

describe("QA T14m — bornes de la mention « Trop d'écarts »", () => {
  it("499 : 499 cartes, ni mention ni bandeau", async () => {
    await seedOpen(499);
    state.headers = await f.login("admin");
    const html = await render();
    expect(driftCards(html)).toHaveLength(499);
    expect(html).not.toContain("Trop d'écarts");
    expect(html).not.toContain(BANNER);
  });

  it("502 : 500 cartes, mention une fois ; les 2 plus récents cachés, le 500e affiché", async () => {
    await seedOpen(502);
    state.headers = await f.login("admin");
    const html = await render();
    expect(driftCards(html)).toHaveLength(500);
    expect(html.match(/Trop d'écarts/g)).toHaveLength(1);
    expect(html).toContain(MENTION);
    expect(html).toContain("QA écart n°0.");
    expect(html).toContain("QA écart n°499.");
    expect(html).not.toContain("QA écart n°500.");
    expect(html).not.toContain("QA écart n°501.");
  });

  it("500 ouverts + écarts résolus + alertes d'un autre type plus récentes : elles ne comptent pas (pas de mention)", async () => {
    const s1 = await seedOpen(500);
    const later = Date.now() + 60_000;
    await db()
      .insert(alerts)
      .values([
        ...Array.from({ length: 20 }, (_, i) =>
          driftRow(s1, f.ids.A, 1000 + i, new Date(later + i), `QA résolu ${i}`, { resolved: true, resolvedAt: new Date(later) }),
        ),
        ...Array.from({ length: 20 }, (_, i) => ({
          clientId: f.ids.A,
          type: "screen_offline",
          level: "warning" as const,
          message: `QA hors ligne ${i}`,
          targetType: "screen",
          targetId: `${s1}-qa-${i}`,
          createdAt: new Date(later + i),
        })),
      ]);
    state.headers = await f.login("admin");
    const html = await render();
    expect(driftCards(html)).toHaveLength(500);
    expect(html).not.toContain("Trop d'écarts");
    expect(html).not.toContain("QA résolu");
  });

  it("500 écarts chez A + 1 chez B (le plus récent) : 501 au total → mention, l'écart de B caché", async () => {
    await seedOpen(500);
    const [, s2] = screenIds;
    await attach(s2!, f.ids.B, "Comptoir B");
    await db().insert(alerts).values(driftRow(s2!, f.ids.B, 9999, new Date(Date.now() + 60_000), "QA écart de B."));
    state.headers = await f.login("admin");
    const html = await render();
    expect(driftCards(html)).toHaveLength(500);
    expect(html).toContain(MENTION);
    expect(html).not.toContain("QA écart de B.");
  });

  it("commerçant A avec 501 écarts ouverts : n'accède pas à la page (404), rien ne fuit", async () => {
    await seedOpen(501);
    state.headers = await f.login("a");
    expect(await render()).toBe("404");
  });
});

describe("QA T14m — bandeau « Aucun écart » selon la dernière revérification", () => {
  async function checkJob(
    screenId: string,
    minutesAgo: number,
    values: { status: "succeeded" | "failed"; result?: unknown; error?: string },
  ) {
    const finishedAt = new Date(Date.now() - minutesAgo * 60_000);
    await db()
      .insert(jobs)
      .values({
        type: "reconcile",
        clientId: f.ids.A,
        createdByRole: "admin",
        payload: values.result === undefined ? { screenId } : { screenId, result: values.result },
        status: values.status,
        error: values.error ?? null,
        createdAt: new Date(finishedAt.getTime() - 5_000),
        finishedAt,
      });
  }

  it("ancienne vérification impossible, puis revérification complète sans écart : bandeau affiché", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await checkJob(s1!, 30, { status: "failed", error: "Vérification impossible : Xibo n'a pas répondu, réessayez dans quelques minutes." });
    await checkJob(s1!, 2, { status: "succeeded", result: { outcome: "checked", drifts: 0 } });
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).toContain('data-etat="clean"');
    expect(html).not.toContain('data-etat="failed"');
    expect(html).toContain(BANNER);
  });

  it("ancienne vérification complète, puis vérification partielle : pas de bandeau", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await checkJob(s1!, 30, { status: "succeeded", result: { outcome: "checked", drifts: 0 } });
    await checkJob(s1!, 2, { status: "succeeded", result: { outcome: "checked", drifts: 0, partial: true } });
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).toContain('data-etat="partial"');
    expect(html).not.toContain(BANNER);
    expect(html).not.toContain('data-testid="aucun-ecart"');
  });

  it("vérification reportée ou non faite : le bandeau reste (décision T14m)", async () => {
    const [s1, s2] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await attach(s2!, f.ids.A, "Caisse");
    await checkJob(s1!, 2, { status: "succeeded", result: { outcome: "busy" } });
    await checkJob(s2!, 2, { status: "succeeded", result: { outcome: "not_ready" } });
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).toContain('data-etat="postponed"');
    expect(html).toContain('data-etat="not_ready"');
    expect(html).toContain(BANNER);
  });

  it("vérification impossible sur un écran, propre sur l'autre : pas de bandeau", async () => {
    const [s1, s2] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await attach(s2!, f.ids.B, "Comptoir B");
    await checkJob(s1!, 2, { status: "succeeded", result: { outcome: "checked", drifts: 0 } });
    await checkJob(s2!, 2, { status: "failed", error: "Vérification impossible : erreur interne du worker" });
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).not.toContain(BANNER);
  });

  it("en anglais, vérification partielle : pas de bandeau « No differences: Xibo matches… »", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await checkJob(s1!, 2, { status: "succeeded", result: { outcome: "checked", drifts: 0, partial: true } });
    await db().update(users).set({ locale: "en" }).where(eq(users.role, "admin"));
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).toContain('data-etat="partial"');
    // (La carte dit elle-même « No differences on the compared part », ce qui est juste.)
    expect(html).not.toContain("No differences: Xibo matches what Tevee published.");
    expect(html).not.toContain('data-testid="aucun-ecart"');
  });

  it("vérification impossible datant de plus de 24 h, sans écart : plus de carte, le bandeau revient", async () => {
    const [s1] = screenIds;
    await attach(s1!, f.ids.A, "Vitrine");
    await checkJob(s1!, 25 * 60, { status: "failed", error: "Vérification impossible : erreur interne du worker" });
    state.headers = await f.login("admin");
    const html = await render();
    expect(html).not.toContain('data-testid="ecart-ecran"');
    expect(html).toContain(BANNER);
  });
});
