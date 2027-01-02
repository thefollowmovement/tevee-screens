// T14i — « Débloquer » visible seulement là où il marche (admin global).
// La garde exige l'équipe Tevee HORS de l'espace d'un client. On vérifie par
// le rendu que :
// - la page /admin (section « Médias bloqués » et ses boutons) n'est jamais
//   rendue dans l'espace d'un client : l'admin est renvoyé vers /ecrans ;
// - la médiathèque, dans l'espace d'un client, n'a aucun bouton « Débloquer »,
//   seulement la note qui renvoie vers la page « Vue d'ensemble » (français et
//   anglais), et le commerçant ne voit ni bouton ni note ;
// - l'admin global voit toujours le bouton sur /admin (français et anglais).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, media, sessions, users } from "@/server/db/schema";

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
let storageDir: string;
let ip = 0;
let blockedA = "";

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14i-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

/** 29 mars 2026, 01:30 heure de Paris : juste avant le passage à l'heure d'été. */
const T0 = new Date("2026-03-29T01:30:00+01:00").getTime();

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(media);
  await db.update(users).set({ locale: "fr" });
  blockedA = (
    await db
      .insert(media)
      .values({ clientId: f.ids.A, name: "Carte bloquée A", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 81, deletingAt: new Date(T0), createdAt: new Date(T0 - 60_000) })
      .returning()
  )[0]!.id;
  await db
    .insert(jobs)
    .values({ clientId: f.ids.A, type: "delete_media", status: "failed", payload: { mediaId: blockedA }, error: "Erreur technique", createdAt: new Date(T0), createdByRole: "client" });
});

async function as(who: "admin" | "a") {
  ip += 1;
  state.headers = await f.login(who, `203.0.113.${(ip % 250) + 1}`);
}
async function enterSpaceA() {
  const { getAuthService, getCurrentSession } = await import("@/server/auth/next");
  const session = await getCurrentSession();
  await getAuthService().openClientSpace(session!, f.ids.A);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const props = () => ({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }) as never;
const adminPage = () => render(async () => (await import("@/app/admin/page")).default(props()));
const mediatheque = () => render(async () => (await import("@/app/(client)/mediatheque/page")).default(props()));
/** Un bouton dont le texte commence par `label` (le nom du média suit, pour les lecteurs d'écran). */
const hasButton = (html: string, label: string) => new RegExp(`<button[^>]*>${label}`).test(html);

describe("T14i — bouton « Débloquer » seulement pour l'admin global", () => {
  for (const locale of ["fr", "en"] as const) {
    it(`admin global (${locale}) : la section et le bouton sont sur /admin`, async () => {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      await as("admin");
      const html = await adminPage();
      expect(html).toContain(translateAdmin(locale, "admin.overview.blocked.title"));
      expect(hasButton(html, translateAdmin(locale, "admin.overview.blocked.unblock"))).toBe(true);
      expect(html).toContain(`value="${blockedA}"`);
    });

    it(`admin dans l'espace de A (${locale}) : /admin renvoie vers /ecrans ; médiathèque sans bouton, avec la note`, async () => {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      await as("admin");
      await enterSpaceA();
      // La page /admin (et donc sa section « Médias bloqués ») n'est jamais rendue dans un espace client.
      expect(await adminPage()).toBe("→ /ecrans");
      const lib = await mediatheque();
      expect(lib).toContain("Carte bloquée A");
      expect(hasButton(lib, translateAdmin(locale, "admin.overview.blocked.unblock"))).toBe(false);
      expect(lib).not.toContain(translateAdmin(locale, "admin.overview.blocked.title"));
      // La note renvoie vers la page de l'équipe Tevee qui porte le bouton, sous son vrai nom.
      const note = translateAdmin(locale, "admin.media.blockedNote");
      expect(lib).toContain(note);
      expect(note).toContain(translate(locale, "nav.admin.overview"));
    });
  }

  it("commerçant A : ni bouton « Débloquer » ni note de l'équipe Tevee", async () => {
    await as("a");
    const lib = await mediatheque();
    expect(lib).toContain("Carte bloquée A");
    expect(hasButton(lib, "Débloquer")).toBe(false);
    expect(lib).not.toContain(translateAdmin("fr", "admin.media.blockedNote"));
    expect(lib).not.toContain("Xibo");
    expect(lib).not.toContain("Erreur technique");
  });
});
