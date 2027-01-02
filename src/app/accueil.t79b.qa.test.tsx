// T79b QA, accueil « Aujourd'hui sur vos écrans » : cas limites des mentions
// « Remplace une diffusion express plus ancienne sur : … » et « Passe devant
// tout, y compris : … ». Pages rendues côté serveur de bout en bout (page →
// garde → session → base PGlite), comme `accueil.t79b` : diffusions qui se
// suivent à la minute près, changements d'heure (dernier dimanche d'octobre et
// de mars), annulation juste avant la reprise, deux clients, exactement 3 / 4
// / 5 noms, noms très longs ou avec emojis, anglais, mots interdits.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { campaigns, campaignScreens, expressBroadcasts, expressBroadcastScreens, jobs, media, restaurants, screens, sessions, users } from "@/server/db/schema";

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
const ids = {
  vitrine: "",
  bar: "",
  terrasse: "",
  cuisine: "",
  salle: "",
  four: "",
  comptoirB: "",
  promo: "",
  soupe: "",
  tarte: "",
  painB: "",
  brioche: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t79b-qa-"));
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

/** Remet la base à neuf, horloge figée à `now`. */
async function reset(now: Date) {
  vi.useFakeTimers({ toFake: ["Date"], now });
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
        .values({ clientId, restaurantId: home[clientId], name, xiboDisplayId: n, xiboDisplayGroupId: 200 + n, lastSeenAt: now })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 3);
  ids.cuisine = await screen(f.ids.A, "Cuisine", 5);
  ids.salle = await screen(f.ids.A, "Salle", 6);
  ids.four = await screen(f.ids.B, "Four secret", 4);
  ids.comptoirB = await screen(f.ids.B, "Comptoir secret", 7);
  const visuel = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await visuel(f.ids.A, "Promo café", 11);
  ids.soupe = await visuel(f.ids.A, "Soupe", 13);
  ids.tarte = await visuel(f.ids.A, "Tarte", 14);
  ids.painB = await visuel(f.ids.B, "Pain secret", 12);
  ids.brioche = await visuel(f.ids.B, "Brioche secrète", 15);
}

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
async function takeBack(broadcastId: string, screenIds: string[], at: string, clientId = f.ids.A) {
  const { db } = f.handle;
  for (const screenId of screenIds) {
    await db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date(at) })
      .where(and(eq(expressBroadcastScreens.broadcastId, broadcastId), eq(expressBroadcastScreens.screenId, screenId)));
  }
  await db.insert(jobs).values({ clientId, type: "sync_express", status: "succeeded", payload: { broadcastId }, createdAt: new Date(at) });
}

async function as(who: "a" | "b", locale: "fr" | "en" = "fr") {
  await f.handle.db.update(users).set({ locale });
  state.headers = await f.login(who);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
async function render(): Promise<string> {
  const { default: Page } = await import("./(client)/ecrans/page");
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
const lines = (html: string) => [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => m[0]);
/** Note du créneau du jour qui porte `name`, texte visible (null : pas de note). */
const note = (html: string, name: string) => {
  const line = lines(html).find((l) => l.includes(name));
  expect(line, `créneau « ${name} »`).toBeDefined();
  const found = /<p data-testid="note-creneau"[^>]*>(.*?)<\/p>/.exec(line!);
  return found ? visible(found[1]!) : null;
};
/** Toutes les notes de créneau de la page. */
const notes = (html: string) => [...html.matchAll(/<p data-testid="note-creneau"[^>]*>(.*?)<\/p>/g)].map((m) => visible(m[1]!));

const REPLACES = (names: string) => `Remplace une diffusion express plus ancienne sur : ${names}.`;
const REPLACES_EN = (names: string) => `Replaces an older express broadcast on: ${names}.`;
/** Jargon jamais montré à un commerçant. */
const JARGON = /xibo|layout|event|token|\b500\b|\/api\/|undefined|null|NaN|\[object|uuid|display ?group|sync_express|releasedAt|handedOver/i;

describe("T79b QA — diffusions qui se suivent à la minute près", () => {
  beforeEach(() => reset(NOW));

  it("ancienne reprise sur Vitrine à 10:10 par une diffusion finie pile à 10:20, nouvelle à 10:20 : aucune mention", async () => {
    const old = await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine], "2026-11-26T09:10:00Z");
    // Tarte : 10:10 → 10:20 sur Vitrine, finie (fin réelle, pas une reprise).
    await express([ids.vitrine], "2026-11-26T09:10:00Z", "2026-11-26T09:20:00Z", { mediaId: ids.tarte, status: "ended" });
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBeNull();
    expect(html).not.toContain("Remplace");
  });

  it("reprise une milliseconde après la fin de l'ancienne sur cet écran : aucune mention", async () => {
    const old = await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine], "2026-11-26T09:20:00.000Z");
    await express([ids.vitrine], "2026-11-26T09:20:00.001Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    expect(note(await render(), "Soupe")).toBeNull();
  });

  it("deux reprises de la même ancienne à des minutes différentes : chacune ne cite que son écran", async () => {
    // Promo (Vitrine, Bar, Terrasse) ; 10:05 Tarte reprend Bar ; 10:20 Soupe reprend Vitrine.
    const old = await express([ids.vitrine, ids.bar, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.bar], "2026-11-26T09:05:00Z");
    await express([ids.bar], "2026-11-26T09:05:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.tarte, xiboEventId: 73 });
    await takeBack(old, [ids.vitrine], "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Tarte")).toBe(REPLACES("Bar"));
    expect(note(html, "Soupe")).toBe(REPLACES("Vitrine"));
  });

  it("la plus récente reprise à son tour sur Vitrine (encore sur Bar) : elle ne cite plus Vitrine, celle qui l'a reprise oui", async () => {
    // Promo (Vitrine, Bar, Terrasse) ; 10:20 Soupe reprend Vitrine et Bar ; 10:25 Tarte reprend Vitrine à Soupe.
    const old = await express([ids.vitrine, ids.bar, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine, ids.bar], "2026-11-26T09:20:00Z");
    const soupe = await express([ids.vitrine, ids.bar], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await takeBack(soupe, [ids.vitrine], "2026-11-26T09:25:00Z");
    await express([ids.vitrine], "2026-11-26T09:25:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.tarte, xiboEventId: 73 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBe(REPLACES("Bar"));
    expect(note(html, "Tarte")).toBe(REPLACES("Vitrine"));
  });
});

describe("T79b QA — annulation juste avant la reprise", () => {
  beforeEach(() => reset(NOW));

  it("ancienne arrêtée par le commerçant à 10:19, nouvelle sur Vitrine à 10:20 : aucune mention", async () => {
    await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", {
      status: "cancelled",
      xiboEventId: null,
    });
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBeNull();
    expect(html).not.toContain("Remplace");
  });

  it("celle qui a repris Vitrine à 10:20 annulée ensuite ; une autre à 10:28 : l'ancienne n'y passait plus, aucune mention", async () => {
    const old = await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine], "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, status: "cancelled", xiboEventId: null });
    await express([ids.vitrine], "2026-11-26T09:28:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.tarte, xiboEventId: 73 });
    await as("a");
    const html = await render();
    expect(note(html, "Tarte")).toBeNull();
    expect(html).not.toContain("Remplace");
  });

  it("ancienne encore en cours ailleurs, mais retrait sur Vitrine pas encore confirmé : pas de « Remplace » (elle y est peut-être encore)", async () => {
    const old = await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await f.handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-26T09:20:00Z") })
      .where(and(eq(expressBroadcastScreens.broadcastId, old), eq(expressBroadcastScreens.screenId, ids.vitrine)));
    await f.handle.db
      .insert(jobs)
      .values({ clientId: f.ids.A, type: "sync_express", status: "running", payload: { broadcastId: old }, createdAt: new Date("2026-11-26T09:20:00Z") });
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    expect(note(await render(), "Soupe") ?? "").not.toContain("Remplace");
  });
});

describe("T79b QA — changements d'heure (Europe/Paris)", () => {
  it("dimanche 25 octobre 2026, heure répétée : reprise à 02:15 (hiver) après un retrait à 02:20 (été) : aucune mention", async () => {
    // Maintenant : 02:30 heure d'hiver (01:30 UTC). Promo depuis 02:10 heure d'été (00:10 UTC).
    await reset(new Date("2026-10-25T01:30:00Z"));
    const old = await express([ids.vitrine, ids.terrasse], "2026-10-25T00:10:00Z", "2026-10-25T03:00:00Z", { xiboEventId: 71 });
    // 02:20 heure d'été : Tarte reprend Vitrine, jusqu'à 02:30 heure d'été.
    await takeBack(old, [ids.vitrine], "2026-10-25T00:20:00Z");
    await express([ids.vitrine], "2026-10-25T00:20:00Z", "2026-10-25T00:30:00Z", { mediaId: ids.tarte, status: "ended" });
    // 02:15 heure d'hiver (plus tôt à l'horloge murale, plus tard en vrai) : Soupe sur Vitrine.
    await express([ids.vitrine], "2026-10-25T01:15:00Z", "2026-10-25T03:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBeNull();
    expect(html).not.toContain("Remplace");
  });

  it("dimanche 25 octobre 2026, heure répétée : vraie reprise à 02:15 (hiver) d'une ancienne lancée à 02:40 (été) : mention, FR et EN", async () => {
    await reset(new Date("2026-10-25T01:30:00Z"));
    const old = await express([ids.vitrine, ids.terrasse], "2026-10-25T00:40:00Z", "2026-10-25T03:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine], "2026-10-25T01:15:00Z");
    await express([ids.vitrine], "2026-10-25T01:15:00Z", "2026-10-25T03:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    expect(note(await render(), "Soupe")).toBe(REPLACES("Vitrine"));
    await as("a", "en");
    expect(note(await render(), "Soupe")).toBe(REPLACES_EN("Vitrine"));
  });

  it("dimanche 28 mars 2027, heure sautée : retrait à 01:50 (hiver), nouvelle à 03:05 (été) : aucune mention ; reprise à 03:05 : mention", async () => {
    // Maintenant : 03:30 heure d'été (01:30 UTC). Promo depuis 01:30 heure d'hiver (00:30 UTC).
    await reset(new Date("2027-03-28T01:30:00Z"));
    const old = await express([ids.vitrine, ids.terrasse, ids.bar], "2027-03-28T00:30:00Z", "2027-03-28T03:00:00Z", { xiboEventId: 71 });
    await takeBack(old, [ids.vitrine], "2027-03-28T00:50:00Z");
    await express([ids.vitrine], "2027-03-28T00:50:00Z", "2027-03-28T01:00:00Z", { mediaId: ids.tarte, status: "ended" });
    await express([ids.vitrine], "2027-03-28T01:05:00Z", "2027-03-28T03:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    expect(note(await render(), "Soupe")).toBeNull();
    // La même Soupe reprend aussi Bar à 03:05 : là, l'ancienne passait encore.
    await takeBack(old, [ids.bar], "2027-03-28T01:05:00Z");
    const [soupe] = await f.handle.db.select({ id: expressBroadcasts.id }).from(expressBroadcasts).where(eq(expressBroadcasts.mediaId, ids.soupe));
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: soupe!.id, screenId: ids.bar });
    expect(note(await render(), "Soupe")).toBe(REPLACES("Bar"));
  });
});

describe("T79b QA — deux clients", () => {
  beforeEach(() => reset(NOW));

  it("même minute de reprise chez A et chez B : chacun ne voit que la sienne, avec ses écrans", async () => {
    const oldA = await express([ids.vitrine, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(oldA, [ids.vitrine], "2026-11-26T09:20:00Z");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    const oldB = await express([ids.four, ids.comptoirB], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", {
      clientId: f.ids.B,
      mediaId: ids.painB,
      xiboEventId: 81,
    });
    await takeBack(oldB, [ids.four], "2026-11-26T09:20:00Z", f.ids.B);
    await express([ids.four], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { clientId: f.ids.B, mediaId: ids.brioche, xiboEventId: 82 });
    await as("b");
    const htmlB = await render();
    expect(note(htmlB, "Brioche secrète")).toBe(REPLACES("Four secret"));
    for (const secret of ["Vitrine", "Terrasse", "Soupe", "Promo café", ids.vitrine, ids.soupe]) expect(htmlB).not.toContain(secret);
    await as("a");
    const htmlA = await render();
    expect(note(htmlA, "Soupe")).toBe(REPLACES("Vitrine"));
    for (const secret of ["Four secret", "Comptoir secret", "Pain secret", "Brioche secrète", ids.four]) expect(htmlA).not.toContain(secret);
  });

  it("l'ancienne de B (lien vers un écran de A qui ne devrait pas exister) ne crée aucune mention chez A", async () => {
    // Diffusion de B, liée par erreur à Vitrine (écran de A) et à son propre écran ; reprise sur Vitrine à 10:20.
    const oldB = await express([ids.vitrine, ids.four], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", {
      clientId: f.ids.B,
      mediaId: ids.painB,
      xiboEventId: 81,
    });
    await takeBack(oldB, [ids.vitrine], "2026-11-26T09:20:00Z", f.ids.B);
    await express([ids.vitrine], "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).toBeNull();
    for (const secret of ["Pain secret", "Four secret", ids.four]) expect(html).not.toContain(secret);
  });
});

describe("T79b QA — listes bornées sur la vraie page", () => {
  beforeEach(() => reset(NOW));

  /** Promo sur tous les écrans de A ; Soupe en reprend `taken` à 10:20. */
  async function takeOver(taken: string[]) {
    const all = [ids.vitrine, ids.bar, ids.terrasse, ids.cuisine, ids.salle];
    const old = await express(all, "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    await takeBack(old, taken, "2026-11-26T09:20:00Z");
    await express(taken, "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
  }
  const listed = (text: string | null) => /sur : (.*)\.$/.exec(text ?? "")?.[1] ?? "";

  it("exactement 3 écrans repris : les trois noms, sans « et … autre »", async () => {
    await takeOver([ids.vitrine, ids.bar, ids.cuisine]);
    await as("a");
    const text = note(await render(), "Soupe");
    expect(text).toMatch(/^Remplace une diffusion express plus ancienne sur : [^,]+, [^,]+, [^,]+\.$/);
    expect(listed(text).split(", ").sort()).toEqual(["Bar", "Cuisine", "Vitrine"]);
    expect(text).not.toMatch(/autre/);
  });

  it("exactement 4 écrans repris : trois noms puis « et 1 autre » (EN « and 1 other »)", async () => {
    await takeOver([ids.vitrine, ids.bar, ids.cuisine, ids.salle]);
    await as("a");
    const text = note(await render(), "Soupe");
    expect(text).toMatch(/^Remplace une diffusion express plus ancienne sur : [^,]+, [^,]+, [^,]+ et 1 autre\.$/);
    await as("a", "en");
    const textEn = note(await render(), "Soupe");
    expect(textEn).toMatch(/^Replaces an older express broadcast on: [^,]+, [^,]+, [^,]+ and 1 other\.$/);
    expect(textEn).not.toMatch(/ et |autre/);
  });

  it("4 écrans repris, Terrasse encore à l'ancienne : Terrasse n'est jamais citée", async () => {
    await takeOver([ids.vitrine, ids.bar, ids.cuisine, ids.salle]);
    await as("a");
    const html = await render();
    expect(note(html, "Soupe")).not.toContain("Terrasse");
  });

  it("campagnes aux noms avec emojis, exactement 4 : trois noms intacts puis « et 1 autre »", async () => {
    // Emoji composé (cuisinier : homme + liant invisible + poêle), écrit en échappements.
    const names = ["☕ Café 🍰", "Brunch 🥐🥐", "Déjeuner \u{1F468}\u200D\u{1F373}", "Goûter 🍫"];
    for (const name of [...names].reverse()) await campaign(name, [ids.bar]);
    await express([ids.bar], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    await as("a");
    const text = note(await render(), "Promo café");
    expect(text).toBe(`Passe devant tout, y compris : ${names.slice(0, 3).join(", ")} et 1 autre.`);
    // Aucun emoji coupé en deux (pas de demi-paire UTF-16 isolée).
    expect(text!.isWellFormed()).toBe(true);
  });

  it("noms de 200 caractères, 4 campagnes : la note ne contient jamais le 4e ; anglais au pluriel avec 5", async () => {
    const names = Array.from({ length: 5 }, (_, i) => `${String.fromCharCode(65 + i)}${"é".repeat(199)}`);
    for (const name of [...names].reverse()) await campaign(name, [ids.bar]);
    await express([ids.bar], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    await as("a", "en");
    const text = note(await render(), "Promo café");
    expect(text).toBe(`Plays ahead of everything, including: ${names.slice(0, 3).join(", ")} and 2 others.`);
    for (const hidden of names.slice(3)) expect(text).not.toContain(hidden);
  });

  it("les deux mentions ensemble, chacune bornée : 4 campagnes et 4 écrans repris", async () => {
    const all = [ids.vitrine, ids.bar, ids.terrasse, ids.cuisine, ids.salle];
    for (const name of ["Zeta", "Gamma", "Beta", "Alpha"]) await campaign(name, [ids.vitrine, ids.bar, ids.cuisine, ids.salle]);
    const old = await express(all, "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 71 });
    const taken = [ids.vitrine, ids.bar, ids.cuisine, ids.salle];
    await takeBack(old, taken, "2026-11-26T09:20:00Z");
    await express(taken, "2026-11-26T09:20:00Z", "2026-11-26T10:00:00Z", { mediaId: ids.soupe, xiboEventId: 72 });
    await as("a");
    const text = note(await render(), "Soupe")!;
    expect(text).toMatch(
      /^Passe devant tout, y compris : Alpha, Beta, Gamma et 1 autre\. Remplace une diffusion express plus ancienne sur : [^,]+, [^,]+, [^,]+ et 1 autre\.$/,
    );
  });

  it("mots interdits côté commerçant : aucune note du jour ne contient de jargon (FR et EN)", async () => {
    for (const name of ["Aube", "Brunch", "Déjeuner", "Goûter"]) await campaign(name, [ids.vitrine, ids.bar]);
    await takeOver([ids.vitrine, ids.bar, ids.cuisine, ids.salle]);
    for (const locale of ["fr", "en"] as const) {
      await as("a", locale);
      const all = notes(await render());
      expect(all.length).toBeGreaterThan(0);
      for (const text of all) expect(text).not.toMatch(JARGON);
    }
  });
});
