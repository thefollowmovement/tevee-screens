// QA T10b2a : cas limites de la page « Diffusion express » (côté serveur,
// page → lecture → garde → base PGlite). Client sans écran ni visuel prêt,
// restaurants (dont un sans écran), « Arrêt en cours » au-delà des 20
// récentes (jamais celles d'un autre client), avertissement « En cours »,
// heure de fin au changement d'heure et à minuit : le récapitulatif (calculé
// dans le navigateur) dit la même chose que ce que le serveur enregistre.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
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
import { EXPRESS_LIVE_WARNING } from "@/server/express/display";
import { parseExpressEnd } from "@/server/express/end-input";
import { expressOverview } from "@/server/express/overview";
import { loadExpressPage } from "@/server/express/page-data";
import { endSummary } from "@/server/express/recap";
import { EXPRESS_FORM_IDLE, type ExpressFormState } from "./express-state";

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
const ids = { vitrine: "", terrasse: "", fourB: "", promo: "", croissants: "" };
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/(?!medias\/)|\bhttp\b|\b[45]\d\d\b|tâche|job|token/i;
let ctxA: AccessContext;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  ctxA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

async function screen(clientId: string, name: string, n: number, options: { online?: boolean; restaurantId?: string } = {}) {
  const { db } = f.handle;
  const online = options.online ?? true;
  const now = new Date();
  const [row] = await db
    .insert(screens)
    .values({
      clientId,
      name,
      xiboDisplayId: n,
      xiboDisplayGroupId: 20 + n,
      xiboPlaylistId: 30 + n,
      online,
      mediaStatus: "up_to_date",
      lastSeenAt: online ? now : new Date(now.getTime() - 3 * 3_600_000),
      ...(options.restaurantId ? { restaurantId: options.restaurantId } : {}),
    })
    .returning();
  await db.insert(jobs).values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
  return row!;
}

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcastScreens);
  await db.delete(expressBroadcasts);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants).where(eq(restaurants.name, "Montmartre"));
  await db.delete(restaurants).where(eq(restaurants.name, "Bastille"));
  ids.vitrine = (await screen(f.ids.A, "Vitrine", 1)).id;
  ids.terrasse = (await screen(f.ids.A, "Terrasse", 2)).id;
  ids.fourB = (await screen(f.ids.B, "Four à pain", 4)).id;
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.promo = await mk(f.ids.A, "Promo café", 11);
  ids.croissants = await mk(f.ids.B, "Croissants secrets", 15);
});

async function as(who: "a" | "b") {
  state.headers = await f.login(who);
}

function decode(html: string): string {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

async function page(): Promise<string> {
  const { default: Page } = await import("./page");
  return decode(renderToStaticMarkup((await Page()) as ReactElement));
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState> {
  const actions = await import("./actions");
  return actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
}

const lines = (html: string) => html.split('<li data-testid="diffusion"').slice(1);
const visibleText = (html: string) => html.replace(/<[^>]*>/g, " ");

async function onlyBroadcastOfA() {
  const rows = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.A));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("QA T10b2a — client sans écran / sans visuel prêt", () => {
  it("médiathèque vide et aucun écran : messages + lien vers la médiathèque, récapitulatif vide, envoi refusé champ par champ", async () => {
    const { db } = f.handle;
    await db.delete(screens).where(eq(screens.clientId, f.ids.A));
    await db.update(media).set({ xiboMediaId: null }).where(eq(media.clientId, f.ids.A)); // pas encore prêt
    await as("a");
    const html = await page();
    expect(html).toContain('data-testid="visuels-vide"');
    expect(html).toMatch(/<a[^>]*href="\/mediatheque"[^>]*>Importer un visuel dans la médiathèque<\/a>/);
    expect(html).toContain('data-testid="ecrans-vide"');
    expect(html).not.toContain("Tous les écrans");
    expect(html).not.toContain('name="mediaId"');
    expect(html).not.toContain('name="screenIds"');
    expect(html).toContain("à choisir");
    expect(html).toContain("0 écran</dd>");
    expect(visibleText(html)).not.toMatch(JARGON);
    // Ce que le navigateur enverrait (aucun visuel, aucun écran) : refus sous chaque champ.
    const result = await launch({ espaceClientId: f.ids.A, fin: "duree", dureeMinutes: "60" });
    expect(result.status).toBe("error");
    expect(Object.keys(result.errors).sort()).toEqual(["mediaId", "screenIds"]);
    expect(await db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.A))).toHaveLength(0);
  });
});

describe("QA T10b2a — restaurants", () => {
  it("2 restaurants dont un sans écran : niveau restaurant affiché, le restaurant vide n'apparaît pas, compteur juste", async () => {
    await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" });
    await as("a");
    const html = await page();
    expect(html).toContain("Tous les restaurants");
    expect(html.match(/Tout le restaurant/g)).toHaveLength(1);
    expect(html).toContain('data-restaurant="Le Comptoir"');
    expect(html).not.toContain("Montmartre");
    expect(html).toContain("2 écrans dans 1 restaurant sélectionnés");
    expect(html).not.toContain("Tous les écrans");
  });

  it("2 restaurants avec écrans : « 3 écrans dans 2 restaurants » ; B ne voit jamais les restaurants de A", async () => {
    const [montmartre] = await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
    await screen(f.ids.A, "Bar", 5, { restaurantId: montmartre!.id });
    await as("a");
    const html = await page();
    expect(html.match(/Tout le restaurant/g)).toHaveLength(2);
    expect(html).toContain("3 écrans dans 2 restaurants sélectionnés");
    expect(html).toContain("3 écrans dans 2 restaurants</dd>");
    await as("b");
    const b = await page();
    for (const secret of ["Montmartre", "Le Comptoir", "Bar", "Vitrine"]) expect(b).not.toContain(secret);
    expect(b).not.toMatch(/restaurant/i);
    expect(b).toContain("Tous les écrans");
  });
});

describe("QA T10b2a — liste des diffusions", () => {
  async function insertBroadcast(clientId: string, values: Partial<typeof expressBroadcasts.$inferInsert>, screenId: string) {
    const now = Date.now();
    const [row] = await f.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId,
        mediaId: clientId === f.ids.A ? ids.promo : ids.croissants,
        startsAt: new Date(now - 3_600_000),
        endsAt: new Date(now + 3_600_000),
        status: "active",
        ...values,
      })
      .returning();
    await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
    return row!;
  }
  async function endedHistory(clientId: string, screenId: string, n: number) {
    const now = Date.now();
    for (let i = 0; i < n; i++) {
      await insertBroadcast(
        clientId,
        { startsAt: new Date(now - (i + 1) * 3_600_000), endsAt: new Date(now - (i + 1) * 3_600_000 + 30 * 60_000), status: "ended" },
        screenId,
      );
    }
  }

  it("« Arrêt en cours » ancienne (retrait en échec) au-delà des 20 : visible, message sans jargon, « Réessayer l'arrêt »", async () => {
    const stuck = await insertBroadcast(
      f.ids.A,
      { startsAt: new Date(Date.now() - 40 * 24 * 3_600_000), status: "cancelled", xiboEventId: 77 },
      ids.vitrine,
    );
    await f.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.A,
      status: "failed",
      error: "HTTP 500 sur DELETE /api/schedule/77",
      payload: { broadcastId: stuck.id },
      createdByRole: "client",
    });
    // Annulée « propre » ancienne (retrait réussi) : ne doit PAS remonter.
    const done = await insertBroadcast(
      f.ids.A,
      { startsAt: new Date(Date.now() - 41 * 24 * 3_600_000), endsAt: new Date(Date.now() - 40 * 24 * 3_600_000), status: "cancelled", xiboEventId: null },
      ids.vitrine,
    );
    await f.handle.db.insert(jobs).values({ type: "sync_express", clientId: f.ids.A, status: "succeeded", payload: { broadcastId: done.id }, createdByRole: "client" });
    await endedHistory(f.ids.A, ids.vitrine, 21);
    await as("a");
    const html = await page();
    const stopping = lines(html).filter((l) => l.startsWith(' data-statut="stopping"'));
    expect(stopping).toHaveLength(1);
    expect(stopping[0]).toContain(`value="${stuck.id}"`);
    expect(stopping[0]).toMatch(/<button type="submit"[^>]*>Réessayer l'arrêt<\/button>/);
    expect(stopping[0]).toContain('data-testid="message-diffusion"');
    expect(visibleText(stopping[0]!)).not.toMatch(JARGON);
    expect(html).not.toContain(done.id);
    expect(lines(html)).toHaveLength(21);
  });

  it("« Arrêt en cours » ancienne de B : jamais dans la page de A (ni l'inverse)", async () => {
    const stuckB = await insertBroadcast(
      f.ids.B,
      { startsAt: new Date(Date.now() - 40 * 24 * 3_600_000), status: "cancelled", xiboEventId: 501 },
      ids.fourB,
    );
    await endedHistory(f.ids.B, ids.fourB, 21);
    await as("a");
    const a = await page();
    expect(a).not.toContain(stuckB.id);
    expect(a).not.toContain("Croissants");
    expect(lines(a)).toHaveLength(0);
    await as("b");
    const b = await page();
    expect(lines(b).filter((l) => l.startsWith(' data-statut="stopping"'))).toHaveLength(1);
  });

  it("avertissement : seulement si la DERNIÈRE tâche d'une « En cours » a échoué (pas après une reprise réussie, pas sur « Arrêt en cours »)", async () => {
    const recovered = await insertBroadcast(f.ids.A, { xiboEventId: 600 }, ids.vitrine);
    await f.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.A,
      status: "failed",
      error: "HTTP 500",
      payload: { broadcastId: recovered.id },
      createdByRole: "client",
      createdAt: new Date(Date.now() - 60_000),
    });
    await f.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.A,
      status: "succeeded",
      payload: { broadcastId: recovered.id },
      createdByRole: "client",
      createdAt: new Date(),
    });
    const stopping = await insertBroadcast(f.ids.A, { status: "cancelled", xiboEventId: 601 }, ids.terrasse);
    await f.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.A,
      status: "failed",
      error: "HTTP 500",
      payload: { broadcastId: stopping.id },
      createdByRole: "client",
    });
    await as("a");
    const html = await page();
    expect(html).not.toContain(EXPRESS_LIVE_WARNING);
    const live = lines(html).find((l) => l.includes(recovered.id))!;
    expect(live).toMatch(/^ data-statut="live"/);
    const stop = lines(html).find((l) => l.includes(stopping.id))!;
    expect(stop).toMatch(/^ data-statut="stopping"/);
    expect(visibleText(stop)).not.toMatch(JARGON);
  });

  it("l'avertissement d'une diffusion de B (dernière tâche en échec) n'apparaît jamais chez A", async () => {
    const bLive = await insertBroadcast(f.ids.B, { xiboEventId: 700 }, ids.fourB);
    await f.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.B,
      status: "failed",
      error: "HTTP 500",
      payload: { broadcastId: bLive.id },
      createdByRole: "client",
    });
    await as("a");
    expect(await page()).not.toContain(EXPRESS_LIVE_WARNING);
    await as("b");
    expect(await page()).toContain(EXPRESS_LIVE_WARNING);
  });
});

describe("QA T10b2a — heure de fin : récapitulatif = ce que le serveur enregistre", () => {
  /** Lance « Jusqu'à une heure » à l'instant `iso` (horloge figée) ; renvoie récapitulatif, fin enregistrée et fin affichée dans la liste. */
  async function atTime(iso: string, values: { fin: string; heureFin?: string; dateFin?: string; dureeMinutes?: string }) {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
    const now = new Date();
    const input = { fin: values.fin, dureeMinutes: values.dureeMinutes ?? "", heureFin: values.heureFin ?? "", dateFin: values.dateFin ?? "" };
    const recap = endSummary(input, now);
    await as("a");
    const result = await launch({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.vitrine], ...input });
    return { now, recap, result };
  }

  it("dernier dimanche d'octobre, 02:20 (heure d'été) : « 02:50 » = 02:50 heure d'été (30 min), récap = liste", async () => {
    const { now, recap, result } = await atTime("2026-10-25T00:20:00Z", { fin: "heure", heureFin: "02:50" });
    expect(result.status).toBe("ok");
    const b = await onlyBroadcastOfA();
    expect(b.endsAt.toISOString()).toBe("2026-10-25T00:50:00.000Z");
    expect(recap).toBe("jusqu'à 02:50 (heure d'été)");
    const view = (await expressOverview(ctxA, { data: createDataAccess(f.handle.db), now })).upcoming
      .concat((await expressOverview(ctxA, { data: createDataAccess(f.handle.db), now })).current)
      .find((v) => v.id === b.id)!;
    expect(view.endLabel).toBe(recap);
  });

  it("dernier dimanche d'octobre, 02:20 (heure d'été) : « 02:10 » = 02:10 heure d'hiver, récap = enregistré", async () => {
    const { recap, result } = await atTime("2026-10-25T00:20:00Z", { fin: "heure", heureFin: "02:10" });
    expect(result.status).toBe("ok");
    expect((await onlyBroadcastOfA()).endsAt.toISOString()).toBe("2026-10-25T01:10:00.000Z");
    expect(recap).toBe("jusqu'à 02:10 (heure d'hiver)");
  });

  it("dernier dimanche d'octobre, « 1 heure » à 02:30 (heure d'été) : fin 02:30 heure d'hiver, 60 min réelles", async () => {
    const { now, recap, result } = await atTime("2026-10-25T00:30:00Z", { fin: "duree", dureeMinutes: "60" });
    expect(result.status).toBe("ok");
    expect(recap).toBe("pendant 1 heure");
    const b = await onlyBroadcastOfA();
    expect(b.endsAt.getTime() - now.getTime()).toBe(3_600_000);
    const o = await expressOverview(ctxA, { data: createDataAccess(f.handle.db), now });
    expect([...o.current, ...o.upcoming].find((v) => v.id === b.id)!.endLabel).toBe("jusqu'à 02:30 (heure d'hiver)");
  });

  it("dernier dimanche de mars, 01:30 : « 02:30 » n'existe pas → récap « à préciser », refus sous l'heure de fin, rien créé", async () => {
    const { recap, result } = await atTime("2026-03-29T00:30:00Z", { fin: "heure", heureFin: "02:30" });
    expect(recap).toBeNull();
    expect(result.status).toBe("error");
    expect(Object.keys(result.errors)).toEqual(["heureFin"]);
    expect(result.errors.heureFin).toMatch(/n'existe pas/);
    expect(await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.A))).toHaveLength(0);
  });

  it("dernier dimanche de mars, 01:30 : « Dates personnalisées » 29/03 02:30 refusée sous la date", async () => {
    const { recap, result } = await atTime("2026-03-29T00:30:00Z", { fin: "date", dateFin: "2026-03-29T02:30" });
    expect(recap).toBeNull();
    expect(Object.keys(result.errors)).toEqual(["dateFin"]);
  });

  it("minuit : à 23:50, « 00:30 » = demain 00:30, récap « jusqu'à demain 00:30 » = enregistré", async () => {
    const { now, recap, result } = await atTime("2026-11-26T22:50:00Z", { fin: "heure", heureFin: "00:30" });
    expect(result.status).toBe("ok");
    const b = await onlyBroadcastOfA();
    expect(b.endsAt.toISOString()).toBe("2026-11-26T23:30:00.000Z");
    expect(recap).toBe("jusqu'à demain 00:30");
    const o = await expressOverview(ctxA, { data: createDataAccess(f.handle.db), now });
    expect([...o.current, ...o.upcoming].find((v) => v.id === b.id)!.endLabel).toBe(recap);
  });

  it("valeurs proposées (minuit) : à 23:50, « Jusqu'à une heure » proposée = demain 01:00, au moins 1 h", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-26T22:50:00Z") });
    const now = new Date();
    const pd = await loadExpressPage(ctxA, now);
    expect(pd.defaults.heureFin).toBe("01:00");
    const end = parseExpressEnd({ fin: "heure", heureFin: pd.defaults.heureFin, dureeMinutes: "", dateFin: "" }, now);
    expect(end.ok && end.endsAt.getTime() - now.getTime()).toBeGreaterThanOrEqual(3_600_000);
  });

  // Corrigé au tour 2 (était un `it.fails` de la QA). Constat d'origine : la page propose « dans au moins 1 h, arrondie au quart
  // d'heure » (`suggestedEnd`, page-data.ts). Le dernier dimanche d'octobre à
  // 02:20 heure d'été, la valeur proposée est « 02:30 » (= 02:30 heure
  // d'hiver, 1 h 10 plus tard), mais « 02:30 » existe deux fois et le serveur
  // retient la PREMIÈRE encore à venir (02:30 heure d'été) : 10 minutes au lieu
  // d'au moins 1 heure. Le récapitulatif l'affiche honnêtement (« jusqu'à 02:30
  // (heure d'été) »), mais la valeur proposée ne tient pas sa promesse.
  // Même chose pour « Dates personnalisées » (2026-10-25T02:30).
  it("valeurs proposées au changement d'heure d'octobre (02:20 heure d'été) : au moins 1 h", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-25T00:20:00Z") });
    const now = new Date();
    const pd = await loadExpressPage(ctxA, now);
    const byTime = parseExpressEnd({ fin: "heure", heureFin: pd.defaults.heureFin, dureeMinutes: "", dateFin: "" }, now);
    const byDate = parseExpressEnd({ fin: "date", heureFin: "", dureeMinutes: "", dateFin: pd.defaults.dateFin }, now);
    expect(byTime.ok && byTime.endsAt.getTime() - now.getTime()).toBeGreaterThanOrEqual(3_600_000);
    expect(byDate.ok && byDate.endsAt.getTime() - now.getTime()).toBeGreaterThanOrEqual(3_600_000);
  });
});
