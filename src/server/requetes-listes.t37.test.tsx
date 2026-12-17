// T37 : le nombre de requêtes à la base de chaque page de liste ne dépend pas
// du nombre de lignes (jamais une requête par écran, par campagne…). Les VRAIES
// pages sont rendues (page → services → garde → session better-auth → base
// PGlite) avec un petit jeu de données, puis avec un plus grand ; on compte les
// requêtes envoyées à la base. Seuls `next/*` sont simulés. Aucune durée n'est
// mesurée ici (les mesures sont dans docs/decisions.md, « T37 »).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, queries: [] as { query: string; params: unknown[] }[] }));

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

const SMALL = 2;
const LARGE = 9;

let f: AuthFixture;
let storageDir: string;
const first = { screen: "", campaign: "" };

/** Ajoute les lignes n° `from` à `to - 1` de chaque liste : client A, client B (écran, média) et autres clients. */
async function grow(from: number, to: number) {
  const { db } = f.handle;
  const { A, B } = f.ids;
  const now = Date.now();
  for (let i = from; i < to; i++) {
    const at = new Date(now - (100 - i) * 60_000);
    const [resto] = await db.insert(restaurants).values({ clientId: A, name: `Resto ${i}` }).returning();
    await db.insert(userRestaurants).values({ userId: f.ids.userB, restaurantId: resto!.id, clientId: A });
    const [visuel] = await db
      .insert(media)
      .values({ clientId: A, name: `Visuel ${i}`, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: 900 + i })
      .returning();
    const [bloque] = await db
      .insert(media)
      .values({ clientId: A, name: `Bloqué ${i}`, type: "image", sizeBytes: 10, mimeType: "image/png", deletingAt: at })
      .returning();
    const [ecran] = await db
      .insert(screens)
      .values({
        clientId: A,
        restaurantId: resto!.id,
        name: `Écran ${i}`,
        xiboDisplayId: 100 + i,
        xiboDisplayGroupId: 200 + i,
        xiboPlaylistId: 300 + i,
        lastSeenAt: new Date(now),
      })
      .returning();
    await db.insert(screens).values({ name: `Libre ${i}`, xiboDisplayId: 500 + i });
    const screenId = ecran!.id;
    const mediaId = visuel!.id;
    first.screen ||= screenId;
    await db.insert(screenItems).values([0, 1].map((position) => ({ screenId: first.screen, mediaId, position: i * 2 + position })));
    if (screenId !== first.screen) await db.insert(screenItems).values({ screenId, mediaId, position: 0 });
    const [campagne] = await db
      .insert(campaigns)
      .values({ clientId: A, name: `Campagne ${i}`, frequency: "daily", allDay: true, startDate: "2025-01-01", mode: "replace" })
      .returning();
    first.campaign ||= campagne!.id;
    // Chaque campagne a au moins un média et un écran ; la première grossit aussi.
    for (const campaignId of new Set([campagne!.id, first.campaign])) {
      await db.insert(campaignMedia).values({ campaignId, mediaId, position: i });
      await db.insert(campaignScreens).values({ campaignId, screenId });
    }
    for (const [status, hours] of [["active", 1], ["ended", -1]] as const) {
      const [diffusion] = await db
        .insert(expressBroadcasts)
        .values({
          clientId: A,
          mediaId,
          status,
          startsAt: new Date(now - 2 * 3_600_000 + i),
          endsAt: new Date(now + hours * 3_600_000),
        })
        .returning();
      await db.insert(expressBroadcastScreens).values({ broadcastId: diffusion!.id, screenId });
      await db.insert(jobs).values({ clientId: A, type: "sync_express", status: "failed", payload: { broadcastId: diffusion!.id } });
    }
    const [tache] = await db
      .insert(jobs)
      .values({ clientId: A, type: "sync_campaign", status: "failed", payload: { campaignId: campagne!.id }, createdAt: at })
      .returning();
    const admin = { createdByRole: "admin", clientId: A, payload: { screenId } } as const;
    await db.insert(jobs).values([
      { ...admin, type: "prepare_screen", status: "succeeded" },
      { ...admin, type: "reconcile", status: "succeeded" },
      { clientId: A, type: "publish", status: "succeeded", payload: { screenId } },
      { clientId: A, type: "screenshot", status: "failed", payload: { screenId } },
      { clientId: A, type: "upload_media", status: "succeeded", payload: { mediaId } },
      { clientId: A, type: "delete_media", status: "failed", payload: { mediaId: bloque!.id } },
    ]);
    const alerte = { clientId: A, message: "technique", createdAt: at } as const;
    await db.insert(alerts).values([
      { ...alerte, type: "screen_offline", targetType: "screen", targetId: screenId, details: { screenId } },
      { ...alerte, type: "job_failed", targetType: "job", targetId: `m-${i}`, details: { jobType: "upload_media", mediaId } },
      { ...alerte, type: "job_failed", targetType: "job", targetId: tache!.id, details: { jobType: "sync_campaign" } },
      { ...alerte, type: "reconcile_drift", targetType: "reconcile", targetId: `${screenId}:x`, adminOnly: true, details: { screenId } },
    ]);
    await db.insert(auditLog).values({ actorUserId: f.ids.userA, clientId: A, action: `action.${i}`, targetType: "test" });
    const [autre] = await db.insert(clients).values({ name: `Client ${i}` }).returning();
    await db.insert(restaurants).values({ clientId: autre!.id, name: "Unique" });
    await db.insert(users).values({ email: `u${i}@example.com`, name: `U${i}`, role: "client", clientId: autre!.id });
    await db.insert(screens).values({ clientId: i % 2 ? B : autre!.id, name: `Ailleurs ${i}`, xiboDisplayId: 700 + i });
  }
}

type Who = "a" | "gerant" | "admin";
interface ListPage {
  name: string;
  who: Who[];
  render: () => Promise<ReactElement>;
  /** Nom attendu dans la page pour la ligne `i` : prouve que la liste a vraiment grandi. */
  row: (i: number) => string;
}

const none = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
const id = (value: string) => ({ ...none, params: Promise.resolve({ id: value }) });
const client: Who[] = ["a", "gerant"];
const PAGES: ListPage[] = [
  { name: "Mes écrans", who: client, row: (i) => `Écran ${i}`, render: async () => (await import("@/app/(client)/ecrans/page")).default(none) },
  {
    name: "Modifier un écran",
    who: client,
    row: (i) => `Visuel ${i}`,
    render: async () => (await import("@/app/(client)/ecrans/[id]/page")).default(id(first.screen)),
  },
  { name: "Médiathèque", who: client, row: (i) => `Visuel ${i}`, render: async () => (await import("@/app/(client)/mediatheque/page")).default(none) },
  { name: "Campagnes", who: client, row: (i) => `Campagne ${i}`, render: async () => (await import("@/app/(client)/campagnes/page")).default(none) },
  {
    name: "Nouvelle campagne",
    who: client,
    row: (i) => `Écran ${i}`,
    render: async () => (await import("@/app/(client)/campagnes/nouvelle/page")).default(),
  },
  {
    name: "Modifier une campagne",
    who: client,
    row: (i) => `Visuel ${i}`,
    render: async () => (await import("@/app/(client)/campagnes/[id]/modifier/page")).default(id(first.campaign)),
  },
  {
    name: "Diffusion express",
    who: client,
    row: (i) => `Visuel ${i}`,
    render: async () => (await import("@/app/(client)/diffusion-express/page")).default(),
  },
  { name: "Planning", who: client, row: (i) => `Campagne ${i}`, render: async () => (await import("@/app/(client)/planning/page")).default(none) },
  { name: "Alertes", who: client, row: (i) => `Écran ${i}`, render: async () => (await import("@/app/(client)/alertes/page")).default() },
  { name: "Tableau de bord (avec alertes)", who: ["admin"], row: (i) => `Client ${i}`, render: async () => (await import("@/app/admin/page")).default(none) },
  { name: "Clients", who: ["admin"], row: (i) => `Client ${i}`, render: async () => (await import("@/app/admin/clients/page")).default(none) },
  {
    name: "Fiche d'un client (ses écrans)",
    who: ["admin"],
    row: (i) => `Écran ${i}`,
    render: async () => (await import("@/app/admin/clients/[id]/page")).default(id(f.ids.A)),
  },
  {
    name: "Fiche d'un écran",
    who: ["admin"],
    row: (i) => `Client ${i}`,
    render: async () => (await import("@/app/admin/ecrans/[id]/page")).default(id(first.screen)),
  },
  { name: "Écarts avec Xibo", who: ["admin"], row: (i) => `Écran ${i}`, render: async () => (await import("@/app/admin/ecarts/page")).default() },
  { name: "Journal", who: ["admin"], row: (i) => `action.${i}`, render: async () => (await import("@/app/admin/journal/page")).default(none) },
];

const cases = PAGES.flatMap((page) => page.who.map((who) => ({ key: `${page.name} (${who})`, page, who })));
const sessions = {} as Record<Who, Headers>;
const measured = { small: new Map<string, LoggedQuery[]>(), large: new Map<string, LoggedQuery[]>() };
const html = new Map<string, string>();

async function measure(into: Map<string, LoggedQuery[]>) {
  for (const { key, page, who } of cases) {
    state.headers = sessions[who];
    state.queries.length = 0;
    html.set(key, renderToStaticMarkup(await page.render()));
    into.set(key, [...state.queries]);
  }
}

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t37-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  const { db } = f.handle;
  // Même base, vue par un second client Drizzle qui note chaque requête envoyée.
  state.handle = { ...f.handle, db: withQueryLog(db, state.queries).db };
  // Le compte B devient un gérant du client A, limité aux restaurants créés par `grow`.
  await db.update(users).set({ clientId: f.ids.A, limitedToRestaurants: true }).where(eq(users.id, f.ids.userB));
  sessions.a = await f.login("a");
  sessions.gerant = await f.login("b");
  sessions.admin = await f.login("admin");
  await grow(0, SMALL);
  await measure(measured.small);
  await grow(SMALL, LARGE);
  await measure(measured.large);
}, 180_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

describe("T37 — nombre de requêtes constant sur les pages de liste", () => {
  it.each(cases)("$key : autant de requêtes pour 2 lignes que pour 9", ({ key, page }) => {
    const small = measured.small.get(key)!;
    const large = measured.large.get(key)!;
    // La page montre bien la dernière ligne ajoutée (sinon la comparaison ne prouverait rien).
    expect(html.get(key)).toContain(page.row(LARGE - 1));
    expect(small.length).toBeGreaterThan(0);
    // Comparaison des requêtes elles-mêmes (listes de paramètres réduites) : un échec montre laquelle se répète.
    const shape = (queries: LoggedQuery[]) => queries.map(({ query }) => query.replace(/\$\d+(, \$\d+)*/g, "$")).sort();
    expect(shape(large)).toEqual(shape(small));
    expect(large.length).toBe(small.length);
  });
});
