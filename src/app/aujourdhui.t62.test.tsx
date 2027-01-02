// T62 : « Aujourd'hui sur vos écrans » (page « Mes écrans ») montre les
// créneaux du jour du planning. Page rendue côté serveur de bout en bout (page →
// garde → session better-auth → base PGlite) ; seuls `next/*` sont simulés ;
// horloge figée au jeudi 26 novembre 2026, 10:30 à Paris.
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
  expressBroadcasts,
  expressBroadcastScreens,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
import * as planningLoad from "@/server/planning/load";
import type { PlanningPhase } from "@/server/planning/week";
import { pickToday, TODAY_LIMIT } from "./(client)/ecrans/today";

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
const NOTHING = "Rien de programmé aujourd'hui";

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", vitrine: "", bar: "", terrasse: "", four: "", promo: "", painB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t62-"));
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
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n, lastSeenAt: NOW }).returning())[0]!.id;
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
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
async function render(page: "ecrans" | "planning", searchParams: Record<string, string> = {}): Promise<string> {
  const { default: Page } = page === "ecrans" ? await import("./(client)/ecrans/page") : await import("./(client)/planning/page");
  return decode(renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) })) as ReactElement));
}
/** HTML du bloc « Aujourd'hui sur vos écrans ». */
async function block(searchParams?: Record<string, string>): Promise<string> {
  return /<section aria-labelledby="titre-aujourdhui".*?<\/section>/.exec(await render("ecrans", searchParams))![0];
}
/** Lignes du bloc, texte visible. */
const lines = (html: string) => [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => visible(m[0]));

describe("contenu du bloc", () => {
  it("passé, en cours, à venir, diffusion express : ordre chronologique, état écrit, une ligne par créneau", async () => {
    await campaign("Soldes d'hiver", [ids.vitrine, ids.terrasse], "18:00", "20:00");
    await campaign("Petit-déjeuner", [ids.bar], "07:00", "09:00");
    await campaign("Matinée", [ids.bar], "09:00", "12:00", { mode: "rotation" });
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z");
    await as("a");
    const html = await block();
    expect(lines(html)).toEqual([
      "07:00 – 09:00 · Petit-déjeuner Écrans : Bar Terminé",
      "09:00 – 12:00 · Matinée Écrans : Bar En cours",
      "10:00 – 11:00 · Diffusion express : Promo café Écrans : Vitrine En cours",
      "18:00 – 20:00 · Soldes d'hiver Écrans : Terrasse, Vitrine À venir",
    ]);
    expect(html).not.toContain(NOTHING);
    expect(html).toContain("Aujourd'hui sur vos écrans</h2>");
    // « Voir le planning » : toujours là, zone cliquable d'au moins 44 px ; les lignes ne sont pas des liens.
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toMatch(/<a [^>]*min-h-11[^>]*href="\/planning"/);
    // Téléphone étroit : un nom sans espace se coupe, l'état passe à la ligne.
    expect(html).toMatch(/<li [^>]*class="flex flex-wrap/);
    expect(html).toMatch(/<p class="min-w-0 [^"]*wrap-anywhere/);
  });

  it("mêmes créneaux que la page Planning ce jour-là (mêmes heures, mêmes noms)", async () => {
    await campaign("Midi", [ids.bar], "12:00", "14:00");
    await campaign("Lundi seulement", [ids.bar], "12:00", "14:00", { frequency: "weekdays", weekdays: [1] });
    await campaign("Finie hier", [ids.bar], "12:00", "14:00", { endDate: "2026-11-25" });
    await campaign("Commence demain", [ids.bar], "12:00", "14:00", { startDate: "2026-11-27" });
    await campaign("Sans écran", [], "12:00", "14:00");
    await express([ids.vitrine, ids.bar], "2026-11-26T08:00:00Z", "2026-11-26T11:00:00Z");
    await as("a");
    const today = lines(await block()).map((l) => l.split(" Écrans : ")[0]!);
    const planning = await render("planning");
    const day = /<li data-testid="jour-planning" class="[^"]*bg-creme">(.*?)<\/ul>/.exec(planning)![1]!;
    const planned = [...day.matchAll(/<li data-testid="ligne-planning">(.*?)<\/li>/g)].map((m) => visible(m[1]!));
    expect(today).toEqual(["09:00 – 12:00 · Diffusion express : Promo café", "12:00 – 14:00 · Midi"]);
    expect(planned).toHaveLength(2);
    planned.forEach((line, i) => expect(line.startsWith(today[i]!)).toBe(true));
  });

  it("toute la journée ; créneaux qui passent minuit (arrivé hier, parti ce soir)", async () => {
    await campaign("Tous les jours", [ids.bar], "", "", { allDay: true, startTime: null, endTime: null });
    await campaign("Du mercredi au vendredi", [ids.bar], "08:00", "20:00", { frequency: "once", startDate: "2026-11-25", endDate: "2026-11-27" });
    await express([ids.vitrine], "2026-11-25T21:00:00Z", "2026-11-26T01:00:00Z", { status: "ended" });
    await express([ids.terrasse], "2026-11-26T21:00:00Z", "2026-11-27T01:00:00Z", { status: "pending" });
    await as("a");
    expect(lines(await block())).toEqual([
      "Toute la journée · Tous les jours Écrans : Bar En cours",
      "Toute la journée · Du mercredi au vendredi Écrans : Bar En cours",
      "00:00 – 02:00 · Diffusion express : Promo café Écrans : Vitrine Terminé",
      "22:00 – minuit · Diffusion express : Promo café Écrans : Terrasse À venir",
    ]);
  });

  it("diffusion express pas encore partie : « En préparation », jamais « En cours »", async () => {
    await express([ids.vitrine], "2026-11-26T09:29:00Z", "2026-11-26T10:30:00Z", { status: "pending" });
    await as("a");
    expect(lines(await block())).toEqual(["10:29 – 11:30 · Diffusion express : Promo café Écrans : Vitrine En préparation"]);
  });

  it("écran repris par une diffusion plus récente : la première s'arrête à la reprise", async () => {
    const id = await express([ids.vitrine], "2026-11-26T08:00:00Z", "2026-11-26T11:00:00Z", { status: "cancelled", cancelReason: "replaced" });
    await f.handle.db
      .update(expressBroadcastScreens)
      .set({ releasedAt: new Date("2026-11-26T09:00:00Z") })
      .where(eq(expressBroadcastScreens.broadcastId, id));
    await as("a");
    expect(lines(await block())).toEqual(["09:00 – 10:00 · Diffusion express : Promo café Écrans : Vitrine Terminé"]);
  });

  it.each([
    ["mars", "2027-03-28T08:30:00Z"],
    ["octobre", "2027-10-31T09:30:00Z"],
  ])("jour du changement d'heure de %s, 10:30 à Paris : heures de Paris et états justes", async (_mois, now) => {
    vi.setSystemTime(new Date(now));
    await campaign("Avant", [ids.bar], "08:00", "10:00");
    await campaign("Pendant", [ids.bar], "10:00", "11:00");
    await campaign("Après", [ids.bar], "11:00", "12:00");
    await campaign("Journée", [ids.bar], "", "", { allDay: true, startTime: null, endTime: null });
    await as("a");
    expect(lines(await block())).toEqual([
      "Toute la journée · Journée Écrans : Bar En cours",
      "08:00 – 10:00 · Avant Écrans : Bar Terminé",
      "10:00 – 11:00 · Pendant Écrans : Bar En cours",
      "11:00 – 12:00 · Après Écrans : Bar À venir",
    ]);
  });
});

describe("« Rien de programmé aujourd'hui » : seulement si c'est vrai", () => {
  it("rien du tout ; campagne en pause ou en suppression ; diffusion annulée ou ratée", async () => {
    await campaign("En pause", [ids.bar], "09:00", "12:00", { status: "paused" });
    await campaign("En suppression", [ids.bar], "09:00", "12:00", { deletingAt: NOW });
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "cancelled" });
    await express([ids.bar], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "failed" });
    await as("a");
    const html = await block();
    expect(lines(html)).toEqual([]);
    expect(html).toContain(NOTHING);
  });

  it("planning illisible : le bloc le dit, le reste de la page reste affiché", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(planningLoad, "loadPlanningWeek").mockRejectedValue(new Error("base coupée"));
    await as("a");
    const html = await render("ecrans");
    expect(html).toContain("Le programme du jour n'a pas pu être affiché. Rechargez la page dans un instant.");
    expect(html).not.toContain(NOTHING);
    expect(html).not.toContain("base coupée");
    expect(html.match(/data-testid="carte-ecran"/g)).toHaveLength(3);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^Programme du jour impossible à lire\u00a0: Error \(src\/app\/aujourdhui\.t62\.test\.tsx:\d+\)\.$/),
    );
  });

  it("campagne impossible à calculer (donnée ancienne) : dit « une partie », avec ou sans autre créneau", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await campaign("Illisible", [ids.bar], "08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
    await as("a");
    const note = "Une partie du programme du jour n'a pas pu être affichée.";
    const alone = await block();
    expect(alone).toContain(note);
    expect(alone).not.toContain(NOTHING);
    await campaign("Midi", [ids.bar], "12:00", "14:00");
    const both = await block();
    expect(lines(both)).toHaveLength(1);
    expect(both).toContain(note);
  });
});

describe("longue liste", () => {
  it("6 lignes : en cours d'abord gardé, puis les prochains, puis les derniers finis ; le reste est compté", async () => {
    for (let h = 1; h <= 9; h++) await campaign(`C${h}`, [ids.bar], `0${h}:00`, `0${h}:30`);
    await campaign("Longue", [ids.bar], "00:30", "23:00");
    await campaign("Soir", [ids.bar], "19:00", "20:00");
    await as("a");
    const html = await block();
    expect(lines(html).map((l) => / · (\S+) /.exec(l)![1])).toEqual(["Longue", "C6", "C7", "C8", "C9", "Soir"]);
    expect(visible(html)).toContain("Et 5 autres créneaux aujourd'hui, à voir dans le planning.");
  });

  it("jamais un créneau en cours (ou en préparation) caché, même au-delà de la limite", () => {
    const list = (phases: PlanningPhase[]) => phases.map((phase, n) => ({ phase, n }));
    const many = list(["past", ...Array<PlanningPhase>(8).fill("live"), "preparing", "upcoming"]);
    expect(pickToday(many).map((b) => b.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const exact = list(Array<PlanningPhase>(TODAY_LIMIT).fill("past"));
    expect(pickToday(exact)).toEqual(exact);
  });
});

describe("qui voit quoi", () => {
  beforeEach(async () => {
    await campaign("Soldes", [ids.vitrine, ids.terrasse], "18:00", "20:00");
    await campaign("Montmartre seul", [ids.terrasse], "09:00", "12:00");
    await campaign("Galette secrète", [ids.four], "09:00", "12:00", { clientId: f.ids.B });
    await express([ids.four], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { clientId: f.ids.B, mediaId: ids.painB });
  });

  it("chaque client ne voit que ses créneaux", async () => {
    await as("a");
    const a = await render("ecrans");
    for (const secret of ["Galette secrète", "Pain secret", "Four secret"]) expect(a).not.toContain(secret);
    await as("b");
    const b = await render("ecrans");
    expect(lines(b)).toEqual([
      "09:00 – 12:00 · Galette secrète Écrans : Four secret En cours",
      "10:00 – 11:00 · Diffusion express : Pain secret Écrans : Four secret En cours Passe devant tout, y compris : Galette secrète.",
    ]);
    for (const secret of ["Soldes", "Montmartre", "Vitrine", "Terrasse"]) expect(b).not.toContain(secret);
  });

  it("B sans aucun créneau : « Rien de programmé », même si A en a", async () => {
    await f.handle.db.delete(campaigns).where(eq(campaigns.clientId, f.ids.B));
    await f.handle.db.delete(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.B));
    await as("b");
    expect(await block()).toContain(NOTHING);
  });

  it("gérant limité à Bastille : ses écrans nommés, les autres seulement comptés ; rien de Montmartre", async () => {
    const { db } = f.handle;
    await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    await as("a");
    const html = await render("ecrans");
    expect(lines(html)).toEqual(["18:00 – 20:00 · Soldes Écrans : Vitrine + 1 écran d'un autre restaurant À venir"]);
    for (const hidden of ["Montmartre", "Terrasse"]) expect(html).not.toContain(hidden);
  });

  it("admin dans l'espace de A : les créneaux de A seulement", async () => {
    await as("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    await getAuthService().openClientSpace(session, f.ids.A);
    const html = await render("ecrans");
    expect(html).toContain('data-testid="bandeau-espace"');
    expect(lines(html).map((l) => / · (.*?) Écrans/.exec(l)![1])).toEqual(["Montmartre seul", "Soldes"]);
    expect(html).not.toContain("secrète");
  });

  it("page filtrée sur un restaurant : le bloc garde tous les écrans, comme le résumé et les alertes", async () => {
    await as("a");
    expect(await block({ restaurant: ids.bastille })).toBe(await block());
  });
});

describe("en anglais", () => {
  beforeEach(async () => {
    await f.handle.db.update(users).set({ locale: "en" });
  });

  it("états, heures, toute la journée, écrans, reste compté", async () => {
    await campaign("Breakfast", [ids.bar], "07:00", "09:00");
    await campaign("Sales", [ids.bar, ids.vitrine], "18:00", "24:00");
    await campaign("House", [ids.bar], "", "", { allDay: true, startTime: null, endTime: null });
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T10:00:00Z", { status: "pending" });
    await as("a");
    const space = (l: string) => l.replace(/[\u00a0\u202f]/g, " ");
    expect(lines(await block()).map(space)).toEqual([
      "All day · House Screens: Bar Playing now",
      "7:00 AM – 9:00 AM · Breakfast Screens: Bar Finished",
      "10:00 AM – 11:00 AM · Express broadcast: Promo café Screens: Vitrine Getting ready",
      "6:00 PM – midnight · Sales Screens: Bar, Vitrine Upcoming",
    ]);
    for (let i = 0; i < 3; i++) await campaign(`X${i}`, [ids.bar], "01:00", "02:00");
    expect(visible(await block())).toContain("And 1 more time slot today, shown in the schedule.");
  });

  it("rien, et planning illisible", async () => {
    await as("a");
    expect(await block()).toContain("Nothing scheduled today");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(planningLoad, "loadPlanningWeek").mockRejectedValue(new Error("x"));
    const html = await block();
    expect(html).toContain("Today's schedule couldn't be displayed. Reload the page in a moment.");
    expect(html).not.toContain("Nothing scheduled today");
  });
});
