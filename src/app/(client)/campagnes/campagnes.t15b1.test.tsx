// T15b1 : pages « Nouvelle campagne » et « Modifier une campagne » avec le
// choix des écrans par restaurant, rendues côté serveur de bout en bout (page →
// lecture des choix → garde → session better-auth → base PGlite). Isolation :
// un client ne voit jamais les restaurants ni les écrans d'un autre (admin
// « dans l'espace » : ceux du client ouvert) ; un écran d'un autre client forgé
// dans le formulaire est refusé. Seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaignMedia, campaigns, campaignScreens, jobs, media, restaurants, screens, sessions } from "@/server/db/schema";
import { CHOICE_NOT_FOUND, FORM_IDLE, type CampaignFormState } from "./campaign-state";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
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
    throw new NotFound();
  },
  usePathname: () => "/campagnes",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { vitrine: "", terrasse: "", bar: "", salle: "", fourB: "", caisseB: "", menu: "", campA: "", campB: "" };
/** Restaurants et écrans de B : ne doivent jamais apparaître chez A. */
const SECRETS_B = ["Boulangerie Martin", "Nation secrète", "Four à pain", "Caisse secrète"];
/** Restaurants et écrans de A : ne doivent jamais apparaître chez B. */
const SECRETS_A = ["Le Comptoir", "Bastille", "Montmartre", "Vitrine", "Terrasse", "Salle"];
const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/|\b[45]\d\d\b|tâche/i;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-campagnes-t15b1-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

async function restaurantId(clientId: string, name: string): Promise<string> {
  const { db } = f.handle;
  const [found] = await db.select().from(restaurants).where(and(eq(restaurants.clientId, clientId), eq(restaurants.name, name)));
  if (found) return found.id;
  const [row] = await db.insert(restaurants).values({ clientId, name }).returning();
  return row!.id;
}

async function addScreen(clientId: string, name: string, n: number, restaurant: string): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(screens)
    .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n, restaurantId: await restaurantId(clientId, restaurant) })
    .returning();
  await db.insert(jobs).values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
  return row!.id;
}

async function addCampaign(clientId: string, name: string, mediaId: string, screenIds: string[]): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ clientId, name, frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace" })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
  for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  for (const name of ["Bastille", "Montmartre", "Nation secrète"]) await db.delete(restaurants).where(eq(restaurants.name, name));
  // A : Le Comptoir (Terrasse, Vitrine), Bastille (Bar, Salle), Montmartre (sans écran).
  ids.vitrine = await addScreen(f.ids.A, "Vitrine", 1, "Le Comptoir");
  ids.terrasse = await addScreen(f.ids.A, "Terrasse", 2, "Le Comptoir");
  ids.bar = await addScreen(f.ids.A, "Bar", 3, "Bastille");
  ids.salle = await addScreen(f.ids.A, "Salle", 4, "Bastille");
  await restaurantId(f.ids.A, "Montmartre");
  // B : un seul restaurant (Boulangerie Martin) avec « Four à pain ».
  ids.fourB = await addScreen(f.ids.B, "Four à pain", 5, "Boulangerie Martin");
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.menu = await mk(f.ids.A, "Menu du midi", 11);
  const croissants = await mk(f.ids.B, "Croissants secrets", 15);
  ids.campA = await addCampaign(f.ids.A, "Soirée", ids.menu, [ids.vitrine, ids.terrasse, ids.bar]);
  ids.campB = await addCampaign(f.ids.B, "Galette secrète", croissants, [ids.fourB]);
});

async function as(who: "a" | "b" | "admin") {
  state.headers = await f.login(who);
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
async function render(load: () => Promise<ReactElement>): Promise<string> {
  try {
    return decode(renderToStaticMarkup(await load()));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
async function newPage(): Promise<string> {
  const { default: Page } = await import("./nouvelle/page");
  return render(() => Page());
}
async function editPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/modifier/page");
  return render(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never));
}

/** Attributs de la case d'un écran (`checked=""` si cochée). */
function screenBox(html: string, name: string): string {
  const match = new RegExp(`<label[^>]*data-ecran="${name}"[^>]*><input([^>]*)/>`).exec(html);
  if (!match) throw new Error(`case « ${name} » absente`);
  return match[1]!;
}
/** Case « Tout le restaurant » et son texte « N sur M ». */
function restaurantBox(html: string, name: string): { attrs: string; text: string } {
  const match = new RegExp(`<div data-testid="restaurant" data-restaurant="${name}"[^>]*><label[^>]*><input([^>]*)/>(.*?)</label>`).exec(html);
  if (!match) throw new Error(`restaurant « ${name} » absent`);
  return { attrs: match[1]!, text: match[2]!.replace(/<[^>]+>/g, "") };
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}
async function save(values: Record<string, string | string[]>): Promise<CampaignFormState | string> {
  const actions = await import("./actions");
  try {
    return await actions.enregistrerCampagne(FORM_IDLE, formData(values));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const validForm = () => ({
  espaceClientId: f.ids.A,
  name: "Happy hour",
  mediaIds: [ids.menu],
  screenIds: [ids.vitrine],
  frequency: "daily",
  allDay: "1",
  startDate: "2037-01-02",
  endDate: "",
  mode: "replace",
});

describe("T15b1 — Nouvelle campagne : écrans par restaurant", () => {
  it("client à 2 restaurants : « Tous les restaurants », un bloc par restaurant qui a des écrans, rien coché, rien de B", async () => {
    await as("a");
    const html = await newPage();
    expect(html).toContain('data-testid="tous-restaurants"');
    expect(html).toContain("Tous les restaurants");
    expect([...html.matchAll(/data-testid="restaurant" data-restaurant="([^"]+)"/g)].map((m) => m[1])).toEqual(["Bastille", "Le Comptoir"]);
    expect(html.match(/Tout le restaurant/g)).toHaveLength(2);
    expect(html).not.toContain("Montmartre");
    expect(html).not.toContain("Tous les écrans");
    for (const name of ["Vitrine", "Terrasse", "Bar", "Salle"]) {
      expect(screenBox(html, name)).toContain('name="screenIds"');
      expect(screenBox(html, name)).not.toContain("checked");
    }
    expect(html).toContain("0 écran sélectionné");
    for (const secret of SECRETS_B) expect(html).not.toContain(secret);
    expect(html).not.toContain(ids.fourB);
    expect(html).not.toMatch(JARGON);
  });

  it("client à 1 restaurant : « Tous les écrans » et la liste, jamais le mot « restaurant », rien de A", async () => {
    await as("b");
    const html = await newPage();
    expect(html).toContain("Tous les écrans");
    expect(screenBox(html, "Four à pain")).toContain('name="screenIds"');
    expect(html).not.toMatch(/restaurant/i);
    for (const secret of SECRETS_A) expect(html).not.toContain(secret);
    for (const id of [ids.vitrine, ids.terrasse, ids.bar, ids.salle]) expect(html).not.toContain(id);
  });

  it("B a aussi plusieurs restaurants : A ne voit toujours ni ses restaurants ni ses écrans", async () => {
    ids.caisseB = await addScreen(f.ids.B, "Caisse secrète", 6, "Nation secrète");
    await as("a");
    const html = await newPage();
    for (const secret of SECRETS_B) expect(html).not.toContain(secret);
    expect(html).not.toContain(ids.caisseB);
    await as("b");
    const b = await newPage();
    expect(b).toContain("Tous les restaurants");
    expect([...b.matchAll(/data-restaurant="([^"]+)"/g)].map((m) => m[1])).toEqual(["Boulangerie Martin", "Nation secrète"]);
    for (const secret of SECRETS_A) expect(b).not.toContain(secret);
  });

  it("admin dans l'espace de A : voit la même chose que A ; dans l'espace de B : rien de A", async () => {
    await asAdminIn(f.ids.A);
    const html = await newPage();
    expect(html).toContain("Tous les restaurants");
    expect([...html.matchAll(/data-testid="restaurant" data-restaurant="([^"]+)"/g)].map((m) => m[1])).toEqual(["Bastille", "Le Comptoir"]);
    for (const secret of SECRETS_B) expect(html).not.toContain(secret);
    await asAdminIn(f.ids.B);
    const b = await newPage();
    expect(b).toContain("Tous les écrans");
    for (const secret of ["Bastille", "Montmartre", "Vitrine", "Terrasse", "Salle"]) expect(b).not.toContain(secret);
  });
});

describe("T15b1 — Modifier une campagne : sélection existante", () => {
  it("écrans déjà choisis cochés ; restaurant entier coché, restaurant partiel « 1 sur 2 » ; compteur juste", async () => {
    await as("a");
    const html = await editPage(ids.campA);
    for (const name of ["Vitrine", "Terrasse", "Bar"]) expect(screenBox(html, name)).toContain('checked=""');
    expect(screenBox(html, "Salle")).not.toContain("checked");
    const comptoir = restaurantBox(html, "Le Comptoir");
    expect(comptoir.attrs).toContain('checked=""');
    expect(comptoir.text).toContain("2 sur 2");
    const bastille = restaurantBox(html, "Bastille");
    expect(bastille.attrs).not.toContain("checked");
    expect(bastille.text).toContain("1 sur 2");
    expect(html).toContain("3 écrans dans 2 restaurants sélectionnés");
    expect(html).toContain("tout le restaurant Le Comptoir");
    for (const secret of SECRETS_B) expect(html).not.toContain(secret);
  });

  it("campagne de B ouverte par A : introuvable ; B voit sa campagne sans rien de A", async () => {
    await as("a");
    expect(await editPage(ids.campB)).toBe("404");
    await as("b");
    const html = await editPage(ids.campB);
    expect(screenBox(html, "Four à pain")).toContain('checked=""');
    expect(html).not.toMatch(/restaurant/i);
    for (const secret of SECRETS_A) expect(html).not.toContain(secret);
  });

  it("admin dans l'espace de A : mêmes cases cochées que A", async () => {
    await asAdminIn(f.ids.A);
    const html = await editPage(ids.campA);
    expect(restaurantBox(html, "Le Comptoir").attrs).toContain('checked=""');
    expect(restaurantBox(html, "Bastille").text).toContain("1 sur 2");
    await asAdminIn(f.ids.B);
    expect(await editPage(ids.campA)).toBe("404");
  });
});

describe("T15b1 — écran d'un autre client forgé dans le formulaire", () => {
  it("création et modification refusées (« introuvable »), rien n'est écrit", async () => {
    ids.caisseB = await addScreen(f.ids.B, "Caisse secrète", 6, "Nation secrète");
    await as("a");
    expect(await save({ ...validForm(), screenIds: [ids.vitrine, ids.caisseB] })).toEqual({ status: "error", message: CHOICE_NOT_FOUND, errors: {} });
    expect(await save({ ...validForm(), campaignId: ids.campA, screenIds: [ids.bar, ids.fourB] })).toEqual({
      status: "error",
      message: CHOICE_NOT_FOUND,
      errors: {},
    });
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A))).toHaveLength(1);
    const kept = await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ids.campA));
    expect(kept.map((r) => r.screenId).sort()).toEqual([ids.vitrine, ids.terrasse, ids.bar].sort());
    // Témoin : la même saisie avec les seuls écrans de A passe.
    expect(await save({ ...validForm(), screenIds: [ids.vitrine, ids.bar] })).toBe("→ /campagnes?enregistree=creee");
  });

  it("admin dans l'espace de A : écran de B refusé de la même façon", async () => {
    await asAdminIn(f.ids.A);
    expect(await save({ ...validForm(), screenIds: [ids.fourB] })).toEqual({ status: "error", message: CHOICE_NOT_FOUND, errors: {} });
  });
});
