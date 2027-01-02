// T108b (QA tour 2) : vue d'ensemble `/admin` avec plusieurs écrans sans
// client, dont certains en cours de suppression (à faire, en attente, en
// cours), en échec, marqués sans tâche, relancés après un échec, et des écrans
// normaux. Vérifie : formulaire d'attribution seulement pour les écrans
// normaux, état et lien « Voir le suivi » propres à chaque écran, compteur
// « non attribués », admin anglophone, isolation (un client ou un admin dans
// l'espace d'un client n'ont jamais cette vue).
// Page → garde → session better-auth → base PGlite ; seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés. Aucun appel à Xibo (aucune
// tâche n'est lancée). Aucune date fixe (règle T38).
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { jobs, screens, sessions, users } from "@/server/db/schema";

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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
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
  await f.close();
});
const db = () => f.handle.db;

type JobStatus = "pending" | "running" | "waiting" | "succeeded" | "failed";
/** Écrans sans client : nom → tâches de suppression (de la plus ancienne à la plus récente). */
const SPEC: Record<string, { deleting: boolean; jobs: JobStatus[] }> = {
  "TV normale": { deleting: false, jobs: [] },
  "TV normale avec vieille tâche": { deleting: false, jobs: ["failed"] },
  "TV à faire": { deleting: true, jobs: ["pending"] },
  "TV en attente": { deleting: true, jobs: ["waiting"] },
  "TV en cours": { deleting: true, jobs: ["running"] },
  "TV en échec": { deleting: true, jobs: ["failed"] },
  "TV sans tâche": { deleting: true, jobs: [] },
  "TV relancée": { deleting: true, jobs: ["failed", "pending"] },
  "TV rechute": { deleting: true, jobs: ["pending", "failed"] },
};
const EXPECTED: Record<string, "active" | "failed" | null> = {
  "TV normale": null,
  "TV normale avec vieille tâche": null,
  "TV à faire": "active",
  "TV en attente": "active",
  "TV en cours": "active",
  "TV en échec": "failed",
  "TV sans tâche": "failed",
  "TV relancée": "active",
  "TV rechute": "failed",
};
const ids = new Map<string, string>();

beforeEach(async () => {
  state.headers = new Headers();
  await db().delete(sessions);
  await db().delete(jobs);
  await db().delete(screens);
  await db().update(users).set({ locale: "fr", limitedToRestaurants: false, active: true });
  ids.clear();
  let display = 500;
  let order = 0;
  const base = Date.now() - 3_600_000;
  for (const [name, spec] of Object.entries(SPEC)) {
    const [row] = await db()
      .insert(screens)
      .values({ clientId: null, name, xiboDisplayId: ++display, deletingAt: spec.deleting ? new Date(base) : null })
      .returning();
    ids.set(name, row!.id);
    for (const status of spec.jobs) {
      await db()
        .insert(jobs)
        .values({
          type: "delete_screen",
          clientId: null,
          status,
          payload: { screenId: row!.id },
          createdAt: new Date(base + ++order * 1000),
          error: status === "failed" ? "Xibo est injoignable." : null,
        });
    }
  }
  // Un écran attribué : jamais dans la liste des écrans détectés.
  await db().insert(screens).values({ clientId: f.ids.A, name: "Vitrine du client", xiboDisplayId: 999 });
});

async function as(who: "admin" | "a" | "b") {
  state.headers = await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function overviewPage(): Promise<string> {
  const Page = (await import("@/app/admin/page")).default;
  const result = await attempt(() => Page({ searchParams: Promise.resolve({}) } as never));
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
/** Blocs « Nouveaux écrans détectés », par nom d'écran (nom exact dans le bloc). */
function detected(html: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of html.split('data-testid="ecran-detecte"').slice(1)) {
    const block = part.split("</li>")[0] ?? part;
    const name = Object.keys(SPEC)
      .filter((n) => block.includes(n))
      .sort((x, y) => y.length - x.length)[0];
    if (name) out.set(name, block);
  }
  return out;
}

describe("T108b QA2 : vue d'ensemble, plusieurs écrans dont certains en suppression", () => {
  it("chaque écran a son état ; formulaire seulement pour les écrans normaux ; lien vers sa propre page", async () => {
    await as("admin");
    const html = await overviewPage();
    const blocks = detected(html);
    expect([...blocks.keys()].sort()).toEqual(Object.keys(SPEC).sort());
    expect(html.split('data-testid="ecran-detecte"').length - 1).toBe(Object.keys(SPEC).length);
    for (const [name, expected] of Object.entries(EXPECTED)) {
      const block = blocks.get(name)!;
      const id = ids.get(name)!;
      if (expected === null) {
        expect(block, name).toContain("<form");
        expect(block, name).toContain('name="clientId"');
        expect(block, name).not.toContain('data-testid="suppression-ecran"');
        expect(block, name).not.toContain("Voir le suivi");
      } else {
        expect(block, name).toContain(`data-etat="${expected}"`);
        expect(block, name).not.toContain("<form");
        expect(block, name).not.toContain('name="clientId"');
        expect(block, name).toContain(`href="/admin/ecrans/${id}"`);
        expect(block, name).toContain("Voir le suivi");
        // Lien vers SA page, jamais celle d'un autre écran.
        for (const [otherName, otherId] of ids) if (otherName !== name) expect(block, name).not.toContain(otherId);
        expect(block, name).toContain(
          expected === "failed" ? "La suppression de l'écran n'a pas pu se terminer" : "Suppression de l'écran en cours",
        );
        expect(block, name).not.toContain(
          expected === "failed" ? "Suppression de l'écran en cours" : "La suppression de l'écran n'a pas pu se terminer",
        );
        // Le message technique de la tâche reste sur la fiche de l'écran.
        expect(block, name).not.toContain("Xibo est injoignable");
      }
    }
    expect(html).not.toContain("Vitrine du client — ");
  });

  it("compteur « non attribués » et liste : mêmes écrans, l'écran attribué n'y est pas", async () => {
    const { loadAdminOverview } = await import("@/server/admin/overview");
    const { getAuthService } = await import("@/server/auth/next");
    await as("admin");
    const session = (await getAuthService().getSession(state.headers))!;
    const { getDataAccess } = await import("@/server/auth");
    const overview = await loadAdminOverview(session.ctx, new Date(), { data: getDataAccess() });
    expect(overview.unassigned).toHaveLength(Object.keys(SPEC).length);
    expect(overview.kpis.unassigned).toBe(overview.unassigned.length);
    expect(Object.fromEntries(overview.unassigned.map((s) => [s.name, s.deletion]))).toEqual(EXPECTED);
  });

  it("tâche de suppression qui cite un écran normal sous la forme screenIds : l'écran reste normal (seule la marque compte)", async () => {
    const normal = ids.get("TV normale")!;
    await db().insert(jobs).values({ type: "delete_screen", clientId: null, status: "pending", payload: { screenIds: [normal] } });
    await as("admin");
    const block = detected(await overviewPage()).get("TV normale")!;
    expect(block).toContain("<form");
    expect(block).not.toContain('data-testid="suppression-ecran"');
  });

  it("admin anglophone : états et lien en anglais, aucun texte français de suppression", async () => {
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const blocks = detected(await overviewPage());
    for (const [name, expected] of Object.entries(EXPECTED)) {
      if (expected === null) continue;
      const block = blocks.get(name)!;
      expect(block, name).toContain("View progress");
      expect(block, name).toContain(expected === "failed" ? "The screen couldn't be fully deleted" : "Deleting the screen");
      expect(block, name).not.toContain("Voir le suivi");
      expect(block, name).not.toContain("Suppression de l'écran");
      expect(block, name).not.toContain("La suppression");
    }
  });

  it("isolation : un client, l'autre client, et l'admin dans l'espace d'un client n'ont jamais la vue d'ensemble", async () => {
    for (const who of ["a", "b"] as const) {
      await db().delete(sessions);
      await as(who);
      const result = await overviewPage();
      expect(result, who).toBe("404");
    }
    await db().delete(sessions);
    await asAdminIn(f.ids.A);
    expect(await overviewPage()).toBe("→ /ecrans");
    // Sans session : jamais la page.
    await db().delete(sessions);
    state.headers = new Headers();
    const anonymous = await overviewPage();
    expect(anonymous.startsWith("→ ")).toBe(true);
    expect(anonymous).not.toContain("ecran-detecte");
  });
});
