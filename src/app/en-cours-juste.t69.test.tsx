// T69 : « Mes écrans » et « Planning » ne disent plus « En cours » (ni « Rien »)
// quand la mise à jour des écrans est en cours ou en échec. Pages rendues côté
// serveur de bout en bout (page → garde → session better-auth → base PGlite) ;
// seuls `next/*` sont simulés ; horloge figée au jeudi 26 novembre 2026, 10:30 à Paris.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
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
  screenItems,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
import * as planningLoad from "@/server/planning/load";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";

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
const ids = { bastille: "", montmartre: "", vitrine: "", bar: "", terrasse: "", four: "", promo: "", painB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t69-"));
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
  const nation = await resto(f.ids.B, "Nation");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n, xiboDisplayGroupId: 200 + n, lastSeenAt: NOW }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 3);
  ids.four = await screen(f.ids.B, nation, "Four secret", 4);
  const visuel = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await visuel(f.ids.A, "Promo café", 11);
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
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ").trim();
async function render(page: "ecrans" | "planning" | "campagnes", searchParams: Record<string, string> = {}): Promise<string> {
  const { default: Page } = await (page === "ecrans"
    ? import("./(client)/ecrans/page")
    : page === "planning"
      ? import("./(client)/planning/page")
      : import("./(client)/campagnes/page"));
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) })) as ReactElement));
}
/** HTML du bloc « Aujourd'hui sur vos écrans ». */
async function block(searchParams?: Record<string, string>): Promise<string> {
  return /<section aria-labelledby="titre-aujourdhui".*?<\/section>/.exec(await render("ecrans", searchParams))![0];
}
/** Lignes du bloc, texte visible. */
const lines = (html: string) => [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => visible(m[0]));

/** Tâche `sync_campaign` de la campagne, demandée à `createdAt`. */
async function sync(campaignId: string, status: "pending" | "running" | "waiting" | "failed" | "succeeded", over: Partial<typeof jobs.$inferInsert> = {}) {
  await f.handle.db.insert(jobs).values({
    clientId: f.ids.A,
    type: "sync_campaign",
    status,
    payload: { campaignId },
    error: status === "failed" ? CAMPAIGN_MESSAGES.failed : null,
    createdAt: new Date("2026-11-26T07:00:00Z"),
    ...over,
  });
}
let eventId = 900;
/** Passage enregistré d'une campagne sur l'écran n° `n` (1 Vitrine, 2 Bar, 3 Terrasse, 4 Four). */
async function event(campaignId: string, n: number) {
  await f.handle.db.insert(campaignXiboEvents).values({ campaignId, xiboEventId: eventId++, displayGroupId: 200 + n });
}
async function content(screenId: string, count: number) {
  await f.handle.db.insert(screenItems).values(Array.from({ length: count }, (_, position) => ({ screenId, mediaId: ids.promo, position })));
}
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
const FAILED = CAMPAIGN_MESSAGES.failed;
const OLD = "La campagne passe peut-être encore, sans vos derniers changements.";
const PAST = "Ce créneau n'est peut-être pas passé comme prévu\u00a0: la mise à jour de vos écrans n'était pas terminée.";
const MAYBE = (name: string) => `Peut-être en ce moment\u00a0: ${name} (mise à jour de l'écran pas encore confirmée)`;
const ON = (name: string) => `Au programme en ce moment\u00a0: ${name}`;
const EMPTY = "Rien pour l'instant";

describe("« Aujourd'hui sur vos écrans » : état d'une campagne", () => {
  it.each([
    ["première mise en ligne en cours", "running", false, "En préparation Mise à jour des écrans en cours…"],
    ["première mise en ligne en échec", "failed", false, `N'a pas pu être lancée ${FAILED}`],
    ["modification en cours", "pending", true, "Mise à jour Mise à jour des écrans en cours…"],
    ["modification en échec", "failed", true, `Pas à jour ${FAILED} ${OLD}`],
    ["mise à jour faite", "succeeded", true, "En cours"],
  ] as const)("pendant son créneau, %s", async (_cas, status, scheduled, expected) => {
    const id = await campaign("Matinée", [ids.bar], "09:00", "12:00");
    // Une tâche plus ancienne ne compte pas.
    await sync(id, status === "failed" ? "succeeded" : "failed", { createdAt: new Date("2026-11-20T07:00:00Z") });
    await sync(id, status);
    if (scheduled) await event(id, 2);
    await as("a");
    expect(lines(await block())).toEqual([`09:00 – 12:00 · Matinée Écrans\u00a0: Bar ${expected}`]);
  });

  it("mêmes mots que la page Campagnes : échec connu, design en préparation", async () => {
    const big = await campaign("Trop grande", [ids.bar], "09:00", "12:00");
    await sync(big, "failed", { error: CAMPAIGN_MESSAGES.mediaTooLarge });
    const waiting = await campaign("Vidéo", [ids.bar], "09:00", "12:00");
    await sync(waiting, "waiting", { error: CAMPAIGN_MESSAGES.mediaPreparing });
    const raw = await campaign("Brute", [ids.bar], "09:00", "12:00");
    await sync(raw, "failed", { error: "HTTP 500 /api/schedule" });
    await as("a");
    const today = visible(await block());
    const page = visible(await render("campagnes"));
    for (const text of [CAMPAIGN_MESSAGES.mediaTooLarge, CAMPAIGN_MESSAGES.mediaPreparing, FAILED]) {
      expect(today).toContain(text);
      expect(page).toContain(text);
    }
    expect(today + page).not.toMatch(/HTTP|schedule/);
  });

  it("dernière tentative au résultat inconnu : on n'affirme pas que rien n'est à l'antenne", async () => {
    const id = await campaign("Matinée", [ids.bar], "09:00", "12:00");
    await sync(id, "failed", { resultUncertain: true });
    await as("a");
    const html = await render("ecrans");
    expect(lines(html)[0]).toContain("Pas à jour");
    expect(cards(html).Bar).toBe(MAYBE("Matinée"));
  });

  it("« À venir » : l'échec est signalé ; une simple mise à jour en cours, non", async () => {
    await sync(await campaign("Soir", [ids.bar], "18:00", "20:00"), "failed");
    await sync(await campaign("Nuit", [ids.bar], "21:00", "22:00"), "running");
    await as("a");
    expect(lines(await block())).toEqual([
      `18:00 – 20:00 · Soir Écrans\u00a0: Bar À venir ${FAILED}`,
      "21:00 – 22:00 · Nuit Écrans\u00a0: Bar À venir",
    ]);
  });

  it("« Terminé » : un doute si rien n'a été mis en ligne (même après « Réessayer ») ou si l'échec date d'avant la fin du créneau", async () => {
    await sync(await campaign("Ratée", [ids.bar], "08:30", "09:30"), "failed");
    await sync(await campaign("Réessayée", [ids.bar], "08:30", "09:30"), "pending", { createdAt: new Date("2026-11-26T09:29:00Z") });
    const after = await campaign("Modifiée après", [ids.bar], "08:30", "09:30");
    await event(after, 2);
    await sync(after, "failed", { createdAt: new Date("2026-11-26T08:45:00Z") });
    const before = await campaign("Modifiée avant", [ids.bar], "08:30", "09:30");
    await event(before, 2);
    await sync(before, "failed");
    const running = await campaign("En cours de mise à jour", [ids.bar], "08:30", "09:30");
    await event(running, 2);
    await sync(running, "running");
    await as("a");
    expect(lines(await block())).toEqual([
      `08:30 – 09:30 · Ratée Écrans\u00a0: Bar Terminé ${PAST}`,
      `08:30 – 09:30 · Réessayée Écrans\u00a0: Bar Terminé ${PAST}`,
      "08:30 – 09:30 · Modifiée après Écrans\u00a0: Bar Terminé",
      `08:30 – 09:30 · Modifiée avant Écrans\u00a0: Bar Terminé ${PAST}`,
      "08:30 – 09:30 · En cours de mise à jour Écrans\u00a0: Bar Terminé",
    ]);
  });

  it("diffusion express : lancement en échec jamais « En préparation » ; en cours avec une mise à jour en échec, l'avertissement de sa page", async () => {
    const failed = await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "pending" });
    const live = await express([ids.bar], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    for (const broadcastId of [failed, live]) {
      await f.handle.db.insert(jobs).values({ clientId: f.ids.A, type: "sync_express", status: "failed", payload: { broadcastId } });
    }
    await as("a");
    const html = await render("ecrans");
    expect(lines(html)).toHaveLength(1);
    expect(lines(html)[0]).toMatch(/Écrans\u00a0: Bar En cours La dernière mise à jour de cette diffusion n'a pas pu se faire/);
    expect(cards(html)).toMatchObject({ Vitrine: EMPTY, Bar: ON("Diffusion express\u00a0: Promo café") });
  });
});

describe("carte d'un écran : ce qui est au programme en ce moment", () => {
  it("contenu habituel vide : campagne ou diffusion express à son heure ; sinon « Rien pour l'instant »", async () => {
    await campaign("Matinée", [ids.bar], "09:00", "12:00", { mode: "rotation" });
    await campaign("Ce soir", [ids.terrasse], "18:00", "20:00");
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    await as("a");
    expect(cards(await render("ecrans"))).toEqual({
      Bar: ON("Matinée"),
      Terrasse: EMPTY,
      Vitrine: ON("Diffusion express\u00a0: Promo café"),
    });
  });

  it("avec un contenu habituel : seulement ce qui le remplace ; la diffusion express passe devant la campagne", async () => {
    for (const id of [ids.bar, ids.terrasse, ids.vitrine]) await content(id, 2);
    await campaign("Rotation", [ids.terrasse], "09:00", "12:00", { mode: "rotation" });
    await campaign("Remplace", [ids.bar, ids.vitrine], "09:00", "12:00");
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    await as("a");
    expect(cards(await render("ecrans"))).toEqual({
      Bar: ON("Remplace"),
      Terrasse: "Diffuse 2 éléments",
      Vitrine: ON("Diffusion express\u00a0: Promo café"),
    });
  });

  it("modification en échec : « peut-être » sur l'écran déjà servi, « rien » sur celui qui ne l'a jamais été", async () => {
    const id = await campaign("Matinée", [ids.bar, ids.vitrine], "09:00", "12:00");
    await event(id, 2);
    await sync(id, "failed");
    const never = await campaign("Jamais lancée", [ids.terrasse], "09:00", "12:00");
    await sync(never, "running");
    await as("a");
    expect(cards(await render("ecrans"))).toEqual({ Bar: MAYBE("Matinée"), Terrasse: EMPTY, Vitrine: EMPTY });
  });

  it("déplacée à ce soir, pause ou arrêt pas encore faits : l'ancienne version peut encore passer", async () => {
    const moved = await campaign("Déplacée", [ids.vitrine], "18:00", "20:00");
    await event(moved, 1);
    await sync(moved, "failed");
    const paused = await campaign("En pause", [ids.bar], "09:00", "12:00", { status: "paused" });
    await event(paused, 2);
    await sync(paused, "running");
    await express([ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "cancelled", xiboEventId: 77 });
    await as("a");
    expect(cards(await render("ecrans"))).toEqual({
      Bar: MAYBE("En pause"),
      Terrasse: MAYBE("Diffusion express\u00a0: Promo café"),
      Vitrine: MAYBE("Déplacée"),
    });
  });

  it("campagne déplacée, tâche en cours ; écran retiré, tâche en attente : l'ancien passage est encore là", async () => {
    await content(ids.vitrine, 2); // « remplace » l'emporte sur le contenu habituel
    const moved = await campaign("Déplacée", [ids.vitrine], "18:00", "20:00", { mode: "replace" });
    await event(moved, 1);
    await sync(moved, "running");
    const removed = await campaign("Écran retiré", [ids.terrasse], "18:00", "20:00");
    for (const n of [2, 3]) await event(removed, n);
    await sync(removed, "waiting", { error: CAMPAIGN_MESSAGES.mediaPreparing });
    await as("a");
    expect(cards(await render("ecrans"))).toEqual({
      Bar: MAYBE("Écran retiré"),
      Terrasse: MAYBE("Écran retiré"),
      Vitrine: MAYBE("Déplacée"),
    });
  });

  it.each(["pending", "failed", "succeeded"] as const)("diffusion express remplacée, tout ou partie, retrait « %s »", async (status) => {
    const done = status === "succeeded";
    const at = new Date("2026-11-26T09:20:00Z");
    const full = await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "cancelled", cancelReason: "replaced", xiboEventId: done ? null : 71 });
    const part = await express([ids.bar, ids.terrasse], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { xiboEventId: 72 });
    for (const screenId of [ids.vitrine, ids.bar]) {
      await f.handle.db.update(expressBroadcastScreens).set({ releasedAt: at }).where(eq(expressBroadcastScreens.screenId, screenId));
    }
    for (const broadcastId of [full, part]) {
      await f.handle.db.insert(jobs).values({ clientId: f.ids.A, type: "sync_express", status, payload: { broadcastId } });
    }
    await as("a");
    const html = await render("ecrans");
    const x = "Diffusion express\u00a0: Promo café";
    const old = done ? EMPTY : MAYBE(x);
    expect(cards(html)).toEqual({ Vitrine: old, Bar: old, Terrasse: ON(x) });
    const replaced = lines(html).find((l) => l.startsWith("10:00 – 10:20"));
    expect(replaced).toMatch(done ? /Vitrine Terminé$/ : status === "failed" ? /Vitrine Arrêt en cours \S/ : /Vitrine Arrêt en cours$/);
  });

  it("programme illisible ou incomplet : jamais « Rien pour l'instant »", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await campaign("Illisible", [ids.bar], "08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
    await as("a");
    expect(cards(await render("ecrans")).Bar).toBe("Pas de contenu habituel");
    vi.spyOn(planningLoad, "loadPlanningWeek").mockRejectedValue(new Error("base coupée"));
    expect(cards(await render("ecrans")).Bar).toBe("Pas de contenu habituel");
  });

  it.each([
    ["octobre, premier 02:30", "2027-10-31T00:30:00Z", true],
    ["octobre, second 02:30", "2027-10-31T01:30:00Z", false],
    ["mars, 01:59 avant le saut", "2027-03-28T00:59:00Z", false],
  ])("changement d'heure, %s : la carte suit l'instant réel", async (_cas, now, on) => {
    vi.setSystemTime(new Date(now));
    await f.handle.db.update(screens).set({ lastSeenAt: new Date(now) });
    // Finit pendant l'heure répétée d'octobre, à 03:00 heure d'été (02:00 heure d'hiver).
    await express([ids.bar], "2027-10-30T22:00:00Z", "2027-10-31T01:00:00Z");
    await campaign("Après le saut", [ids.bar], "03:00", "04:00", { frequency: "once", startDate: "2027-03-28", endDate: "2027-03-28" });
    await as("a");
    expect(cards(await render("ecrans")).Bar).toBe(on ? ON("Diffusion express\u00a0: Promo café") : EMPTY);
    if (now.startsWith("2027-03")) {
      vi.setSystemTime(new Date("2027-03-28T01:00:00Z"));
      expect(cards(await render("ecrans")).Bar).toBe(ON("Après le saut"));
    }
  });
});

describe("page Planning incomplète", () => {
  const PART = "Une partie du programme de la semaine n'a pas pu être affichée.";
  const EMPTY_WEEK = "Rien de programmé cette semaine";

  it("une campagne impossible à calculer : plus jamais « Rien de programmé cette semaine »", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await as("a");
    expect(await render("planning")).toContain(EMPTY_WEEK);
    await campaign("Illisible", [ids.bar], "08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
    const alone = await render("planning");
    expect(alone).toContain(PART);
    expect(alone).not.toContain(EMPTY_WEEK);
    await campaign("Midi", [ids.bar], "12:00", "14:00");
    const both = await render("planning");
    expect(both).toContain(PART);
    expect(both).toContain('data-testid="liste-planning"');
  });
});

describe("qui voit quoi", () => {
  it("client B : ni les échecs ni les campagnes de A, et inversement", async () => {
    const a = await campaign("Matinée de A", [ids.bar], "09:00", "12:00");
    await event(a, 2);
    await sync(a, "failed");
    const b = await campaign("Galette secrète", [ids.four], "09:00", "12:00", { clientId: f.ids.B });
    await event(b, 4);
    await as("b");
    const html = await render("ecrans");
    expect(lines(html)).toEqual(["09:00 – 12:00 · Galette secrète Écrans\u00a0: Four secret En cours"]);
    expect(cards(html)).toEqual({ "Four secret": ON("Galette secrète") });
    expect(html).not.toContain("Matinée");
    expect(visible(html)).not.toContain(FAILED);
    await as("a");
    expect(await render("ecrans")).not.toContain("secrète");
    // Une tâche de B qui citerait la campagne de A ne change rien pour A.
    await f.handle.db.delete(jobs);
    await sync(a, "failed", { clientId: f.ids.B });
    expect(lines(await block())).toEqual(["09:00 – 12:00 · Matinée de A Écrans\u00a0: Bar En cours"]);
  });

  it("garde : écrans déjà servis, seulement ceux du périmètre", async () => {
    const a = await campaign("Partagée", [ids.bar, ids.terrasse], "09:00", "12:00");
    for (const n of [2, 3, 4]) await event(a, n);
    const b = await campaign("De B", [ids.four], "09:00", "12:00", { clientId: f.ids.B });
    const { getDataAccess } = await import("@/server/auth");
    const { getAuthService } = await import("@/server/auth/next");
    const read = async (who: "a" | "b") => {
      await as(who);
      const { ctx } = (await getAuthService().getSession(state.headers))!;
      const result = await getDataAccess().campaigns.scheduledScreensByCampaign(ctx, [a, b]);
      return Object.fromEntries([...result].map(([id, list]) => [id, [...list].sort()]));
    };
    // L'écran de B (groupe 204) glissé dans la campagne de A n'est jamais rendu.
    expect(await read("a")).toEqual({ [a]: [ids.bar, ids.terrasse].sort() });
    expect(await read("b")).toEqual({});
    await limitToBastille();
    expect(await read("a")).toEqual({ [a]: [ids.bar] });
  });

  it("gérant limité : rien des autres restaurants, même par un message d'échec", async () => {
    await limitToBastille();
    // Passage enregistré seulement à Montmartre : chez lui, rien n'est à l'antenne.
    const shared = await campaign("Partagée", [ids.bar, ids.terrasse], "09:00", "12:00");
    await event(shared, 3);
    await sync(shared, "failed", { error: CAMPAIGN_MESSAGES.screenNotReady });
    const elsewhere = await campaign("Montmartre seul", [ids.terrasse], "09:00", "12:00");
    await sync(elsewhere, "failed", { error: CAMPAIGN_MESSAGES.mediaTooLarge });
    await as("a");
    const html = await render("ecrans");
    expect(lines(html)).toEqual([`09:00 – 12:00 · Partagée Écrans\u00a0: Bar + 1 écran d'un autre restaurant N'a pas pu être lancée ${FAILED}`]);
    expect(cards(html)).toEqual({ Bar: EMPTY, Vitrine: EMPTY });
    const all = visible(html) + visible(await render("campagnes"));
    for (const hidden of ["Montmartre", "Terrasse", CAMPAIGN_MESSAGES.mediaTooLarge, CAMPAIGN_MESSAGES.screenNotReady]) expect(all).not.toContain(hidden);
    expect(all).toContain(FAILED);
    // Le responsable du compte, lui, a le message précis.
    await f.handle.db.update(users).set({ limitedToRestaurants: false });
    await as("a");
    expect(visible(await render("campagnes"))).toContain(CAMPAIGN_MESSAGES.screenNotReady);
  });
});

it("en anglais : états, notes, cartes et planning incomplet", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await f.handle.db.update(users).set({ locale: "en" });
  const stale = await campaign("Morning", [ids.bar], "09:00", "12:00");
  await event(stale, 2);
  await sync(stale, "failed");
  await sync(await campaign("First", [ids.terrasse], "09:00", "12:00"), "failed");
  await campaign("Sales", [ids.vitrine], "09:00", "12:00");
  await sync(await campaign("Early", [ids.terrasse], "08:30", "09:30"), "failed");
  await as("a");
  const html = await render("ecrans");
  const text = visible(html);
  expect(text).toContain("Not up to date We couldn't update the campaign on your screens.");
  expect(text).toContain("The campaign may still be playing, without your latest changes.");
  expect(text).toContain("Couldn't start We couldn't update");
  expect(text).toContain("This time slot may not have played as planned");
  expect(cards(html)).toEqual({
    Bar: "Maybe on right now: Morning (screen update not confirmed yet)",
    Terrasse: "Nothing yet",
    Vitrine: "Scheduled right now: Sales",
  });
  await f.handle.db.delete(campaignXiboEvents);
  await f.handle.db.delete(campaigns);
  await campaign("Broken", [ids.bar], "08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
  expect(await render("planning")).toContain("Part of this week's schedule couldn't be displayed.");
});
