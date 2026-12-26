// QA T62 : « Aujourd'hui sur vos écrans » comparé à la page Planning rendue au
// même instant (bornes, minuit, changements d'heure, pause, arrêt, écran qui
// change de client, gérants, admin, anglais, longues listes). Pages rendues côté
// serveur (page → garde → session → base PGlite) ; seuls `next/*` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  campaignMedia,
  campaigns,
  campaignScreens,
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
const NOTHING = "Rien de programmé aujourd'hui";
const ALL_DAY = { allDay: true, startTime: null, endTime: null } as const;
const initialTz = process.env.TZ;

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", nation: "", vitrine: "", bar: "", terrasse: "", four: "", promo: "", painB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t62-qa-"));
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
  process.env.TZ = initialTz;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

beforeEach(async () => {
  at(NOW);
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(jobs);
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
    (await db.insert(screens).values({ clientId, restaurantId, name, xiboDisplayId: n, lastSeenAt: NOW }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.bar = await screen(f.ids.A, ids.bastille, "Bar", 2);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 3);
  ids.four = await screen(f.ids.B, ids.nation, "Four secret", 4);
  const visuel = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await visuel(f.ids.A, "Promo café", 11);
  ids.painB = await visuel(f.ids.B, "Pain secret", 12);
});

function at(now: Date | string) {
  if (vi.isFakeTimers()) vi.setSystemTime(new Date(now));
  else vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
}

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
      startDate: "2026-01-01",
      mode: "replace",
      createdAt: new Date(Date.UTC(2026, 0, 1) + rank++ * 60_000),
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

/** Connexion à l'horloge du moment (la session expire sinon quand on change de date). */
async function as(who: "a" | "b" | "admin") {
  state.headers = await f.login(who);
}
async function session() {
  const { getAuthService } = await import("@/server/auth/next");
  return (await getAuthService().getSession(state.headers))!;
}
async function openSpace(clientId: string) {
  const { getAuthService } = await import("@/server/auth/next");
  await getAuthService().openClientSpace(await session(), clientId);
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const visible = (html: string) => decode(html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ").trim());
/** HTML brut (entités gardées). */
async function render(page: "ecrans" | "planning"): Promise<string> {
  const { default: Page } = page === "ecrans" ? await import("./(client)/ecrans/page") : await import("./(client)/planning/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve({}) })) as ReactElement);
}
const todaySection = (html: string) => /<section aria-labelledby="titre-aujourdhui".*?<\/section>/.exec(html)![0];
const block = async () => todaySection(await render("ecrans"));
const lines = (html: string) => [...html.matchAll(/<li data-testid="creneau-du-jour".*?<\/li>/g)].map((m) => visible(m[0]));

/**
 * Lignes du bloc et lignes du jour sur la page Planning, ramenées à la même
 * forme « heures · nom | écrans » (« Toute la journée » = « 00:00 – minuit »).
 */
async function bothPages(): Promise<{ today: string[]; planning: string[]; phases: string[]; html: string }> {
  const html = await block();
  const rows = [...html.matchAll(/<li data-testid="creneau-du-jour" data-phase="(\w+)"[^>]*>(.*?)<\/li>/g)];
  const today = rows.map((m) =>
    visible(/<p [^>]*>(.*?)<\/p>/.exec(m[2]!)![1]!)
      .replace(/^Toute la journée/, "00:00 – minuit")
      .replace(/^All day/, "12:00\u00a0AM – midnight"),
  );
  const planningHtml = await render("planning");
  const day = /<li data-testid="jour-planning" class="[^"]*bg-creme">(.*?)(?=<li data-testid="jour-planning"|<\/ol>)/.exec(planningHtml)?.[1] ?? "";
  const planning = [...day.matchAll(/<li data-testid="ligne-planning">(.*?)<\/li>/g)].map((m) =>
    visible(m[1]!).replace(/ · (Remplace le contenu habituel|Dans la rotation|Diffusion express|Replaces[^·]*?|In the rotation|Express broadcast)(?= (Écrans\u00a0|Screens):)/, ""),
  );
  return { today, planning, phases: rows.map((m) => m[1]!), html };
}

describe("jamais en désaccord avec la page Planning", () => {
  const MOMENTS = [
    ["minuit pile", "2026-11-25T23:00:00Z"],
    ["une milliseconde avant minuit", "2026-11-26T22:59:59.999Z"],
    ["dimanche soir", "2026-11-29T22:30:00Z"],
    ["lundi 00:00", "2026-11-29T23:00:00Z"],
    ["31 décembre, 23:59", "2026-12-31T22:59:00Z"],
    ["nuit de mars, juste avant le saut", "2027-03-28T00:59:59Z"],
    ["nuit de mars, juste après", "2027-03-28T01:00:00Z"],
    ["octobre, premier 02:30", "2027-10-31T00:30:00Z"],
    ["octobre, second 02:30", "2027-10-31T01:30:00Z"],
  ] as const;

  it.each(MOMENTS)("%s : mêmes lignes, même ordre, pour le responsable et pour un gérant", async (_nom, now) => {
    at(now);
    const t = new Date(now).getTime();
    const h = (hours: number) => new Date(t + hours * 3_600_000).toISOString();
    await campaign("Nuit", [ids.bar], "01:30", "03:30");
    await campaign("Soirée partagée", [ids.vitrine, ids.terrasse], "22:00", "24:00", { mode: "rotation" });
    await campaign("Dimanche", [ids.terrasse], "", "", { ...ALL_DAY, frequency: "weekdays", weekdays: [7] });
    await express([ids.vitrine, ids.terrasse], h(-3), h(0)); // finit maintenant
    await express([ids.bar], h(0), h(4), { status: "pending" }); // commence maintenant
    await as("a");
    const owner = await bothPages();
    expect(owner.today.length).toBeGreaterThan(0);
    expect(owner.today).toEqual(owner.planning);
    // Même chose avec un serveur réglé sur un autre fuseau.
    process.env.TZ = "Pacific/Kiritimati";
    expect((await bothPages()).today).toEqual(owner.today);
    process.env.TZ = initialTz;

    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await f.handle.db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    const manager = await bothPages();
    expect(manager.today).toEqual(manager.planning);
    expect(manager.html).not.toContain("Terrasse");
    expect(manager.html).not.toContain("Dimanche");
  });

  it("bornes : fin = maintenant → terminé ; début = maintenant → en cours (ou en préparation si pas encore envoyée)", async () => {
    await campaign("Finit", [ids.bar], "09:00", "10:30");
    await campaign("Commence", [ids.bar], "10:30", "12:00");
    await express([ids.vitrine], "2026-11-26T08:30:00Z", "2026-11-26T09:30:00Z");
    await express([ids.terrasse], "2026-11-26T09:30:00Z", "2026-11-26T10:30:00Z", { status: "pending" });
    await as("a");
    const { today, planning, phases } = await bothPages();
    expect(today).toEqual(planning);
    expect(today.map((l, i) => `${l.split(" · ")[0]} ${phases[i]}`).sort()).toEqual([
      "09:00 – 10:30 past",
      "09:30 – 10:30 past",
      "10:30 – 11:30 preparing",
      "10:30 – 12:00 live",
    ]);
  });

  it("« jusqu'à la fermeture » après minuit : en cours ce soir jusqu'à minuit, puis « 00:00 – 01:00 » terminé le lendemain", async () => {
    await express([ids.bar], "2026-11-26T19:00:00Z", "2026-11-27T00:00:00Z");
    at("2026-11-26T22:30:00Z");
    await as("a");
    expect(lines(await block())).toEqual(["20:00 – minuit · Diffusion express\u00a0: Promo café Écrans\u00a0: Bar En cours"]);
    at("2026-11-27T00:00:00Z");
    expect(lines(await block())).toEqual(["00:00 – 01:00 · Diffusion express\u00a0: Promo café Écrans\u00a0: Bar Terminé"]);
  });
});

describe("gestes du commerçant pendant le créneau", () => {
  it("pause puis reprise : la ligne part et revient, comme sur le planning", async () => {
    const id = await campaign("Matinée", [ids.bar], "09:00", "12:00");
    // De quoi accepter la reprise : un visuel, un écran préparé (sa tâche de préparation arrive plus bas).
    await f.handle.db.insert(campaignMedia).values({ campaignId: id, mediaId: ids.promo, position: 0 });
    await f.handle.db.update(screens).set({ xiboDisplayGroupId: 102, xiboPlaylistId: 202, xiboLayoutId: 302 }).where(eq(screens.id, ids.bar));
    await as("a");
    const { ctx } = await session();
    const { pauseCampaign, resumeCampaign } = await import("@/server/campaigns/service");
    await pauseCampaign(ctx, id);
    const paused = await bothPages();
    expect(visible(paused.html)).toContain(NOTHING);
    expect(paused.planning).toEqual([]);
    // Écran pas encore prêt : reprise refusée, toujours rien d'annoncé.
    await expect(resumeCampaign(ctx, id, { now: NOW })).rejects.toThrow("n'est pas encore prêt");
    expect(lines(await block())).toEqual([]);
    await f.handle.db.insert(jobs).values({ type: "prepare_screen", clientId: f.ids.A, createdByRole: "system", status: "succeeded", payload: { screenId: ids.bar } });
    await resumeCampaign(ctx, id, { now: NOW });
    // T69 : « En préparation » tant que les écrans ne sont pas à jour, « En cours » ensuite.
    expect((await bothPages()).phases).toEqual(["preparing"]);
    await f.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.type, "sync_campaign"));
    const resumed = await bothPages();
    expect(resumed.phases).toEqual(["live"]);
    expect(resumed.today).toEqual(resumed.planning);
  });

  it("diffusion express arrêtée à la main : plus jamais « En cours »", async () => {
    const id = await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T11:00:00Z");
    await as("a");
    expect((await bothPages()).phases).toEqual(["live"]);
    const { cancelExpressBroadcast } = await import("@/server/express/service");
    await cancelExpressBroadcast((await session()).ctx, id, { now: NOW });
    const { today, planning, html } = await bothPages();
    expect([today, planning]).toEqual([[], []]);
    expect(visible(html)).toContain(NOTHING);
  });

  it("« En préparation » et « En cours » : mêmes états et mêmes mots que la page Diffusion express", async () => {
    await express([ids.vitrine], "2026-11-26T09:00:00Z", "2026-11-26T11:00:00Z");
    await express([ids.bar], "2026-11-26T09:20:00Z", "2026-11-26T11:00:00Z", { status: "pending" });
    await as("a");
    const { expressOverview } = await import("@/server/express/overview");
    const { current, upcoming } = await expressOverview((await session()).ctx, { now: NOW });
    const views = [...current, ...upcoming].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    const { phases, html } = await bothPages();
    expect(phases).toEqual(["live", "preparing"]);
    expect(views.map((v) => v.status)).toEqual(phases);
    lines(html).forEach((line, i) => expect(line.endsWith(` ${views[i]!.statusLabel}`), line).toBe(true));
  });
});

describe("écrans retirés, déplacés", () => {
  it("un des deux écrans passe chez un autre client : il disparaît de la ligne de A, B ne voit rien de A", async () => {
    await campaign("Matinée", [ids.vitrine, ids.bar], "09:00", "12:00");
    await express([ids.vitrine, ids.bar], "2026-11-26T09:00:00Z", "2026-11-26T11:00:00Z");
    await f.handle.db.update(screens).set({ clientId: f.ids.B, restaurantId: ids.nation }).where(eq(screens.id, ids.vitrine));
    await as("a");
    const a = await bothPages();
    expect(a.today).toEqual(a.planning);
    expect(lines(a.html)).toHaveLength(2);
    expect(a.html).not.toContain("Vitrine");
    expect(a.html).not.toContain("autre restaurant");
    await as("b");
    const b = await block();
    expect(lines(b)).toEqual([]);
    expect(visible(b)).toContain(NOTHING);
  });

  it("le seul écran est libéré : rien de programmé, et la page s'affiche", async () => {
    await campaign("Matinée", [ids.bar], "09:00", "12:00");
    await f.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, ids.bar));
    await as("a");
    const { html, planning } = await bothPages();
    expect(planning).toEqual([]);
    expect(visible(html)).toContain(NOTHING);
  });

  it("client sans aucun écran : la page s'affiche avec le bloc", async () => {
    await f.handle.db.delete(screens).where(eq(screens.clientId, f.ids.B));
    await as("b");
    expect(visible(await block())).toContain(NOTHING);
  });

  it("écran d'un autre client glissé dans une campagne de A : son nom n'apparaît jamais", async () => {
    await campaign("Matinée", [ids.bar, ids.four], "09:00", "12:00");
    await as("a");
    expect(lines(await block())).toEqual(["09:00 – 12:00 · Matinée Écrans\u00a0: Bar En cours"]);
  });
});

describe("comptes", () => {
  beforeEach(async () => {
    await campaign("Matinée", [ids.bar, ids.terrasse], "09:00", "12:00");
    await campaign("Galette secrète", [ids.four], "09:00", "12:00", { clientId: f.ids.B });
  });

  it("gérant sans aucun restaurant : rien, sans erreur", async () => {
    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await as("a");
    const html = await render("ecrans");
    expect(visible(todaySection(html))).toContain(NOTHING);
    for (const hidden of ["Matinée", "Bar", "Terrasse"]) expect(html).not.toContain(hidden);
  });

  it("campagne illisible d'un autre restaurant : le gérant qui n'y a pas accès ne voit pas « une partie… »", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await campaign("Illisible", [ids.terrasse], "08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
    await campaign("Illisible de B", [ids.four], "08:00", "20:00", { clientId: f.ids.B, frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" });
    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await f.handle.db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    await as("a");
    const html = await block();
    expect(lines(html)).toEqual(["09:00 – 12:00 · Matinée Écrans\u00a0: Bar + 1 écran d'un autre restaurant En cours"]);
    expect(html).not.toContain("Une partie du programme");
  });

  it("admin en anglais, passé de l'espace de A à celui de B : sa langue, et seulement le client ouvert", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    await openSpace(f.ids.A);
    const a = await bothPages();
    expect(a.today).toEqual(a.planning);
    expect(lines(a.html)[0]).toMatch(/^9:00.AM – 12:00.PM · Matinée Screens: Bar, Terrasse Playing now$/);
    await openSpace(f.ids.B);
    const b = await bothPages();
    expect(b.today).toEqual(b.planning);
    expect(b.html).toContain("Galette secrète");
    expect(b.html).not.toContain("Matinée");
  });
});

describe("noms et longues listes", () => {
  it("deux campagnes du même nom aux mêmes heures : deux lignes ; HTML écrit tel quel, jamais interprété", async () => {
    const nasty = `<img src=x onerror=alert(1)> & "Été"`;
    await campaign(nasty, [ids.bar], "09:00", "12:00");
    await campaign(nasty, [ids.bar], "09:00", "12:00");
    await f.handle.db.update(screens).set({ name: "<b>Bar</b>" }).where(eq(screens.id, ids.bar));
    await as("a");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const html = await block();
    expect(html).not.toMatch(/<img|<b>/);
    expect(lines(html)).toEqual(Array(2).fill(`09:00 – 12:00 · ${nasty} Écrans\u00a0: <b>Bar</b> En cours`));
    // Pas de « same key » de React.
    expect(error).not.toHaveBeenCalled();
  });

  it("nom de 300 caractères sans espace : entier, dans un texte qui se coupe", async () => {
    const long = "A".repeat(300);
    await campaign(long, [ids.bar], "09:00", "12:00");
    await as("a");
    const html = await block();
    expect(lines(html)[0]).toContain(long);
    expect(/<p class="([^"]*)"[^>]*>(?:(?!<\/p>).)*A{300}/.exec(html)![1]).toContain("wrap-anywhere");
  });

  it("8 créneaux en cours et 4 autres : les 8 affichés, 4 comptés ; le total est celui du planning", async () => {
    for (let i = 0; i < 8; i++) await campaign(`Encours${i}`, [ids.bar], "09:00", "12:00");
    for (let i = 0; i < 2; i++) await campaign(`Matin${i}`, [ids.bar], "06:00", "07:00");
    for (let i = 0; i < 2; i++) await campaign(`Soir${i}`, [ids.bar], "19:00", "20:00");
    await as("a");
    const { today, planning, phases, html } = await bothPages();
    expect(phases).toEqual(Array(8).fill("live"));
    expect(planning).toHaveLength(12);
    expect(today).toEqual(planning.filter((l) => l.includes("Encours")));
    expect(visible(html)).toContain("Et 4 autres créneaux aujourd'hui, à voir dans le planning.");
  });

  it("exactement 6 créneaux : aucun « autre créneau » ; 7 : « 1 autre créneau » au singulier, le plus ancien fini est replié", async () => {
    for (let i = 1; i <= 6; i++) await campaign(`C${i}`, [ids.bar], `0${i}:00`, `0${i}:30`);
    await as("a");
    expect(visible(await block())).not.toMatch(/autres? créneau/);
    await campaign("C7", [ids.bar], "07:00", "07:30");
    const html = await block();
    expect(visible(html)).toContain("Et 1 autre créneau aujourd'hui, à voir dans le planning.");
    expect(lines(html).map((l) => / · (\S+) /.exec(l)![1])).toEqual(["C2", "C3", "C4", "C5", "C6", "C7"]);
  });
});

describe("panne de lecture réelle", () => {
  it("la lecture des campagnes échoue en base : le bloc le dit, les cartes restent, aucun détail technique", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await as("a");
    const { getDataAccess } = await import("@/server/auth");
    vi.spyOn(getDataAccess().campaigns, "list").mockRejectedValue(new Error("Failed query: select secret"));
    const html = await render("ecrans");
    expect(todaySection(html)).toContain("Le programme du jour n&#x27;a pas pu être affiché.");
    expect(html.match(/data-testid="carte-ecran"/g)).toHaveLength(3);
    expect(html).not.toContain("Failed query");
    expect(visible(html)).not.toContain(NOTHING);
  });
});
