// T112 — QA tour 1 : les VRAIES pages (page → services → garde → session
// better-auth → base PGlite) restent propres quand le visuel d'une diffusion
// express terminée a été supprimé (lien vidé par la base, `ON DELETE SET
// NULL`). Côté commerçant : Diffusion express (historique), Planning, Mes
// écrans (accueil), Médiathèque ; côté équipe Tevee : tableau de bord, fiche
// client, fiche écran, écarts, journal. Seuls `next/*` sont simulés.
// Dates relatives à l'horloge (passe avec TEST_AVANCE_JOURS).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { expressBroadcasts, expressBroadcastScreens, media, screens, users } from "@/server/db/schema";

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
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const HOUR = 3_600_000;
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ") // script de React (formulaires) : pas du texte affiché
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/[\u00a0\u202f]/g, " ");

let f: AuthFixture;
let storageDir: string;
let screenId = "";
let broadcastId = "";
let keptMediaId = "";
const sessions = {} as Record<"a" | "b" | "admin", Headers>;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t112-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const [screen] = await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine du Comptoir", xiboDisplayId: 41 }).returning();
  screenId = screen!.id;
  const [gone] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Brunch de Noël", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 4100 })
    .returning();
  const [kept] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Menu du jour", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 4101 })
    .returning();
  keptMediaId = kept!.id;
  const now = Date.now();
  const [broadcast] = await db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: gone!.id, startsAt: new Date(now - 3 * HOUR), endsAt: new Date(now - 2 * HOUR), status: "ended" })
    .returning();
  broadcastId = broadcast!.id;
  await db.insert(expressBroadcastScreens).values({ broadcastId, screenId });
  // Une autre diffusion terminée, avec un visuel toujours là (témoin).
  const [other] = await db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: kept!.id, startsAt: new Date(now - 5 * HOUR), endsAt: new Date(now - 4 * HOUR), status: "ended" })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: other!.id, screenId });

  // Suppression de la ligne du média (ce que fait le worker à la fin) : la base vide le lien.
  await db.delete(media).where(eq(media.id, gone!.id));

  sessions.a = await f.login("a");
  sessions.b = await f.login("b");
  sessions.admin = await f.login("admin");
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await f?.close();
  await rm(storageDir, { recursive: true, force: true });
});

const none = { params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never;
const id = (value: string) => ({ params: Promise.resolve({ id: value }), searchParams: Promise.resolve({}) }) as never;

async function render(who: "a" | "b" | "admin", page: () => Promise<unknown>): Promise<string> {
  state.headers = sessions[who];
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const html = renderToStaticMarkup((await page()) as ReactElement);
    expect(errors).not.toHaveBeenCalled();
    return html;
  } finally {
    errors.mockRestore();
  }
}

describe("T112 QA — migration : lien vidé par la base", () => {
  it("la ligne de diffusion reste, sans média ; l'autre diffusion garde le sien", async () => {
    const rows = await f.handle.db.select().from(expressBroadcasts);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === broadcastId)!.mediaId).toBeNull();
    expect(rows.find((r) => r.id !== broadcastId)!.mediaId).toBe(keptMediaId);
  });
});

describe("T112 QA — pages du commerçant", () => {
  it("Diffusion express : l'historique garde la diffusion, « Visuel supprimé », et le témoin garde son nom", async () => {
    const html = await render("a", async () => (await import("@/app/(client)/diffusion-express/page")).default());
    const shown = text(html);
    expect(shown).toContain("Visuel supprimé");
    expect(shown).toContain("Menu du jour");
    expect(shown).not.toContain("Brunch de Noël");
    expect(shown).not.toMatch(/undefined|null|NaN/);
  });

  it("Diffusion express en anglais : « Deleted design »", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    try {
      const html = await render("a", async () => (await import("@/app/(client)/diffusion-express/page")).default());
      expect(text(html)).toContain("Deleted design");
      expect(text(html)).not.toContain("Visuel supprimé");
    } finally {
      await f.handle.db.update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.userA));
    }
  });

  it.each([
    ["Planning", async () => (await import("@/app/(client)/planning/page")).default(none)],
    ["Mes écrans (accueil)", async () => (await import("@/app/(client)/ecrans/page")).default(none)],
    ["Médiathèque", async () => (await import("@/app/(client)/mediatheque/page")).default(none)],
    ["Fiche de l'écran", async () => (await import("@/app/(client)/ecrans/[id]/page")).default(id(screenId))],
  ] as const)("%s : rendue sans erreur ni « undefined »", async (_name, page) => {
    const shown = text(await render("a", page));
    expect(shown).not.toMatch(/undefined|NaN/);
    expect(shown).not.toContain("Brunch de Noël");
  });

  it("autre client : sa page Diffusion express ne montre rien de la diffusion de A", async () => {
    const shown = text(await render("b", async () => (await import("@/app/(client)/diffusion-express/page")).default()));
    expect(shown).not.toContain("Visuel supprimé");
    expect(shown).not.toContain("Menu du jour");
    expect(shown).not.toContain("Vitrine du Comptoir");
  });
});

describe("T112 QA — vues de l'équipe Tevee", () => {
  it.each([
    ["Tableau de bord", async () => (await import("@/app/admin/page")).default(none)],
    ["Fiche du client", async () => (await import("@/app/admin/clients/[id]/page")).default(id(f.ids.A))],
    ["Fiche de l'écran", async () => (await import("@/app/admin/ecrans/[id]/page")).default(id(screenId))],
    ["Écarts avec Xibo", async () => (await import("@/app/admin/ecarts/page")).default()],
    ["Journal", async () => (await import("@/app/admin/journal/page")).default(none)],
  ] as const)("%s : rendue sans erreur ni « undefined »", async (_name, page) => {
    const shown = text(await render("admin", page));
    expect(shown).not.toMatch(/undefined|NaN/);
  });
});
