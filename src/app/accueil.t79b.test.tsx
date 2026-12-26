// T79b, accueil « Aujourd'hui sur vos écrans » : (1) « Remplace une diffusion
// express plus ancienne » seulement si l'ancienne passait encore sur l'écran
// quand la plus récente a commencé ; (2) liste « Passe devant tout, y
// compris : … » bornée (3 noms, puis « et N autres »). Pages rendues côté
// serveur de bout en bout (page → garde → session → base PGlite), comme
// `accueil.t77b` ; horloge figée au jeudi 26 novembre 2026, 10:30 à Paris.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { campaigns, campaignScreens, expressBroadcasts, expressBroadcastScreens, jobs, media, restaurants, screens, sessions, users } from "@/server/db/schema";
import { nameList } from "@/server/planning/load";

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
const ids = { vitrine: "", bar: "", terrasse: "", four: "", promo: "", soupe: "", tarte: "", painB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t79b-"));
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
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string) => (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  const home = { [f.ids.A]: await resto(f.ids.A, "Bastille"), [f.ids.B]: await resto(f.ids.B, "Nation") };
  const screen = async (clientId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId: home[clientId], name, xiboDisplayId: n, xiboDisplayGroupId: 200 + n, lastSeenAt: NOW })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 3);
  ids.four = await screen(f.ids.B, "Four secret", 4);
  const visuel = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await visuel(f.ids.A, "Promo café", 11);
  ids.soupe = await visuel(f.ids.A, "Soupe", 13);
  ids.tarte = await visuel(f.ids.A, "Tarte", 14);
  ids.painB = await visuel(f.ids.B, "Pain secret", 12);
});

let rank = 0;
async function campaign(name: string, screenIds: string[], clientId = f.ids.A) {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({
      clientId,
      name,
      frequency: "daily",
      startTime: "09:00",
      endTime: "12:00",
      startDate: "2026-11-01",
      mode: "replace",
      createdAt: new Date(Date.UTC(2026, 10, 1) + rank++ * 60_000),
    })
    .returning();
  await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: row!.id, screenId })));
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
/** Écran repris à la diffusion à `at` (heure de début de celle qui le reprend), retrait abouti. */
async function takeBack(broadcastId: string, screenId: string, at: string) {
  const { db } = f.handle;
  await db
    .update(expressBroadcastScreens)
    .set({ releasedAt: new Date(at) })
    .where(and(eq(expressBroadcastScreens.broadcastId, broadcastId), eq(expressBroadcastScreens.screenId, screenId)));
  await db.insert(jobs).values({ clientId: f.ids.A, type: "sync_express", status: "succeeded", payload: { broadcastId }, createdAt: new Date(at) });
}

async function as(who: "a" | "b") {
  state.headers = await f.login(who);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
async function render(): Promise<string> {
  const { default: Page } = await import("./(client)/ecrans/page");
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
/** Note du créneau du jour qui porte `name`, texte visible (null : pas de note). */
const note = (html: string, name: string) => {
  const line = [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => m[0]).find((l) => l.includes(name));
  expect(line, `créneau « ${name} »`).toBeDefined();
  const found = /<p data-testid="note-creneau"[^>]*>(.*?)<\/p>/.exec(line!);
  return found ? visible(found[1]!) : null;
};

const FROM = "2026-11-26T09:00:00Z";
const TO = "2026-11-26T10:00:00Z";
const REPLACES = "Remplace une diffusion express plus ancienne sur : Vitrine.";

describe("« Remplace une diffusion express plus ancienne » : seulement si l'ancienne passait encore sur l'écran à la reprise", () => {
  it("ancienne retirée de Vitrine plus tôt par une autre (finie depuis) : la plus récente ne la remplace pas", async () => {
    // 10:00 Promo sur Vitrine et Terrasse ; 10:10 Tarte reprend Vitrine jusqu'à 10:15 ; 10:20 Soupe sur Vitrine.
    const old = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71 });
    await takeBack(old, ids.vitrine, "2026-11-26T09:10:00Z");
    await express([ids.vitrine], "2026-11-26T09:10:00Z", "2026-11-26T09:15:00Z", { mediaId: ids.tarte, status: "ended" });
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBeNull();
    expect(html).not.toContain("Remplace");
    await f.handle.db.update(users).set({ locale: "en" });
    await as("a");
    expect(await render()).not.toContain("Replaces an older");
  });

  it("témoin : la même ancienne, reprise par la plus récente à son début : la mention est là", async () => {
    const old = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71 });
    await takeBack(old, ids.vitrine, "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    expect(note(await render(), "Soupe")).toBe(REPLACES);
  });

  it("deux anciennes : celle qui passait encore à la reprise compte, pas celle retirée avant", async () => {
    // 10:00 Promo (Vitrine, Terrasse) ; 10:10 Tarte (Vitrine, Bar) reprend Vitrine ; 10:20 Soupe reprend Vitrine à Tarte.
    const promo = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71 });
    await takeBack(promo, ids.vitrine, "2026-11-26T09:10:00Z");
    const tarte = await express([ids.vitrine, ids.bar], "2026-11-26T09:10:00Z", TO, { mediaId: ids.tarte, xiboEventId: 73 });
    await takeBack(tarte, ids.vitrine, "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBe(REPLACES);
    // Tarte a repris Vitrine à Promo, mais n'y passe plus : rien sur sa ligne.
    expect(note(html, "Tarte")).toBeNull();
    // Tarte, la seule ancienne à vraiment passer sur Vitrine à 10:20, finie entre-temps : plus rien à dire.
    await f.handle.db.update(expressBroadcasts).set({ status: "cancelled", cancelReason: "replaced", xiboEventId: null }).where(eq(expressBroadcasts.id, tarte));
    expect(note(await render(), "Soupe")).toBeNull();
  });

  it("isolation : un autre client ne voit rien, et ses diffusions ne comptent pas pour A", async () => {
    const old = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71 });
    await takeBack(old, ids.vitrine, "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    // Client B : une diffusion reprise sur son écran à 10:20 elle aussi.
    const oldB = await express([ids.four], FROM, TO, { clientId: f.ids.B, mediaId: ids.painB, xiboEventId: 81 });
    await takeBack(oldB, ids.four, "2026-11-26T09:20:00Z");
    await as("b");
    const other = await render();
    for (const secret of ["Remplace", "Vitrine", "Soupe", "Promo café", ids.vitrine]) expect(other).not.toContain(secret);
    await as("a");
    const own = await render();
    expect(note(own, "Soupe")).toBe(REPLACES);
    for (const secret of ["Four secret", "Pain secret", ids.four]) expect(own).not.toContain(secret);
  });
});

describe("« Passe devant tout, y compris : … » : trois noms au plus", () => {
  /** Campagnes en cours sur Bar, listées dans l'ordre donné (la plus récente d'abord). */
  async function onBar(names: string[]) {
    for (const name of [...names].reverse()) await campaign(name, [ids.bar]);
    await express([ids.bar], FROM, TO);
  }

  it.each([
    [["Aube", "Brunch", "Déjeuner"], "Passe devant tout, y compris : Aube, Brunch, Déjeuner.", "Plays ahead of everything, including: Aube, Brunch, Déjeuner."],
    [["Aube", "Brunch", "Déjeuner", "Goûter"], "Passe devant tout, y compris : Aube, Brunch, Déjeuner et 1 autre.", "Plays ahead of everything, including: Aube, Brunch, Déjeuner and 1 other."],
    [
      ["Aube", "Brunch", "Déjeuner", "Goûter", "Soirée"],
      "Passe devant tout, y compris : Aube, Brunch, Déjeuner et 2 autres.",
      "Plays ahead of everything, including: Aube, Brunch, Déjeuner and 2 others.",
    ],
  ])("%j", async (names, frText, enText) => {
    await onBar(names);
    await as("a");
    expect(note(await render(), "Promo café")).toBe(frText);
    await f.handle.db.update(users).set({ locale: "en" });
    await as("a");
    expect(note(await render(), "Promo café")).toBe(enText);
  });

  it("douze campagnes au nom très long : la note reste courte", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Campagne ${String(i + 10)} ${"x".repeat(60)}`);
    await onBar(names);
    await as("a");
    const text = note(await render(), "Promo café")!;
    expect(text).toBe(`Passe devant tout, y compris : ${names.slice(0, 3).join(", ")} et 9 autres.`);
    for (const hidden of names.slice(3)) expect(text).not.toContain(hidden);
  });

  it("même borne pour la liste des écrans repris : trois noms, puis le nombre des suivants, au singulier ou au pluriel", () => {
    expect(nameList("fr", ["Bar", "Terrasse", "Vitrine", "Cuisine", "Salle"])).toBe("Bar, Terrasse, Vitrine et 2 autres");
    expect(nameList("en", ["Bar", "Terrasse", "Vitrine", "Cuisine"])).toBe("Bar, Terrasse, Vitrine and 1 other");
    expect(nameList("fr", ["Bar"])).toBe("Bar");
    expect(nameList("en", [])).toBe("");
  });
});
