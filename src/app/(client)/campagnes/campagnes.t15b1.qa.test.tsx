// QA T15b1 : cas limites des pages « Nouvelle campagne » et « Modifier une
// campagne » avec le choix des écrans par restaurant, de bout en bout côté
// serveur (page → lecture des choix → garde → session better-auth → PGlite) et
// enregistrement par l'action réelle.
// - A et B ont tous deux un restaurant « Bastille » : jamais de mélange ;
// - écran déplacé d'un restaurant à l'autre après la création de la campagne ;
// - campagne qui vise un écran passé chez un autre client : ni case ni nom ;
// - parcours : cocher « Tout le restaurant » puis enregistrer → exactement ces écrans ;
// - client désactivé ; admin dans l'espace de B.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaignMedia, campaigns, campaignScreens, clients, jobs, media, restaurants, screens, sessions } from "@/server/db/schema";
import { groupByRestaurant } from "@/components/screen-picker";
import { FORM_IDLE, type CampaignFormState } from "./campaign-state";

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
const ids = {
  // A : Le Comptoir (Vitrine, Terrasse), Bastille (Bar, Salle)
  vitrine: "",
  terrasse: "",
  bar: "",
  salle: "",
  // B : Boulangerie Martin (Four à pain), Bastille (Comptoir B, Pétrin)
  four: "",
  comptoirB: "",
  petrin: "",
  menu: "",
  campA: "",
};
const B_SCREENS = ["Four à pain", "Comptoir B", "Pétrin"];
const A_SCREENS = ["Vitrine", "Terrasse", "Bar", "Salle"];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-campagnes-t15b1-qa-"));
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
  await db.update(clients).set({ active: true });
  await db.delete(restaurants).where(eq(restaurants.name, "Bastille"));
  ids.vitrine = await addScreen(f.ids.A, "Vitrine", 1, "Le Comptoir");
  ids.terrasse = await addScreen(f.ids.A, "Terrasse", 2, "Le Comptoir");
  ids.bar = await addScreen(f.ids.A, "Bar", 3, "Bastille");
  ids.salle = await addScreen(f.ids.A, "Salle", 4, "Bastille");
  ids.four = await addScreen(f.ids.B, "Four à pain", 5, "Boulangerie Martin");
  ids.comptoirB = await addScreen(f.ids.B, "Comptoir B", 6, "Bastille");
  ids.petrin = await addScreen(f.ids.B, "Pétrin", 7, "Bastille");
  ids.menu = (await db.insert(media).values({ clientId: f.ids.A, name: "Menu du midi", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 11 }).returning())[0]!.id;
  ids.campA = await addCampaign(f.ids.A, "Soirée", ids.menu, [ids.vitrine, ids.bar]);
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

/** Noms des écrans listés dans le bloc d'un restaurant. */
function screensOf(html: string, restaurant: string): string[] {
  const match = new RegExp(`<div data-testid="restaurant" data-restaurant="${restaurant}"[^>]*>(.*?)</ul></div>`).exec(html);
  if (!match) throw new Error(`restaurant « ${restaurant} » absent`);
  return [...match[1]!.matchAll(/data-ecran="([^"]+)"/g)].map((m) => m[1]!);
}
function restaurantBox(html: string, name: string): { attrs: string; text: string } {
  const match = new RegExp(`<div data-testid="restaurant" data-restaurant="${name}"[^>]*><label[^>]*><input([^>]*)/>(.*?)</label>`).exec(html);
  if (!match) throw new Error(`restaurant « ${name} » absent`);
  return { attrs: match[1]!, text: match[2]!.replace(/<[^>]+>/g, "") };
}
function screenBox(html: string, name: string): string | null {
  const match = new RegExp(`<label[^>]*data-ecran="${name}"[^>]*><input([^>]*)/>`).exec(html);
  return match ? match[1]! : null;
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
const form = (screenIds: string[], extra: Record<string, string> = {}) => ({
  espaceClientId: f.ids.A,
  name: "Happy hour",
  mediaIds: [ids.menu],
  screenIds,
  frequency: "daily",
  allDay: "1",
  startDate: "2037-01-02",
  endDate: "",
  mode: "replace",
  ...extra,
});
async function screensOfCampaign(campaignId: string): Promise<string[]> {
  const rows = await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId));
  return rows.map((r) => r.screenId).sort();
}

describe("QA T15b1 — deux clients avec un restaurant du même nom (« Bastille »)", () => {
  it("A ne voit que ses écrans sous « Bastille » ; B que les siens ; aucun identifiant croisé", async () => {
    await as("a");
    const a = await newPage();
    expect(a.match(/data-restaurant="Bastille"/g)).toHaveLength(1);
    expect(screensOf(a, "Bastille")).toEqual(["Bar", "Salle"]);
    for (const name of B_SCREENS) expect(a).not.toContain(name);
    for (const id of [ids.four, ids.comptoirB, ids.petrin, await restaurantId(f.ids.B, "Bastille")]) expect(a).not.toContain(id);

    await as("b");
    const b = await newPage();
    expect(b).toContain("Tous les restaurants");
    expect(b.match(/data-restaurant="Bastille"/g)).toHaveLength(1);
    expect(screensOf(b, "Bastille")).toEqual(["Comptoir B", "Pétrin"]);
    for (const name of A_SCREENS) expect(b).not.toContain(`data-ecran="${name}"`);
    for (const id of [ids.vitrine, ids.terrasse, ids.bar, ids.salle, await restaurantId(f.ids.A, "Bastille")]) expect(b).not.toContain(id);
  });

  it("admin dans l'espace de B : exactement ce que voit B (mêmes restaurants, mêmes écrans)", async () => {
    await as("b");
    const b = await newPage();
    await asAdminIn(f.ids.B);
    const admin = await newPage();
    const blocks = (html: string) => [...html.matchAll(/data-restaurant="([^"]+)"/g)].map((m) => m[1]!);
    const screensListed = (html: string) => [...html.matchAll(/data-ecran="([^"]+)"/g)].map((m) => m[1]!);
    expect(blocks(admin)).toEqual(blocks(b));
    expect(blocks(admin)).toEqual(["Bastille", "Boulangerie Martin"]);
    expect(screensListed(admin)).toEqual(screensListed(b));
    for (const id of [ids.vitrine, ids.terrasse, ids.bar, ids.salle]) expect(admin).not.toContain(id);
  });

  it("A forge l'écran « Bastille » de B dans sa campagne : refusé, la campagne garde ses écrans", async () => {
    await as("a");
    const result = await save(form([ids.bar, ids.comptoirB], { campaignId: ids.campA }));
    expect(typeof result).toBe("object");
    expect((result as CampaignFormState).status).toBe("error");
    expect(await screensOfCampaign(ids.campA)).toEqual([ids.vitrine, ids.bar].sort());
  });
});

describe("QA T15b1 — parcours : « Tout le restaurant » puis enregistrer", () => {
  it("les écrans du groupe « Bastille » proposés à A sont exactement ceux enregistrés dans la campagne", async () => {
    await as("a");
    const { loadFormChoices } = await import("@/server/campaigns/overview");
    const { requireClientSpace } = await import("@/server/auth/next");
    const session = await requireClientSpace();
    const choices = await loadFormChoices(session.ctx);
    expect(choices.multiRestaurant).toBe(true);
    const bastille = groupByRestaurant(
      choices.screens.map((s) => ({ ...s })),
      choices.restaurants,
    ).groups.find((g) => g.name === "Bastille")!;
    const picked = bastille.screens.map((s) => s.id);
    expect(picked.sort()).toEqual([ids.bar, ids.salle].sort());

    expect(await save(form(picked))).toBe("→ /campagnes?enregistree=creee");
    const [created] = await f.handle.db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.clientId, f.ids.A), eq(campaigns.name, "Happy hour")));
    expect(await screensOfCampaign(created!.id)).toEqual([ids.bar, ids.salle].sort());

    // Puis « Modifier » : Bastille entièrement cochée, Le Comptoir vide.
    const html = await editPage(created!.id);
    expect(restaurantBox(html, "Bastille").attrs).toContain('checked=""');
    expect(restaurantBox(html, "Bastille").text).toContain("2 sur 2");
    expect(restaurantBox(html, "Le Comptoir").attrs).not.toContain("checked");
    expect(restaurantBox(html, "Le Comptoir").text).toContain("0 sur 2");
    expect(html).toContain("2 écrans dans 1 restaurant sélectionnés");
  });

  it("un même écran envoyé deux fois (double clic sur des cases de groupe) n'est pas enregistré en double", async () => {
    await as("a");
    const result = await save(form([ids.bar, ids.bar, ids.salle]));
    // Refus propre ou dédoublonnage : jamais deux lignes pour le même écran.
    if (result === "→ /campagnes?enregistree=creee") {
      const [created] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Happy hour"));
      expect(await screensOfCampaign(created!.id)).toEqual([ids.bar, ids.salle].sort());
    } else {
      expect((result as CampaignFormState).status).toBe("error");
    }
  });
});

describe("QA T15b1 — Modifier après des changements côté écrans", () => {
  it("écran déplacé de Bastille au Comptoir après la création : coché sous Le Comptoir, cases de restaurant recalculées", async () => {
    await f.handle.db.update(screens).set({ restaurantId: await restaurantId(f.ids.A, "Le Comptoir") }).where(eq(screens.id, ids.bar));
    await as("a");
    const html = await editPage(ids.campA);
    expect(screensOf(html, "Le Comptoir")).toEqual(["Bar", "Terrasse", "Vitrine"]);
    expect(screensOf(html, "Bastille")).toEqual(["Salle"]);
    expect(screenBox(html, "Bar")).toContain('checked=""');
    // Le Comptoir : Bar + Vitrine cochés sur 3 → partiel ; Bastille : 0 sur 1.
    expect(restaurantBox(html, "Le Comptoir").attrs).not.toContain("checked");
    expect(restaurantBox(html, "Le Comptoir").text).toContain("2 sur 3");
    expect(restaurantBox(html, "Bastille").attrs).not.toContain("checked");
    expect(restaurantBox(html, "Bastille").text).toContain("0 sur 1");
    expect(html).toContain("2 écrans dans 1 restaurant sélectionnés");
  });

  it("dernier écran d'un restaurant déplacé : le restaurant vidé disparaît, le client garde le choix par restaurant", async () => {
    const comptoir = await restaurantId(f.ids.A, "Le Comptoir");
    await f.handle.db.update(screens).set({ restaurantId: comptoir }).where(eq(screens.id, ids.bar));
    await f.handle.db.update(screens).set({ restaurantId: comptoir }).where(eq(screens.id, ids.salle));
    await as("a");
    const html = await editPage(ids.campA);
    expect([...html.matchAll(/data-testid="restaurant" data-restaurant="([^"]+)"/g)].map((m) => m[1])).toEqual(["Le Comptoir"]);
    expect(restaurantBox(html, "Le Comptoir").text).toContain("2 sur 4");
  });

  it("campagne qui vise un écran passé chez B : A ne voit ni la case, ni le nom, ni le restaurant de B ; réenregistrer le retire", async () => {
    // Données reçues d'avant (l'interface admin refuse ce transfert tant que l'écran est dans une campagne).
    await f.handle.db
      .update(screens)
      .set({ clientId: f.ids.B, restaurantId: await restaurantId(f.ids.B, "Boulangerie Martin"), name: "Salle transférée" })
      .where(eq(screens.id, ids.salle));
    await f.handle.db.insert(campaignScreens).values({ campaignId: ids.campA, screenId: ids.salle });
    await as("a");
    const html = await editPage(ids.campA);
    expect(html).not.toContain("Salle transférée");
    expect(html).not.toContain("Boulangerie Martin");
    expect(html).not.toContain(`value="${ids.salle}"`);
    expect(screenBox(html, "Salle transférée")).toBeNull();
    // Bastille de A n'a plus que Bar (coché) : entièrement cochée ; compteur sans l'écran parti.
    expect(screensOf(html, "Bastille")).toEqual(["Bar"]);
    expect(restaurantBox(html, "Bastille").attrs).toContain('checked=""');
    expect(html).toContain("2 écrans dans 2 restaurants sélectionnés");

    // Le navigateur n'envoie que les cases affichées : l'enregistrement passe et ne garde que les écrans de A.
    const result = await save(form([ids.vitrine, ids.bar], { campaignId: ids.campA, name: "Soirée" }));
    expect(typeof result === "string" ? result : (result as CampaignFormState).status).toMatch(/^→ \/campagnes/);
    expect(await screensOfCampaign(ids.campA)).toEqual([ids.vitrine, ids.bar].sort());
  });
});

describe("QA T15b1 — client désactivé", () => {
  it("A désactivé : ni la page de création, ni la modification, ni l'enregistrement", async () => {
    await as("a");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const created = await newPage();
    expect(created).toMatch(/^(→ |404$)/);
    const edit = await editPage(ids.campA);
    expect(edit).toMatch(/^(→ |404$)/);
    for (const name of A_SCREENS) {
      expect(created).not.toContain(name);
      expect(edit).not.toContain(name);
    }
    const result = await save(form([ids.bar, ids.salle]));
    expect(result === "→ /campagnes?enregistree=creee").toBe(false);
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Happy hour"))).toHaveLength(0);
  });

  it("admin dans l'espace de B, puis B désactivé : plus les écrans ni les restaurants de B", async () => {
    await asAdminIn(f.ids.B);
    expect(await newPage()).toContain("Comptoir B");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    const html = await newPage();
    for (const name of B_SCREENS) expect(html).not.toContain(name);
    expect(html).not.toContain('data-restaurant="Bastille"');
  });
});

describe("QA T15b1 — admin hors de tout espace", () => {
  it("la page de création renvoie vers l'admin, sans aucun écran d'un client", async () => {
    await as("admin");
    const html = await newPage();
    expect(html).toBe("→ /admin");
  });
});
