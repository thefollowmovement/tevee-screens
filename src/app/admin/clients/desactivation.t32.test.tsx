// T32 : fiche d'un client chez l'équipe Tevee — le bouton « Désactiver »
// explique que tout s'arrête sur les écrans du client (liste, campagnes,
// diffusion express) et ce qui revient à la réactivation ; le suivi des
// tâches demandées est affiché, en français et en anglais. De bout en bout :
// action serveur → garde → base PGlite (sans worker : les tâches restent en file).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, notInArray } from "drizzle-orm";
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

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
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
let storageDir: string;
let ip = 0;
let screenA = "";
let screenB = "";

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t32-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(clients).where(notInArray(clients.id, [f.ids.A, f.ids.B]));
  await db.update(clients).set({ active: true });
  await db.update(users).set({ locale: "fr", active: true });
  screenA = (await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 }).returning())[0]!.id;
  screenB = (await db.insert(screens).values({ clientId: f.ids.B, name: "Four B", xiboDisplayId: 2 }).returning())[0]!.id;
});

async function adminIn(locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  ip += 1;
  state.headers = await f.login("admin", `203.0.113.${ip % 250}`);
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");

async function clientPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/page");
  const element = (await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never)) as ReactElement;
  return renderToStaticMarkup(element);
}
async function act(run: () => Promise<void>): Promise<string> {
  try {
    await run();
    return "ok";
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};

describe("T32 — page admin d'un client : désactiver coupe tout sur ses écrans", () => {
  it("français : texte du bouton, désactivation → tâches en file et suivi « arrêt en cours » ; B intact", async () => {
    await adminIn("fr");
    const before = visible(await clientPage(f.ids.A));
    expect(before).toContain(
      "Désactiver coupe tout sur les écrans du client : sa liste habituelle, ses campagnes et sa diffusion express. À la réactivation, sa liste et ses campagnes en diffusion reviennent",
    );
    expect(await clientPage(f.ids.A)).toContain('aria-describedby="etat-client-aide"');

    const { desactiverClient, reactiverClient } = await import("../gestion-actions");
    expect(await act(() => desactiverClient(form({ clientId: f.ids.A })))).toBe(`→ /admin/clients/${f.ids.A}?client=desactive`);

    const queued = await f.handle.db.select().from(jobs);
    expect(queued.map((j) => [j.type, j.clientId, j.payload.screenId])).toEqual([["prepare_screen", f.ids.A, screenA]]);
    expect(queued.some((j) => j.payload.screenId === screenB)).toBe(false);

    const after = await clientPage(f.ids.A);
    const text = visible(after);
    expect(text).toContain("Sur les écrans du client");
    expect(text).toContain("Arrêt en cours sur les écrans (avancement : 0/1).");
    expect(text).toContain("Réactiver remet sur ses écrans sa liste habituelle et ses campagnes en diffusion");
    // Rafraîchissement automatique tant que des tâches tournent.
    expect(after).toContain('data-etat="stopping"');
    // B n'affiche aucun suivi.
    expect(visible(await clientPage(f.ids.B))).not.toContain("Sur les écrans du client");

    // Tâche terminée → « tout est arrêté ».
    await f.handle.db.update(jobs).set({ status: "succeeded" });
    expect(visible(await clientPage(f.ids.A))).toContain(
      "Tout est arrêté sur les écrans du client : liste habituelle, campagnes et diffusion express.",
    );
    // Échec → message et invitation à réessayer.
    await f.handle.db.update(jobs).set({ status: "failed", error: "Xibo injoignable" });
    expect(visible(await clientPage(f.ids.A))).toContain("Arrêt incomplet (en échec : 1/1).");

    // Réactivation : une préparation par écran du client, suivi « remise en route ».
    expect(await act(() => reactiverClient(form({ clientId: f.ids.A })))).toBe(`→ /admin/clients/${f.ids.A}?client=reactive`);
    const resumed = (await f.handle.db.select().from(jobs)).filter((j) => j.payload.clientState === "active");
    expect(resumed.map((j) => j.payload.screenId)).toEqual([screenA]);
    expect(visible(await clientPage(f.ids.A))).toContain("Remise en route en cours sur les écrans (avancement : 0/1).");
  });

  it("anglais : mêmes textes, en anglais", async () => {
    await adminIn("en");
    expect(visible(await clientPage(f.ids.A))).toContain(
      "Deactivating stops everything on the client's screens: their usual list, their campaigns and their express broadcast.",
    );
    const { desactiverClient } = await import("../gestion-actions");
    await act(() => desactiverClient(form({ clientId: f.ids.A })));
    const text = visible(await clientPage(f.ids.A));
    expect(text).toContain("On the client's screens");
    expect(text).toContain("Stopping on the screens (progress: 0/1).");
    expect(text).toContain("Reactivating puts their usual list and running campaigns back on their screens");
  });

  it("un compte client ne peut pas désactiver un client (aucune tâche créée)", async () => {
    ip += 1;
    state.headers = await f.login("b", `203.0.113.${ip % 250}`);
    const { desactiverClient } = await import("../gestion-actions");
    const outcome = await act(() => desactiverClient(form({ clientId: f.ids.A }))).catch((e: unknown) => String(e));
    expect(outcome).not.toBe(`→ /admin/clients/${f.ids.A}?client=desactive`);
    expect(await f.handle.db.select().from(jobs)).toEqual([]);
    expect((await f.handle.db.select().from(clients).where(eq(clients.id, f.ids.A)))[0]!.active).toBe(true);
  });
});
