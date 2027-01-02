// QA T77b, accueil : isolation du gérant (page complète de chaque compte), bornes
// d'heures, minuit, changement d'heure de mars, écran déplacé, noms piégeux.
// Même montage que `accueil.t77b.test.tsx`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  campaigns,
  campaignScreens,
  campaignXiboEvents,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { createDataAccess, type AccessContext } from "@/server/auth";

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
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Jeudi 26 novembre 2026, 10:30 à Paris. */
const NOW = new Date("2026-11-26T09:30:00Z");

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", nation: "", vitrine: "", bar: "", terrasse: "", four: "", promo: "", soupe: "", painB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t77b-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(jobs);
  await db.delete(campaignXiboEvents);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string) =>
    (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  ids.nation = await resto(f.ids.B, "Nation");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n, xiboDisplayGroupId: 200 + n, lastSeenAt: NOW }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 3);
  ids.four = await screen(f.ids.B, ids.nation, "Four secret", 4);
  const visuel = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await visuel(f.ids.A, "Promo café", 11);
  ids.soupe = await visuel(f.ids.A, "Soupe", 13);
  ids.painB = await visuel(f.ids.B, "Pain secret", 12);
});

let rank = 0;
async function campaign(name: string, screenIds: string[], startTime: string, endTime: string, over: Partial<typeof campaigns.$inferInsert> = {}) {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({
      clientId: f.ids.A,
      name,
      frequency: "daily",
      startTime,
      endTime,
      startDate: "2026-11-01",
      mode: "replace",
      createdAt: new Date(Date.UTC(2026, 10, 1) + rank++ * 60_000),
      ...over,
    })
    .returning();
  if (screenIds.length > 0) await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: row!.id, screenId })));
  return row!.id;
}
async function express(screenIds: string[], startsAt: string, endsAt: string, over: Partial<typeof expressBroadcasts.$inferInsert> = {}) {
  const { db } = f.handle;
  const [row] = await db
    .insert(expressBroadcasts)
    .values({ clientId: f.ids.A, mediaId: ids.promo, status: "active", startsAt: new Date(startsAt), endsAt: new Date(endsAt), ...over })
    .returning();
  await db.insert(expressBroadcastScreens).values(screenIds.map((screenId) => ({ broadcastId: row!.id, screenId })));
  return row!.id;
}

async function as(who: "a" | "b" | "admin") {
  state.headers = await f.login(who);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
async function render(): Promise<string> {
  const { default: Page } = await import("./(client)/ecrans/page");
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}

/** Texte de contenu de chaque carte, par nom d'écran. */
function cards(html: string): Record<string, string> {
  return Object.fromEntries(
    [...html.matchAll(/<article data-testid="carte-ecran".*?<\/article>/g)].map(([card]) => [
      visible(/<h[23][^>]*>(.*?)<\/h[23]>/.exec(card)![1]!),
      visible(/<p data-testid="contenu-ecran"[^>]*>(.*?)<\/p>/.exec(card)![1]!),
    ]),
  );
}
/** Tâche de la diffusion (la dernière, sauf `over.createdAt`). */
async function expressJob(broadcastId: string, status: "pending" | "failed" | "succeeded", payload: Record<string, unknown> = {}, over: Partial<typeof jobs.$inferInsert> = {}) {
  await f.handle.db.insert(jobs).values({ clientId: f.ids.A, type: "sync_express", status, payload: { broadcastId, ...payload }, ...over });
}
/** L'écran est repris à la diffusion à 10:20. */
async function takeBack(broadcastId: string, screenId: string) {
  await f.handle.db
    .update(expressBroadcastScreens)
    .set({ releasedAt: new Date("2026-11-26T09:20:00Z") })
    .where(and(eq(expressBroadcastScreens.broadcastId, broadcastId), eq(expressBroadcastScreens.screenId, screenId)));
}
const FROM = "2026-11-26T09:00:00Z";
const TO = "2026-11-26T10:00:00Z";
const MAYBE = (name: string) => `Peut-être en ce moment : ${name} (mise à jour de l'écran pas encore confirmée)`;
const ON = (name: string) => `Au programme en ce moment : ${name}`;
const EMPTY = "Rien pour l'instant";
const PROMO = "Diffusion express : Promo café";

const OLD_FROM = "2026-11-26T09:00:00Z";
async function limitTo(...restaurantIds: string[]) {
  const { db } = f.handle;
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  for (const restaurantId of restaurantIds) await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId, clientId: f.ids.A });
  await as("a");
}
/** Ancienne sur Vitrine (Bastille) et Terrasse (Montmartre), reprise sur Vitrine, retrait pas abouti. */
async function oldBroadcast(over: Partial<typeof expressBroadcasts.$inferInsert> = {}, status: "pending" | "failed" | "succeeded" = "failed") {
  const id = await express([ids.vitrine, ids.terrasse], OLD_FROM, TO, { xiboEventId: 71, ...over });
  await takeBack(id, ids.vitrine);
  await expressJob(id, status);
  return id;
}
const noteOf = (html: string, name: string) => {
  const line = [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => m[0]).find((l) => l.includes(name))!;
  const found = /<p data-testid="note-creneau"[^>]*>(.*?)<\/p>/.exec(line);
  return found ? visible(found[1]!) : null;
};

describe("QA T77b — gérant : seulement SES écrans", () => {
  it("l'autre restaurant, les deux restaurants, aucun restaurant, l'équipe Tevee dans l'espace", async () => {
    const id = await oldBroadcast();
    await limitTo(ids.montmartre);
    const other = await render();
    expect(cards(other)).toEqual({ Terrasse: ON(PROMO) });
    for (const secret of ["Vitrine", "Bastille", "Peut-être", "Remplace", ids.vitrine, ids.bastille]) expect(other).not.toContain(secret);

    await limitTo(ids.bastille, ids.montmartre);
    expect(cards(await render())).toEqual({ Bar: EMPTY, Terrasse: ON(PROMO), Vitrine: MAYBE(PROMO) });

    await limitTo();
    const none = await render();
    expect(cards(none)).toEqual({});
    expect(none).not.toMatch(/Promo café|Vitrine|Terrasse/);

    await as("admin");
    const session = (await f.service.getSession(state.headers))!;
    await f.service.openClientSpace(session, f.ids.A);
    expect(cards(await render()).Vitrine).toBe(MAYBE(PROMO));
    await f.service.openClientSpace((await f.service.getSession(state.headers))!, f.ids.B);
    const b = await render();
    expect(b).not.toMatch(/Promo café|Vitrine|Peut-être/);
    expect(b).not.toContain(id);
  });

  it("écran changé de restaurant après la reprise : suivi par son nouveau gérant, plus par l'ancien", async () => {
    await oldBroadcast();
    const [quai] = await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Quai" }).returning();
    await f.handle.db.update(screens).set({ restaurantId: quai!.id }).where(eq(screens.id, ids.vitrine));
    await limitTo(ids.bastille);
    expect(await render()).not.toMatch(/Promo café|Vitrine|Quai/);
    await limitTo(quai!.id);
    expect(cards(await render())).toEqual({ Vitrine: MAYBE(PROMO) });
  });

  it("écran parti chez un autre client : ni l'ancien gérant, ni le nouveau client ne voient la diffusion", async () => {
    await oldBroadcast();
    await f.handle.db.update(screens).set({ clientId: f.ids.B, restaurantId: ids.nation }).where(eq(screens.id, ids.vitrine));
    await limitTo(ids.bastille);
    expect(await render()).not.toMatch(/Promo café|Vitrine/);
    await as("b");
    expect(cards(await render())).toEqual({ "Four secret": EMPTY, Vitrine: EMPTY });
  });

  it("deux anciennes du même visuel : dites une fois ; la nouvelle du même visuel : sans « peut-être »", async () => {
    await oldBroadcast();
    await oldBroadcast({ xiboEventId: 74 });
    await limitTo(ids.bastille);
    expect(cards(await render()).Vitrine).toBe(MAYBE(PROMO));
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { xiboEventId: 75 });
    expect(cards(await render()).Vitrine).toBe(ON(PROMO));
  });

  it("bornes : dite à la seconde du début, plus à celle de la fin, comme pour le responsable", async () => {
    await oldBroadcast();
    for (const [now, maybe] of [["2026-11-26T09:59:59Z", true], [TO, false]] as const) {
      vi.setSystemTime(new Date(now));
      await f.handle.db.update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userA));
      await as("a");
      const owner = cards(await render()).Vitrine;
      expect(owner).toBe(maybe ? MAYBE(PROMO) : EMPTY);
      await limitTo(ids.bastille);
      expect(cards(await render()).Vitrine).toBe(owner);
    }
    const data = createDataAccess(f.handle.db);
    const ctx: AccessContext = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [ids.bastille] };
    expect(await data.expressBroadcasts.takenBackNow(ctx, new Date(OLD_FROM))).toHaveLength(1);
    expect(await data.expressBroadcasts.takenBackNow(ctx, new Date(Date.parse(OLD_FROM) - 1))).toEqual([]);
  });

  it("passe minuit : encore annoncée à 00:30 (Paris)", async () => {
    const id = await express([ids.vitrine, ids.terrasse], "2026-11-26T22:00:00Z", "2026-11-27T00:00:00Z", { xiboEventId: 76 });
    await f.handle.db.update(expressBroadcastScreens).set({ releasedAt: new Date("2026-11-26T22:30:00Z") }).where(eq(expressBroadcastScreens.screenId, ids.vitrine));
    await expressJob(id, "failed");
    vi.setSystemTime(new Date("2026-11-26T23:30:00Z"));
    await limitTo(ids.bastille);
    expect(cards(await render()).Vitrine).toBe(MAYBE(PROMO));
  });
});

describe("QA T77b — mention « Passe devant tout »", () => {
  it("noms piégeux ($&, accolades, balise) écrits tels quels ; aucune autre campagne citée", async () => {
    const name = "Menu $& {names} <b>50 %</b>";
    await campaign(name, [ids.bar], "09:00", "12:00");
    await express([ids.bar], FROM, TO);
    await as("a");
    const html = await render();
    expect(html).toContain(`Passe devant tout, y compris\u00a0: ${name}.`);
  });

  it("nuit du passage à l'heure d'été : dite seulement tant que la diffusion est en cours", async () => {
    await campaign("Nuit", [ids.bar], "01:00", "05:00", { startDate: "2027-03-28" });
    await express([ids.bar], "2027-03-28T00:30:00Z", "2027-03-28T01:30:00Z"); // 01:30 → 03:30
    for (const [now, said] of [["2027-03-28T00:59:00Z", true], ["2027-03-28T01:29:00Z", true], ["2027-03-28T01:30:00Z", false]] as const) {
      vi.setSystemTime(new Date(now));
      await as("a");
      expect(noteOf(await render(), "Promo café")).toBe(said ? "Passe devant tout, y compris : Nuit." : null);
    }
  });

  it("une autre diffusion de la journée, déjà finie : pas de mention sur elle", async () => {
    await campaign("Matinée", [ids.bar], "07:00", "12:00");
    await express([ids.bar], "2026-11-26T07:00:00Z", "2026-11-26T08:00:00Z", { status: "ended", mediaId: ids.soupe });
    await express([ids.bar], FROM, TO);
    await as("a");
    const html = await render();
    expect(noteOf(html, "Soupe")).toBeNull();
    expect(noteOf(html, "Promo café")).toBe("Passe devant tout, y compris : Matinée.");
  });

  it("gérant dont un écran partagé porte une campagne d'un autre restaurant : ni nom, ni compte", async () => {
    await campaign("Secret Montmartre", [ids.terrasse], "09:00", "12:00");
    await express([ids.vitrine, ids.terrasse], FROM, TO);
    await limitTo(ids.bastille);
    const html = await render();
    expect(noteOf(html, "Promo café")).toBeNull();
    expect(html).not.toContain("Secret");
  });
});
