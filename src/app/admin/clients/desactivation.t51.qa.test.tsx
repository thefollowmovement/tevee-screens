// QA T51 — désactiver un client ou un utilisateur, côté serveur : qui a le
// droit, formulaire forgé, client ou utilisateur déjà désactivé (autre onglet,
// double envoi), et page d'un autre client jamais touchée. La fenêtre de
// confirmation n'est qu'un confort : l'action doit tout refuser elle-même.
import { eq, inArray } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { clients, jobs, screens, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound("404");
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
let ip = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  await db.delete(sessions);
  await db.delete(jobs);
  await db.delete(screens);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true, locale: "fr" });
  await db.insert(screens).values([
    { clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 },
    { clientId: f.ids.B, name: "Four B", xiboDisplayId: 2 },
  ]);
});

async function as(who: "anonyme" | "admin" | "a" | "admin dans l'espace de A") {
  if (who === "anonyme") return void (state.headers = new Headers());
  state.headers = await f.login(who === "a" ? "a" : "admin", `203.0.113.${(ip += 1) % 250}`);
  if (who !== "admin dans l'espace de A") return;
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
}
async function act(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const actions = () => import("../gestion-actions");
const activity = async () => {
  const c = await f.handle.db.select({ id: clients.id, active: clients.active }).from(clients).where(inArray(clients.id, [f.ids.A, f.ids.B]));
  const u = await f.handle.db.select({ id: users.id, active: users.active }).from(users).where(inArray(users.id, [f.ids.userA, f.ids.userB, f.ids.admin]));
  return Object.fromEntries([...c, ...u].map((row) => [row.id, row.active]));
};
const allActive = () => ({ [f.ids.A]: true, [f.ids.B]: true, [f.ids.userA]: true, [f.ids.userB]: true, [f.ids.admin]: true });

describe("QA T51 — désactivation : droits et formulaires forgés", () => {
  it.each([
    ["anonyme", "/connexion"],
    ["a", "404"],
    ["admin dans l'espace de A", "404"],
  ] as const)("%s : refusé (%s), rien ne change", async (who, outcome) => {
    await as(who);
    const { desactiverClient, desactiverUtilisateur } = await actions();
    for (const clientId of [f.ids.A, f.ids.B]) expect(await act(() => desactiverClient(form({ clientId })))).toBe(outcome);
    for (const userId of [f.ids.userA, f.ids.userB]) {
      expect(await act(() => desactiverUtilisateur(form({ clientId: f.ids.A, userId })))).toBe(outcome);
    }
    expect(await activity()).toEqual(allActive());
    expect(await f.handle.db.select().from(jobs)).toEqual([]);
  });

  it("champs absents, inconnus ou compte de l'équipe Tevee : message, jamais de plantage, rien ne change", async () => {
    await as("admin");
    const { desactiverClient, desactiverUtilisateur } = await actions();
    for (const values of [{}, { clientId: "" }, { clientId: "inconnu" }, { clientId: "a\0b" }] as Record<string, string>[]) {
      expect(await act(() => desactiverClient(form(values)))).toBe("/admin/clients?erreur=client-introuvable");
    }
    for (const userId of ["", "inconnu", f.ids.admin]) {
      expect(await act(() => desactiverUtilisateur(form({ clientId: f.ids.A, userId })))).toBe(
        `/admin/clients/${f.ids.A}?erreur=utilisateur-introuvable`,
      );
    }
    expect(await activity()).toEqual(allActive());
  });
});

describe("QA T51 — déjà désactivé (autre onglet, double envoi)", () => {
  it("client : deux envois en même temps puis un troisième → un seul arrêt demandé, même page, l'autre client intact", async () => {
    await as("admin");
    const { desactiverClient } = await actions();
    const send = () => act(() => desactiverClient(form({ clientId: f.ids.A })));
    const done = `/admin/clients/${f.ids.A}?client=desactive`;
    expect(await Promise.all([send(), send()])).toEqual([done, done]);
    expect(await send()).toBe(done);
    expect(await activity()).toEqual({ ...allActive(), [f.ids.A]: false });
    const asked = await f.handle.db.select().from(jobs);
    expect(asked.map((j) => [j.type, j.clientId])).toEqual([["prepare_screen", f.ids.A]]);
  });

  it("utilisateur déjà désactivé : reste désactivé ; son client et les autres comptes ne changent pas", async () => {
    await as("admin");
    const { desactiverUtilisateur } = await actions();
    const send = () => act(() => desactiverUtilisateur(form({ clientId: f.ids.A, userId: f.ids.userA })));
    for (let i = 0; i < 2; i++) expect(await send()).toBe(`/admin/clients/${f.ids.A}?utilisateur=desactive`);
    expect(await activity()).toEqual({ ...allActive(), [f.ids.userA]: false });
    expect(await f.handle.db.select().from(jobs)).toEqual([]);
  });

  it("client désactivé, utilisateur encore actif : sa fenêtre existe toujours, celle du client non", async () => {
    await as("admin");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const { default: Page } = await import("./[id]/page");
    const html = renderToStaticMarkup(
      (await Page({ params: Promise.resolve({ id: f.ids.A }), searchParams: Promise.resolve({}) } as never)) as ReactElement,
    );
    const confirmations = (html.match(/<dialog[\s\S]*?<\/dialog>/g) ?? []).filter((d) => d.includes("Oui, désactiver"));
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toContain(`name="userId" value="${f.ids.userA}"`);
    expect(confirmations[0]).not.toContain(f.ids.userB);
  });
});
