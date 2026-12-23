// T77b, accueil : ancienne diffusion express reprise sur l'écran d'un gérant,
// mention « Passe devant tout » et mot anglais commun. Pages rendues côté serveur
// de bout en bout (page → garde → session → base PGlite), comme
// `en-cours-juste.t69` ; horloge figée au jeudi 26 novembre 2026, 10:30 à Paris.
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
import { createDataAccess, NotFoundError, type AccessContext } from "@/server/auth";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";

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
async function render(page: "ecrans" | "planning" | "express" = "ecrans"): Promise<string> {
  const { default: Page } = await (page === "ecrans"
    ? import("./(client)/ecrans/page")
    : page === "planning"
      ? import("./(client)/planning/page")
      : import("./(client)/diffusion-express/page"));
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) } as never)) as ReactElement));
}
/** Lignes du bloc, texte visible. */
const lines = (html: string) => [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => visible(m[0]));

async function limitToBastille() {
  await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await f.handle.db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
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
const SOUPE = "Diffusion express : Soupe";

describe("gérant d'un seul restaurant : ancienne diffusion reprise sur son écran, encore en cours ailleurs", () => {
  /** Ancienne sur Vitrine (Bastille) et Terrasse (Montmartre), reprise sur Vitrine ; `status` : tâche de retrait. */
  async function old(status: "pending" | "failed" | "succeeded", over: Partial<typeof expressBroadcasts.$inferInsert> = {}, payload = {}) {
    const id = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71, ...over });
    await takeBack(id, ids.vitrine);
    await expressJob(id, status, payload);
    return id;
  }

  it.each([
    ["retrait en attente", "pending", {}, {}, true],
    ["retrait en échec", "failed", {}, {}, true],
    ["retrait fait", "succeeded", {}, {}, false],
    ["arrêtée depuis, encore enregistrée", "failed", { status: "cancelled" }, {}, true],
    ["arrêtée depuis, retirée", "succeeded", { status: "cancelled", xiboEventId: null }, {}, false],
    ["lancement à la réponse perdue", "failed", { status: "failed", xiboEventId: null }, { eventMaybe: true }, true],
    ["lancement pas confirmé", "pending", { status: "pending", xiboEventId: null }, { eventMaybe: true }, true],
    ["jamais partie", "failed", { status: "failed", xiboEventId: null }, {}, false],
    ["finie", "failed", { endsAt: new Date("2026-11-26T09:25:00Z") }, {}, false],
    ["pas commencée", "pending", { status: "pending", startsAt: new Date("2026-11-26T09:45:00Z") }, { eventMaybe: true }, false],
  ] as const)("%s : sa carte dit la même chose que celle du responsable", async (_cas, status, over, payload, maybe) => {
    await old(status, over, payload);
    await as("a");
    const owner = cards(await render());
    expect(owner.Vitrine).toBe(maybe ? MAYBE(PROMO) : EMPTY);
    await limitToBastille();
    expect(cards(await render())).toEqual({ Bar: EMPTY, Vitrine: owner.Vitrine });
  });

  it("la nouvelle passe, l'ancienne peut-être ; rien d'autre ne fuit : ni l'autre restaurant, ni la diffusion elle-même", async () => {
    const id = await old("failed");
    await express([ids.vitrine], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    await limitToBastille();
    await as("a");
    const html = await render();
    expect(cards(html)).toEqual({ Bar: EMPTY, Vitrine: `${ON(SOUPE)} · ${MAYBE(PROMO)}` });
    expect(lines(html)).toEqual(["10:20 – 11:00 · Diffusion express : Soupe Écrans : Vitrine En cours"]);
    expect(html).not.toMatch(/Terrasse|Montmartre|autre restaurant/);
    for (const secret of [id, ids.terrasse, ids.montmartre]) expect(html).not.toContain(secret);
    // Ses autres pages ne la montrent toujours pas.
    const planning = await render("planning");
    expect(planning).not.toContain("Promo café");
    expect(planning).not.toContain("Terrasse");
    const list = await render("express");
    expect(list).not.toContain(id);
    expect(list).not.toContain("Terrasse");
  });

  it("gérant d'un autre restaurant, autre client, gérant sans restaurant : rien", async () => {
    const id = await old("failed");
    const elsewhere = await express([ids.terrasse, ids.vitrine], FROM, TO, { mediaId: ids.soupe, xiboEventId: 73 });
    await takeBack(elsewhere, ids.terrasse);
    await expressJob(elsewhere, "failed");
    // L'autre client a la même situation, avec un écran lié par erreur à une diffusion de A.
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: id, screenId: ids.four, releasedAt: new Date("2026-11-26T09:20:00Z") });
    const data = createDataAccess(f.handle.db);
    const manager = (clientId: string, ...restaurantIds: string[]): AccessContext => ({ userId: f.ids.userA, role: "client", clientId, restaurantIds });
    const seen = async (ctx: AccessContext) => (await data.expressBroadcasts.takenBackNow(ctx, NOW)).map((b) => [b.id, b.screenIds]);
    const bastille = manager(f.ids.A, ids.bastille);
    expect(await seen(bastille)).toEqual([[id, [ids.vitrine]]]);
    expect(await seen(manager(f.ids.A, ids.montmartre))).toEqual([[elsewhere, [ids.terrasse]]]);
    expect(await seen(manager(f.ids.A))).toEqual([]);
    expect(await seen(manager(f.ids.A, ids.nation))).toEqual([]);
    expect(await seen(manager(f.ids.B, ids.nation))).toEqual([]);
    expect(await seen(manager(f.ids.B, ids.bastille, ids.montmartre))).toEqual([]);
    // Compte non limité : déjà lue par la liste.
    expect(await seen({ userId: f.ids.userA, role: "client", clientId: f.ids.A })).toEqual([]);
    expect(await seen({ userId: f.ids.userB, role: "client", clientId: f.ids.B })).toEqual([]);
    // La garde ne s'ouvre nulle part ailleurs.
    expect((await data.expressBroadcasts.list(bastille)).map((b) => b.id)).toEqual([elsewhere]);
    await expect(data.expressBroadcasts.get(bastille, id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.expressBroadcasts.requestCancel(bastille, id, NOW)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.expressBroadcasts.latestSyncJobs(bastille, [id])).size).toBe(0);
    await as("b");
    expect(await render()).not.toMatch(/Promo café|Soupe|Peut-être|Vitrine/);
  });

  it("une tâche d'un autre client pour la même diffusion ne compte pas", async () => {
    await old("succeeded");
    const [b] = await f.handle.db.select({ id: expressBroadcasts.id }).from(expressBroadcasts);
    await expressJob(b!.id, "failed", {}, { clientId: f.ids.B, createdAt: new Date("2026-11-26T09:29:00Z") });
    await limitToBastille();
    await as("a");
    expect(cards(await render()).Vitrine).toBe(EMPTY);
  });
});

describe("« Aujourd'hui sur vos écrans » : une diffusion express passe devant ce qui est aussi « En cours »", () => {
  const AHEAD = (names: string) => `Passe devant tout, y compris : ${names}.`;
  const note = (html: string, name: string) => {
    const line = [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => m[0]).find((l) => l.includes(name))!;
    const found = /<p data-testid="note-creneau"[^>]*>(.*?)<\/p>/.exec(line);
    return found ? visible(found[1]!) : null;
  };

  it.each(["replace", "rotation"] as const)("campagne « %s » en cours sur le même écran : dit sur la diffusion, pas sur la campagne", async (mode) => {
    await campaign("Matinée", [ids.bar, ids.vitrine], "09:00", "12:00", { mode });
    await express([ids.vitrine], FROM, TO);
    await as("a");
    const html = await render();
    expect(lines(html)).toEqual([
      "09:00 – 12:00 · Matinée Écrans : Bar, Vitrine En cours",
      `10:00 – 11:00 · ${PROMO} Écrans : Vitrine En cours ${AHEAD("Matinée")}`,
    ]);
    await f.handle.db.update(users).set({ locale: "en" });
    await as("a");
    expect(note(await render(), "Promo café")).toBe("Plays ahead of everything, including: Matinée.");
  });

  it("chaque campagne dite une fois, même sur deux écrans", async () => {
    await campaign("Matinée", [ids.bar, ids.vitrine], "09:00", "12:00");
    await campaign("Brunch", [ids.bar], "10:00", "11:00");
    await express([ids.bar, ids.vitrine], FROM, TO);
    await as("a");
    expect(note(await render(), "Promo café")).toBe(AHEAD("Brunch, Matinée"));
  });

  it("rien si ce n'est pas vraiment le cas : autre écran, campagne finie, à venir, en pause ou pas à jour, diffusion pas encore en cours", async () => {
    await campaign("Autre écran", [ids.terrasse], "09:00", "12:00");
    await campaign("Finie", [ids.bar], "09:00", "10:15");
    await campaign("À venir", [ids.bar], "10:45", "12:00");
    await campaign("En pause", [ids.bar], "09:00", "12:00", { status: "paused" });
    const stale = await campaign("Pas à jour", [ids.bar], "09:00", "12:00");
    await f.handle.db.insert(campaignXiboEvents).values({ campaignId: stale, xiboEventId: 900, displayGroupId: 202 });
    await f.handle.db.insert(jobs).values({ clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: { campaignId: stale } });
    await express([ids.bar], FROM, TO);
    await campaign("Matinée", [ids.vitrine], "09:00", "12:00");
    await express([ids.vitrine], FROM, TO, { mediaId: ids.soupe, status: "pending" });
    await as("a");
    const html = await render();
    expect(note(html, "Promo café")).toBeNull();
    expect(note(html, "Soupe")).toBeNull();
    expect(html).not.toContain("Passe devant tout");
  });

  it("diffusion reprise sur un écran, encore en cours ailleurs : dit sur la plus récente, une fois le retrait fait", async () => {
    const old = await express([ids.vitrine, ids.terrasse], FROM, TO, { xiboEventId: 71 });
    await takeBack(old, ids.vitrine);
    await expressJob(old, "failed", {}, { createdAt: new Date("2026-11-26T09:21:00Z") });
    await express([ids.vitrine, ids.bar], "2026-11-26T09:20:00Z", TO, { mediaId: ids.soupe, xiboEventId: 72 });
    await campaign("Matinée", [ids.bar], "09:00", "12:00");
    await as("a");
    // Retrait pas abouti : les deux alternent peut-être sur Vitrine, on n'affirme rien.
    expect(note(await render(), "Soupe")).toBe(AHEAD("Matinée"));
    await expressJob(old, "succeeded", {}, { createdAt: new Date("2026-11-26T09:25:00Z") });
    const html = await render();
    expect(note(html, "Soupe")).toBe(`${AHEAD("Matinée")} Remplace une diffusion express plus ancienne sur : Vitrine.`);
    expect(note(html, "Promo café")).toBeNull();
    // Gérant de Bastille : l'ancienne n'est pas dans sa liste, rien à expliquer.
    await limitToBastille();
    await as("a");
    expect(note(await render(), "Soupe")).toBe(AHEAD("Matinée"));
  });

  it("gérant : jamais le nom d'une campagne d'un autre restaurant ; l'avertissement d'une mise à jour ratée reste", async () => {
    await campaign("Secret Montmartre", [ids.terrasse], "09:00", "12:00");
    await campaign("Matinée", [ids.vitrine], "09:00", "12:00");
    const id = await express([ids.vitrine, ids.terrasse], FROM, TO);
    await expressJob(id, "failed");
    await limitToBastille();
    await as("a");
    const html = await render();
    expect(note(html, "Promo café")).toBe(`${AHEAD("Matinée")} ${visible(fr["express.liveWarning"])}`);
    expect(html).not.toContain("Secret");
  });

  it("heure répétée d'octobre : la mention suit l'instant réel", async () => {
    await campaign("Nuit", [ids.bar], "01:00", "05:00", { startDate: "2027-10-31" });
    await express([ids.bar], "2027-10-30T22:00:00Z", "2027-10-31T01:00:00Z"); // finit à 03:00 heure d'été = 02:00 heure d'hiver
    for (const [now, expected] of [["2027-10-31T00:30:00Z", AHEAD("Nuit")], ["2027-10-31T01:30:00Z", null]] as const) {
      vi.setSystemTime(new Date(now));
      await as("a");
      expect(note(await render(), "Promo café")).toBe(expected);
    }
  });
});

it("anglais : un seul mot par état, sur l'accueil, la page « Diffusion express » et les campagnes", () => {
  for (const status of ["live", "preparing", "updating", "stopping", "failed"] as const) {
    expect(en[`screens.slot.${status}`]).toBe(en[`expressStatus.${status}`]);
  }
  expect(en["screens.slot.live"]).toBe("Playing now");
  expect(en["campaignState.live"]).toBe("Playing now");
  expect(en["expressStatus.uncertain"]).toBe("May be playing");
});
