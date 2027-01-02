// T10b2a : page « Diffusion express », de bout en bout côté serveur
// (page → lecture → garde → session better-auth → base PGlite). Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés. Le
// formulaire (composant du navigateur) est rendu ici dans son état initial ;
// son comportement au clic est testé dans `express-form.test.tsx`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { EXPRESS_SCREEN_NOT_READY } from "@/server/express/page-data";
import { EXPRESS_FORM_IDLE, EXPRESS_FORM_INVALID, EXPRESS_SCREEN_TWICE, type ExpressFormState } from "./express-state";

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
const ids = { vitrine: "", terrasse: "", cuisine: "", fourB: "", promo: "", brouillon: "", croissants: "", expressB: "", restoA: "" };
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/(?!medias\/)|\bhttp\b|\b[45]\d\d\b|tâche|job|token/i;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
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
  const now = new Date();
  const screen = async (clientId: string, name: string, n: number, options: { prepared?: boolean; online?: boolean } = {}) => {
    const online = options.online ?? true;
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
      })
      .returning();
    if (options.prepared ?? true) {
      await db
        .insert(jobs)
        .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    }
    return row!;
  };
  const mk = async (clientId: string, name: string, xiboMediaId: number | null) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  const vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.vitrine = vitrine.id;
  ids.restoA = vitrine.restaurantId!;
  ids.terrasse = (await screen(f.ids.A, "Terrasse", 2, { online: false })).id;
  ids.cuisine = (await screen(f.ids.A, "Cuisine", 3, { prepared: false })).id;
  ids.fourB = (await screen(f.ids.B, "Four à pain", 4)).id;
  ids.promo = await mk(f.ids.A, "Promo café", 11);
  ids.brouillon = await mk(f.ids.A, "Brouillon", null);
  ids.croissants = await mk(f.ids.B, "Croissants secrets", 15);
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.B,
      mediaId: ids.croissants,
      startsAt: new Date(now.getTime() - 10 * 60_000),
      endsAt: new Date(now.getTime() + 3_600_000),
      status: "active",
      xiboEventId: 900,
    })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: ids.fourB });
  ids.expressB = b!.id;
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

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

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState> {
  const actions = await import("./actions");
  return actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
}

/** La case à cocher (balise `<input …>`) d'un écran, d'après son nom. */
function screenInput(html: string, name: string): string {
  const part = html.split('data-testid="ecran-choix"').find((p) => p.startsWith(` data-ecran="${name}"`));
  if (!part) throw new Error(`écran ${name} absent`);
  return /<input[^>]*>/.exec(part)![0];
}

/** Lignes de la liste des diffusions. */
function lines(html: string): string[] {
  return html.split('<li data-testid="diffusion"').slice(1);
}

describe("page « Diffusion express » : formulaire en 3 étapes", () => {
  it("visuels prêts, écrans avec leur état, hors ligne décoché, pas prêt grisé, 1 heure par défaut, sans jargon", async () => {
    await as("a");
    const html = await page();
    expect(html).toContain("Diffusion express</h1>");
    expect(html).toContain("1. Quel visuel\u00a0?");
    expect(html).toContain("2. Sur quels écrans\u00a0?");
    expect(html).toContain("3. Pendant combien de temps\u00a0?");
    // Étape 1 : seul le visuel prêt est proposé.
    expect(html).toContain("Promo café");
    expect(html).not.toContain("Brouillon");
    expect(html).toMatch(/<input type="radio"[^>]*name="mediaId" value="[^"]+"/);
    // Étape 2 : en ligne coché, hors ligne décoché, pas prêt grisé avec la raison.
    expect(screenInput(html, "Vitrine")).toMatch(/checked/);
    expect(screenInput(html, "Vitrine")).not.toMatch(/disabled/);
    expect(screenInput(html, "Terrasse")).not.toMatch(/checked/);
    expect(screenInput(html, "Terrasse")).not.toMatch(/disabled/);
    expect(screenInput(html, "Cuisine")).toMatch(/disabled/);
    expect(html).toContain(EXPRESS_SCREEN_NOT_READY);
    expect(html).toContain("Hors ligne");
    expect(html).toContain("En ligne");
    // Un seul restaurant : jamais le mot « restaurant ».
    expect(html).toContain("Tous les écrans");
    expect(html).not.toMatch(/restaurant/i);
    expect(html).toContain("1 écran sélectionné");
    // Étape 3 : « 1 heure » par défaut, pas « Jusqu'à la fermeture » (T10b2b).
    expect(html).toMatch(/<input type="radio"[^>]*name="fin" checked="" value="duree"/);
    expect(html).toMatch(/<input type="hidden" name="dureeMinutes" value="60"\/>/);
    expect(html).toContain("Jusqu'à une heure");
    expect(html).toContain("Dates personnalisées");
    expect(html).toMatch(/Jusqu&#x27;à la fermeture|Jusqu'à la fermeture/);
    // Récapitulatif.
    expect(html).toContain("Récapitulatif");
    expect(html).toContain("Maintenant");
    expect(html).toContain("pendant 1 heure");
    expect(html).toContain("Ensuite, chaque écran reprend automatiquement son contenu habituel.");
    expect(html).toMatch(/<button type="submit"[^>]*>Diffuser maintenant<\/button>/);
    expect(html).not.toContain("Remplacera");
    expect(html).toContain(`name="espaceClientId" value="${f.ids.A}"`);
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(JARGON);
  });

  it("isolation : A ne voit jamais le visuel, l'écran ni la diffusion de B (et inversement)", async () => {
    await as("a");
    const a = await page();
    for (const secret of ["Croissants secrets", "Four à pain", ids.fourB, ids.croissants, ids.expressB, f.ids.B]) {
      expect(a).not.toContain(secret);
    }
    expect(a).toContain("Aucune diffusion express en ce moment.");

    await as("b");
    const b = await page();
    for (const secret of ["Promo café", "Vitrine", "Terrasse", "Cuisine", ids.vitrine, ids.promo]) {
      expect(b).not.toContain(secret);
    }
    expect(lines(b)).toHaveLength(1);
    expect(lines(b)[0]).toContain("Croissants secrets");
    expect(lines(b)[0]).toContain("En cours");
    expect(lines(b)[0]).toContain("Four à pain");
  });

  it("admin dans l'espace de B : bandeau, et seulement les visuels, écrans et diffusions de B", async () => {
    await asAdminIn(f.ids.B);
    const html = await page();
    expect(html).toContain("Boulangerie Martin");
    expect(html).toContain("Croissants secrets");
    expect(html).toContain("Four à pain");
    expect(html).toContain(`name="espaceClientId" value="${f.ids.B}"`);
    for (const secret of ["Promo café", "Vitrine", "Terrasse"]) expect(html).not.toContain(secret);
  });

  it("admin hors espace → /admin ; anonyme → /connexion", async () => {
    await as("admin");
    expect(await page()).toBe("→ /admin");
    await as("anonyme");
    expect(await page()).toBe("→ /connexion");
  });

  it("plusieurs restaurants : écrans rangés par restaurant, « Tous les restaurants », « Tout le restaurant », compteur", async () => {
    const { db } = f.handle;
    const [montmartre] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
    await db.update(screens).set({ restaurantId: montmartre!.id }).where(eq(screens.id, ids.terrasse));
    await as("a");
    const html = await page();
    expect(html).toContain("Tous les restaurants");
    expect(html.match(/Tout le restaurant/g)).toHaveLength(2);
    expect(html).toContain('data-restaurant="Le Comptoir"');
    expect(html).toContain('data-restaurant="Montmartre"');
    const montmartreGroup = html.split('data-restaurant="Montmartre"')[1]!;
    expect(montmartreGroup).toContain('data-ecran="Terrasse"');
    expect(html).toContain("1 écran dans 1 restaurant sélectionné");
    expect(html).toContain("1 écran dans 1 restaurant</dd>");
    expect(html).not.toContain("Tous les écrans");
  });

  it("récapitulatif : « Remplacera la diffusion en cours sur : … » quand un écran coché a déjà une diffusion à l'antenne", async () => {
    await as("a");
    const result = await launch({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.vitrine], fin: "duree", dureeMinutes: "60" });
    expect(result.status).toBe("ok");
    const html = await page();
    expect(html).toContain("Remplacera la diffusion en cours sur\u00a0: Vitrine (« Promo café »)");
    // La diffusion de B (même en cours) n'est jamais annoncée.
    expect(html).not.toContain("Croissants");
  });
});

describe("page « Diffusion express » : liste des diffusions", () => {
  it("après « Diffuser maintenant » : la diffusion apparaît « En préparation » avec « Arrêter », jamais « diffusée »", async () => {
    await as("a");
    const result = await launch({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.vitrine], fin: "duree", dureeMinutes: "60" });
    expect(result.status).toBe("ok");
    expect(result.message).not.toMatch(/est diffusée|c'est diffusé/i);
    const [line] = lines(await page());
    expect(line).toMatch(/^ data-statut="preparing"/);
    expect(line).toContain("Promo café");
    expect(line).toContain("En préparation");
    expect(line).toContain("Vitrine");
    expect(line).toMatch(/<button type="button"[^>]*aria-label="Arrêter « Promo café »"[^>]*>Arrêter<\/button>/);
    expect(line).toContain("Arrêter la diffusion « Promo café »\u00a0?");
    expect(line).not.toContain("Réessayer l'arrêt");
  });

  it("« Arrêt en cours » : bouton « Réessayer l'arrêt », et la diffusion reste visible au-delà des 20 récentes", async () => {
    const { db } = f.handle;
    const now = Date.now();
    const [stuck] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: ids.promo,
        startsAt: new Date(now - 30 * 24 * 3_600_000),
        endsAt: new Date(now + 3_600_000),
        status: "cancelled",
        xiboEventId: 77,
      })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: stuck!.id, screenId: ids.vitrine });
    for (let i = 0; i < 22; i++) {
      await db.insert(expressBroadcasts).values({
        clientId: f.ids.A,
        mediaId: ids.promo,
        startsAt: new Date(now - (i + 1) * 3_600_000),
        endsAt: new Date(now - (i + 1) * 3_600_000 + 30 * 60_000),
        status: "ended",
      });
    }
    await as("a");
    const html = await page();
    const stopping = lines(html).filter((l) => l.startsWith(' data-statut="stopping"'));
    expect(stopping).toHaveLength(1);
    expect(stopping[0]).toContain("Arrêt en cours");
    expect(stopping[0]).toMatch(/<button type="submit"[^>]*>Réessayer l'arrêt<\/button>/);
    expect(stopping[0]).not.toContain("Oui, arrêter");
    // Rangée dans « En ce moment », avant l'historique.
    expect(html.indexOf('data-statut="stopping"')).toBeLessThan(html.indexOf("Dernières diffusions"));
    expect(lines(html).filter((l) => l.startsWith(' data-statut="ended"'))).toHaveLength(20);
  });

  it("« En cours » dont la dernière mise à jour a échoué : avertissement sans jargon", async () => {
    const { db } = f.handle;
    const now = Date.now();
    const [live] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.A,
        mediaId: ids.promo,
        startsAt: new Date(now - 10 * 60_000),
        endsAt: new Date(now + 3_600_000),
        status: "active",
        xiboEventId: 78,
      })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: live!.id, screenId: ids.vitrine });
    await db.insert(jobs).values({
      type: "sync_express",
      clientId: f.ids.A,
      status: "failed",
      error: "HTTP 500 sur PUT /api/schedule/78 (xibo)",
      payload: { broadcastId: live!.id },
      createdByRole: "client",
    });
    await as("a");
    const [line] = lines(await page());
    expect(line).toContain("En cours");
    expect(line).toContain(EXPRESS_LIVE_WARNING);
    expect(line.replace(/<[^>]*>/g, " ")).not.toMatch(JARGON);
    expect(line).toContain(">Arrêter</button>");
  });
});

describe("action « Diffuser maintenant » : reprise T10b1", () => {
  it("un écran envoyé deux fois → message sous le champ des écrans, rien de créé", async () => {
    await as("a");
    const result = await launch({
      espaceClientId: f.ids.A,
      mediaId: ids.promo,
      screenIds: [ids.vitrine, ids.vitrine],
      fin: "duree",
      dureeMinutes: "60",
    });
    expect(result).toEqual({ status: "error", message: EXPRESS_FORM_INVALID, errors: { screenIds: EXPRESS_SCREEN_TWICE } });
    expect(await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.A))).toHaveLength(0);
  });
});
