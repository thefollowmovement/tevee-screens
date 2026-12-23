// QA T10b2b : « Jusqu'à la fermeture » de bout en bout côté serveur
// (action `lancerDiffusion` et page → service → garde → base PGlite). Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés ; l'horloge
// (`Date`) est celle « du serveur », réglée par test.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  auditLog,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
} from "@/server/db/schema";
import { EXPRESS_FORM_MESSAGES } from "@/server/express/rules";
import {
  EXPRESS_CHOICE_NOT_FOUND,
  EXPRESS_FORM_IDLE,
  EXPRESS_FORM_INVALID,
  EXPRESS_LAUNCH_REQUESTED,
  type ExpressFormState,
} from "./express-state";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  revalidated: [] as string[],
}));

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
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    state.revalidated.push(p);
  },
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { vitrine: "", terrasse: "", fourB: "", promo: "", croissants: "", restoA: "", restoB: "" };
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp\b|\b[45]\d\d\b|tâche|job|token/i;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-qa-"));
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
  vi.useRealTimers();
});

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcastScreens);
  await db.delete(expressBroadcasts);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants).where(eq(restaurants.name, "Montmartre"));
  await db.update(restaurants).set({ closingTime: null, openAllDay: false });
  const screen = async (clientId: string, name: string, n: number) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n, online: true, mediaStatus: "up_to_date", lastSeenAt: new Date() })
      .returning();
    await db
      .insert(jobs)
      .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    return row!;
  };
  const mk = async (clientId: string, name: string, xiboMediaId: number | null) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  const vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.vitrine = vitrine.id;
  ids.restoA = vitrine.restaurantId!;
  ids.terrasse = (await screen(f.ids.A, "Terrasse", 2)).id;
  const fourB = await screen(f.ids.B, "Four à pain", 4);
  ids.fourB = fourB.id;
  ids.restoB = fourB.restaurantId!;
  ids.promo = await mk(f.ids.A, "Promo café", 11);
  ids.croissants = await mk(f.ids.B, "Croissants secrets", 15);
});

/** Horloge du serveur (seul `Date` est simulé). */
function serverClock(iso: string): Date {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
  return new Date(iso);
}
async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
const closing = (restaurantId: string, time: string | null) =>
  f.handle.db.update(restaurants).set({ closingTime: time }).where(eq(restaurants.id, restaurantId));
async function addMontmartre(time: string | null): Promise<string> {
  const [m] = await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre", closingTime: time }).returning();
  await f.handle.db.update(screens).set({ restaurantId: m!.id }).where(eq(screens.id, ids.terrasse));
  return m!.id;
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}
async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState | string> {
  const actions = await import("./actions");
  try {
    const result = await actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
    for (const m of [result.message, ...Object.values(result.errors)]) if (m) expect(m).not.toMatch(JARGON);
    return result;
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const form = (over: Record<string, string | string[]> = {}) => ({
  espaceClientId: f.ids.A,
  mediaId: ids.promo,
  screenIds: [ids.vitrine],
  fin: "fermeture",
  ...over,
});
const broadcastsOf = (clientId: string) =>
  f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
const expressJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
const invalid = (errors: ExpressFormState["errors"]) => ({ status: "error", message: EXPRESS_FORM_INVALID, errors });

function decode(html: string): string {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}
async function page(): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    return decode(renderToStaticMarkup((await Page()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
/** La balise `<input>` de l'option « Jusqu'à la fermeture ». */
function closingInput(html: string): string {
  const m = /<input[^>]*name="fin"[^>]*value="fermeture"[^>]*>|<input[^>]*value="fermeture"[^>]*name="fin"[^>]*>/.exec(html);
  if (!m) throw new Error("option « fermeture » absente");
  return m[0];
}

// Jeudi 26 novembre 2026, 18:00 à Paris (UTC+1).
const EVENING = "2026-11-26T17:00:00Z";

describe("QA T10b2b — action lancerDiffusion, fin=fermeture", () => {
  it("un seul restaurant, fermeture 23:30 : diffusion jusqu'à 23:30 (heure de Paris), début = horloge du serveur", async () => {
    const now = serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await as("a");
    expect(await launch(form({ screenIds: [ids.vitrine, ids.terrasse] }))).toEqual({ status: "ok", message: EXPRESS_LAUNCH_REQUESTED, errors: {} });
    const rows = await broadcastsOf(f.ids.A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.startsAt.toISOString()).toBe(now.toISOString());
    expect(rows[0]!.endsAt.toISOString()).toBe("2026-11-26T22:30:00.000Z");
    expect(await expressJobs()).toHaveLength(1);
    expect(state.revalidated).toContain("/diffusion-express");
  });

  it("des champs de fin forgés (heureFin, dateFin, dureeMinutes) sont ignorés avec fin=fermeture", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await as("a");
    const r = await launch(form({ heureFin: "19:00", dateFin: "2026-12-30T10:00", dureeMinutes: "5", endsAt: "2030-01-01T00:00:00Z" }));
    expect(r).toMatchObject({ status: "ok" });
    const [row] = await broadcastsOf(f.ids.A);
    expect(row!.endsAt.toISOString()).toBe("2026-11-26T22:30:00.000Z");
  });

  it("un seul restaurant sans heure : message sous le champ de fin (champ-fin), sans le mot « restaurant », rien créé", async () => {
    serverClock(EVENING);
    await as("a");
    const r = await launch(form());
    expect(r).toEqual(invalid({ fin: "Indiquez d'abord l'heure de fermeture de votre commerce." }));
    expect(JSON.stringify(r)).not.toMatch(/restaurant/i);
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await expressJobs()).toHaveLength(0);
    expect(state.revalidated).toEqual([]);
  });

  it("un seul restaurant déjà fermé (ou fermeture dans moins de 5 min) : « Le commerce est déjà fermé. », rien créé", async () => {
    serverClock(EVENING);
    await as("a");
    for (const time of ["17:00", "18:04"]) {
      await closing(ids.restoA, time);
      expect(await launch(form())).toEqual(invalid({ fin: "Le commerce est déjà fermé." }));
    }
    // Exactement 5 minutes : accepté.
    await closing(ids.restoA, "18:05");
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const rows = await broadcastsOf(f.ids.A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.endsAt.toISOString()).toBe("2026-11-26T17:05:00.000Z");
  });

  it("fermeture exactement à 06:00 : le lendemain matin (T15d, plus « fermée »), diffusion jusqu'à 06:00 demain", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "06:00");
    await as("a");
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const rows = await broadcastsOf(f.ids.A);
    expect(rows).toHaveLength(1);
    // Vendredi 27 novembre 2026, 06:00 à Paris = 05:00Z.
    expect(rows[0]!.endsAt.toISOString()).toBe("2026-11-27T05:00:00.000Z");
  });

  it("deux restaurants, l'un sans heure : le restaurant est nommé sous le champ de fin, rien créé (tout ou rien)", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await addMontmartre(null);
    await as("a");
    expect(await launch(form({ screenIds: [ids.vitrine, ids.terrasse] }))).toEqual(
      invalid({ fin: "Montmartre n'a pas d'heure de fermeture." }),
    );
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await expressJobs()).toHaveLength(0);
    // Seul l'écran de Le Comptoir coché : accepté.
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
  });

  it("deux restaurants 23:30 et 01:30 : deux diffusions, deux tâches", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await addMontmartre("01:30");
    await as("a");
    expect(await launch(form({ screenIds: [ids.vitrine, ids.terrasse] }))).toMatchObject({ status: "ok" });
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.toISOString()).sort();
    expect(ends).toEqual(["2026-11-26T22:30:00.000Z", "2026-11-27T00:30:00.000Z"]);
    expect(await expressJobs()).toHaveLength(2);
  });

  it("formulaire forgé avec l'écran d'un autre client (restaurant ouvert) : « introuvable », rien créé chez personne", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await closing(ids.restoB, "23:30");
    for (const login of [() => as("a"), () => asAdminIn(f.ids.A)]) {
      await login();
      expect(await launch(form({ screenIds: [ids.vitrine, ids.fourB] }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
      expect(await launch(form({ screenIds: [ids.fourB] }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
      expect(await launch(form({ mediaId: ids.croissants }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
    }
    // B n'a pas d'heure : le refus de A ne doit pas révéler l'état de B.
    await closing(ids.restoB, null);
    await as("a");
    expect(await launch(form({ screenIds: [ids.fourB] }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await broadcastsOf(f.ids.B)).toHaveLength(0);
    expect(await expressJobs()).toHaveLength(0);
  });

  it("admin dans l'espace de B : la fermeture de B est utilisée, diffusion chez B", async () => {
    serverClock(EVENING);
    await closing(ids.restoB, "21:00");
    await asAdminIn(f.ids.B);
    expect(await launch(form({ espaceClientId: f.ids.B, mediaId: ids.croissants, screenIds: [ids.fourB] }))).toMatchObject({ status: "ok" });
    const [row] = await broadcastsOf(f.ids.B);
    expect(row!.endsAt.toISOString()).toBe("2026-11-26T20:00:00.000Z");
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
  });

  it("visuel manquant avec fin=fermeture : message sous le champ du visuel, rien créé", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await as("a");
    expect(await launch(form({ mediaId: "" }))).toEqual(invalid({ mediaId: EXPRESS_FORM_MESSAGES.mediaMissing }));
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
  });

  it("aucun écran avec fin=fermeture : message sous le champ des écrans", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await as("a");
    expect(await launch(form({ screenIds: [] }))).toMatchObject({ status: "error", errors: { screenIds: EXPRESS_FORM_MESSAGES.screensMissing } });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
  });

  it("nuit du passage à l'heure d'été (samedi 28 mars 2026, 23:00) : fermeture 02:30 → 03:00 heure d'été", async () => {
    serverClock("2026-03-28T22:00:00Z");
    await closing(ids.restoA, "02:30");
    await as("a");
    expect(await launch(form())).toMatchObject({ status: "ok" });
    const [row] = await broadcastsOf(f.ids.A);
    expect(row!.endsAt.toISOString()).toBe("2026-03-29T01:00:00.000Z");
  });

  it("minuit : fermeture 00:00 vue à 23:30 → jusqu'à minuit ; vue à 00:10 → déjà fermé", async () => {
    serverClock("2026-11-26T22:30:00Z");
    await closing(ids.restoA, "00:00");
    await as("a");
    expect(await launch(form())).toMatchObject({ status: "ok" });
    expect((await broadcastsOf(f.ids.A))[0]!.endsAt.toISOString()).toBe("2026-11-26T23:00:00.000Z");
    serverClock("2026-11-26T23:10:00Z");
    expect(await launch(form())).toEqual(invalid({ fin: "Le commerce est déjà fermé." }));
  });
});

describe("QA T10b2b — page serveur avec de vraies heures de fermeture", () => {
  it("un seul restaurant, 23:30 : option « Jusqu'à la fermeture (23:30) » active, jamais « restaurant »", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await as("a");
    const html = await page();
    expect(html).toContain("Jusqu'à la fermeture (23:30)");
    expect(closingInput(html)).not.toMatch(/disabled/);
    expect(html).not.toContain('href="/reglages"');
    expect(html).not.toMatch(/restaurant/i);
  });

  it("un seul restaurant sans heure : option grisée + lien vers /reglages", async () => {
    serverClock(EVENING);
    await as("a");
    const html = await page();
    expect(closingInput(html)).toMatch(/disabled/);
    expect(html).toMatch(/<a[^>]*href="\/reglages"[^>]*>Indiquer l'heure de fermeture<\/a>/);
    expect(html).not.toContain("Le commerce est déjà fermé");
    expect(html).not.toMatch(/restaurant/i);
  });

  it("un seul restaurant déjà fermé : option grisée « Le commerce est déjà fermé », pas de lien", async () => {
    serverClock(EVENING);
    await as("a");
    for (const time of ["17:00", "18:04"]) {
      await closing(ids.restoA, time);
      const html = await page();
      expect(closingInput(html)).toMatch(/disabled/);
      expect(html).toContain("Le commerce est déjà fermé");
      expect(html).not.toContain('href="/reglages"');
      expect(html).not.toMatch(/restaurant/i);
    }
  });

  it("l'heure de fermeture de B n'apparaît jamais chez A (isolation)", async () => {
    serverClock(EVENING);
    await closing(ids.restoB, "21:17");
    await as("a");
    const html = await page();
    expect(html).not.toContain("21:17");
    expect(html).not.toContain("Boulangerie Martin");
  });

  it("plusieurs restaurants : option active si un restaurant coché ferme plus tard ; aucun écran coché → grisée", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await addMontmartre("01:30");
    // Écrans vus à l'instant (horloge simulée) : en ligne, donc cochés par défaut.
    await f.handle.db.update(screens).set({ lastSeenAt: new Date() });
    await as("a");
    const html = await page();
    expect(html).toContain("Jusqu'à la fermeture");
    expect(closingInput(html)).not.toMatch(/disabled/);
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(JARGON);
    // Écrans hors ligne (pas cochés par défaut) : rien à calculer, option grisée.
    await f.handle.db.update(screens).set({ lastSeenAt: new Date(Date.now() - 6 * 3_600_000), online: false });
    expect(closingInput(await page())).toMatch(/disabled/);
  });
});

// ─── T15d : restaurants ouverts 24 h/24 ────────────────────────────────────
const allDay = (restaurantId: string, value = true) =>
  f.handle.db.update(restaurants).set({ openAllDay: value }).where(eq(restaurants.id, restaurantId));

describe("T15d — « Jusqu'à la fermeture » et ouvert 24 h/24", () => {
  it("un seul commerce ouvert 24 h/24 (même avec une heure gardée) : option grisée « Ouvert 24 h/24 », jamais « restaurant »", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await allDay(ids.restoA);
    await as("a");
    const html = await page();
    expect(closingInput(html)).toMatch(/disabled/);
    expect(html).toContain("Ouvert 24 h/24");
    expect(html).not.toContain("Jusqu'à la fermeture (23:30)");
    expect(html).not.toContain("Le commerce est déjà fermé");
    expect(html).not.toContain('href="/reglages"');
    expect(html).not.toMatch(/restaurant/i);
  });

  it("forgé côté serveur pour un commerce ouvert 24 h/24 : refus sous le champ de fin, rien créé", async () => {
    serverClock(EVENING);
    await closing(ids.restoA, "23:30");
    await allDay(ids.restoA);
    await as("a");
    expect(await launch(form())).toEqual(invalid({ fin: "Ouvert 24 h/24\u00a0: choisissez une autre fin." }));
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await expressJobs()).toHaveLength(0);
  });

  it("plusieurs restaurants tous 24 h/24 : option grisée avec la raison ; un seul des deux : refus nommé, rien créé", async () => {
    serverClock(EVENING);
    const montmartre = await addMontmartre("01:30");
    await allDay(ids.restoA);
    await allDay(montmartre);
    await f.handle.db.update(screens).set({ lastSeenAt: new Date() });
    await as("a");
    const html = await page();
    expect(closingInput(html)).toMatch(/disabled/);
    expect(html).toContain("sont ouverts 24 h/24.");
    expect(await launch(form({ screenIds: [ids.vitrine, ids.terrasse] }))).toEqual(
      invalid({ fin: "Le Comptoir et Montmartre sont ouverts 24 h/24." }),
    );
    // Montmartre ferme de nouveau à 01:30 : le restaurant 24 h/24 coché bloque encore l'envoi.
    await allDay(montmartre, false);
    expect(await launch(form({ screenIds: [ids.vitrine, ids.terrasse] }))).toEqual(
      invalid({ fin: "Le Comptoir est ouvert 24 h/24." }),
    );
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    // Seul l'écran de Montmartre : accepté.
    expect(await launch(form({ screenIds: [ids.terrasse] }))).toMatchObject({ status: "ok" });
  });
});
