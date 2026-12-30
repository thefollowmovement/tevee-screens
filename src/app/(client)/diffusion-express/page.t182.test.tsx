// T182 : page « Diffusion express » de bout en bout côté serveur (page →
// lecture → garde → session → base PGlite) : la ligne d'une diffusion remplacée
// qui attend la nouvelle montre « Arrêter maintenant » + l'aide ; un retrait en
// cours garde « Réessayer l'arrêt ». L'information vient de la base (dernière
// tâche du client de la diffusion), jamais d'une autre tâche ni d'un autre
// client. Même montage que `page.test.tsx`. Dates relatives à l'horloge.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, expressBroadcastScreens, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { EXPRESS_MESSAGES } from "@/server/express/rules";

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
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { waiting: "", retrying: "" };
const HELP = "L'écran reviendra au contenu habituel jusqu'au démarrage de la nouvelle diffusion.";
const MIN = 60_000;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-t182-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

let order = 0;
const job = (clientId: string, broadcastId: string, status: "running" | "waiting", error: string | null = null) =>
  f.handle.db.insert(jobs).values({
    clientId,
    type: "sync_express",
    status,
    error,
    payload: { broadcastId },
    // Ordre explicite (la base date à la milliseconde).
    createdAt: new Date(Date.now() - 10 * MIN + ++order * 1000),
  });

beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcastScreens);
  await db.delete(expressBroadcasts);
  await db.delete(screens);
  await db.delete(media);
  const now = Date.now();
  const [vitrine] = await db
    .insert(screens)
    .values({
      clientId: f.ids.A,
      name: "Vitrine",
      xiboDisplayId: 1,
      xiboDisplayGroupId: 21,
      xiboPlaylistId: 31,
      online: true,
      mediaStatus: "up_to_date",
      lastSeenAt: new Date(now),
    })
    .returning();
  const visual = async (name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId: f.ids.A, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!
      .id;
  const broadcast = async (mediaId: string, xiboEventId: number) => {
    const [b] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId,
        startsAt: new Date(now - 20 * MIN),
        endsAt: new Date(now + 40 * MIN),
        status: "cancelled",
        cancelReason: "replaced",
        xiboEventId,
      })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: vitrine!.id });
    return b!.id;
  };
  ids.waiting = await broadcast(await visual("Promo café", 11), 901);
  ids.retrying = await broadcast(await visual("Soldes d'hiver", 12), 902);
  await job(f.ids.A, ids.waiting, "waiting", EXPRESS_MESSAGES.waitingReplacement);
  await job(f.ids.A, ids.retrying, "running");
  // Isolation : tâche plus récente d'un autre client qui « attend le remplacement » sur la diffusion de A.
  await job(f.ids.B, ids.retrying, "waiting", EXPRESS_MESSAGES.waitingReplacement);
});

async function page(who: "a" | "b"): Promise<string> {
  state.headers = await f.login(who);
  const { default: Page } = await import("./page");
  return renderToStaticMarkup((await Page()) as ReactElement)
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

/** Ligne de la liste qui contient ce visuel. */
function line(html: string, mediaName: string): string {
  const found = html.split('<li data-testid="diffusion"').slice(1).find((l) => l.includes(mediaName));
  if (!found) throw new Error(`ligne ${mediaName} absente`);
  return found;
}

it("attente du remplacement : « Arrêter maintenant » + aide, même formulaire ; retrait en cours : « Réessayer l'arrêt »", async () => {
  const html = await page("a");
  const waiting = line(html, "Promo café");
  expect(waiting).toContain("Arrêt en cours");
  expect(waiting).toContain("Reste à l'écran jusqu'au démarrage de la nouvelle diffusion.");
  expect(waiting).toMatch(/<button type="submit"[^>]*aria-label="Arrêter maintenant « Promo café »"[^>]*>Arrêter maintenant<\/button>/);
  expect(waiting).toContain(HELP);
  expect(waiting).toContain(`<input type="hidden" name="id" value="${ids.waiting}"/>`);
  expect(waiting).toContain(`<input type="hidden" name="espaceClientId" value="${f.ids.A}"/>`);
  expect(waiting).not.toContain("Réessayer");

  // La tâche plus récente d'un autre client ne compte pas : retrait en cours.
  const retrying = line(html, "Soldes d'hiver");
  expect(retrying).toContain("Arrêt en cours");
  expect(retrying).toMatch(/aria-label="Réessayer l'arrêt de « Soldes d'hiver »"[^>]*>Réessayer l'arrêt<\/button>/);
  expect(retrying).not.toContain("maintenant");
  expect(retrying).not.toContain(HELP);
  expect(retrying).not.toContain("Reste à l'écran");
});

it("isolation : B ne voit ni les diffusions de A ni le bouton", async () => {
  const html = await page("b");
  for (const secret of ["Promo café", "Soldes d'hiver", ids.waiting, ids.retrying, "Arrêter maintenant", HELP]) {
    expect(html).not.toContain(secret);
  }
});
