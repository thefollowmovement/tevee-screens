// T08b : page « Modifier un écran » et ses actions serveur, de bout en bout
// (page → garde → session better-auth → base PGlite). Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés. Aucun appel au serveur des
// écrans ici : les actions écrivent en base ou créent une tâche.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SCREEN_NOT_READY } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { OTHER_TAB_ERROR } from "@/server/auth/next";
import { auditLog, jobs, media, screenItems, screens, sessions, type JobStep } from "@/server/db/schema";
import {
  ADDED,
  ALREADY_ADDED,
  DROP_NOT_SENT,
  DROP_WAITING,
  DURATION_INVALID,
  EDITOR_IDLE,
  MEDIA_NOT_READY,
  NOT_FOUND_MESSAGE,
  PUBLISH_ALREADY,
  PUBLISH_REQUESTED,
  type EditorActionState,
} from "./editor-state";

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
  usePathname: () => "/ecrans",
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    state.revalidated.push(p);
  },
  refresh: () => undefined,
}));
// Pas d'outils d'analyse des fichiers (ffprobe) pour les envois de T08d : le format est reconnu au contenu.
vi.mock("@/server/media/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/media/tools")>();
  return { ...original, getMediaTools: async () => original.NO_MEDIA_TOOLS };
});
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = {
  vitrine: "",
  terrasse: "",
  ecranB: "",
  menu: "",
  happy: "",
  brouillon: "",
  ancien: "",
  croissants: "",
  item1: "",
  item2: "",
  itemB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-modifier-ecran-"));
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
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  const [vitrine] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31, lastSeenAt: new Date() })
    .returning();
  const [terrasse] = await db.insert(screens).values({ clientId: f.ids.A, name: "Terrasse", xiboDisplayId: 2 }).returning();
  const [ecranB] = await db
    .insert(screens)
    .values({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3, xiboDisplayGroupId: 23, xiboPlaylistId: 33 })
    .returning();
  // Écrans préparés (la publication n'est permise qu'après une préparation réussie).
  for (const [screen, clientId] of [
    [vitrine!, f.ids.A],
    [ecranB!, f.ids.B],
  ] as const) {
    await db.insert(jobs).values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: screen.id }, createdByRole: "admin" });
  }
  const mk = (clientId: string, name: string, type: "image" | "video", extra: Partial<typeof media.$inferInsert> = {}) =>
    db
      .insert(media)
      .values({ clientId, name, type, sizeBytes: 1000, mimeType: type === "image" ? "image/png" : "video/mp4", ...extra })
      .returning()
      .then((r) => r[0]!);
  const menu = await mk(f.ids.A, "Menu du midi", "image", { xiboMediaId: 11 });
  const happy = await mk(f.ids.A, "Happy hour", "video", { xiboMediaId: 12 });
  const brouillon = await mk(f.ids.A, "Brouillon", "image");
  const ancien = await mk(f.ids.A, "Ancienne promo", "image", { xiboMediaId: 14, deletingAt: new Date() });
  const croissants = await mk(f.ids.B, "Croissants secrets", "image", { xiboMediaId: 15 });
  const [item1] = await db.insert(screenItems).values({ screenId: vitrine!.id, mediaId: menu.id, position: 0, durationSeconds: 15 }).returning();
  const [item2] = await db
    .insert(screenItems)
    .values({
      screenId: vitrine!.id,
      mediaId: happy.id,
      position: 1,
      // Deuxième passage de 02:30 le 25 octobre 2026 (heure d'hiver).
      fromAt: new Date("2026-10-25T01:30:00Z"),
      toAt: new Date("2026-11-30T23:00:00Z"),
    })
    .returning();
  const [itemB] = await db.insert(screenItems).values({ screenId: ecranB!.id, mediaId: croissants.id, position: 0 }).returning();
  Object.assign(ids, {
    vitrine: vitrine!.id,
    terrasse: terrasse!.id,
    ecranB: ecranB!.id,
    menu: menu.id,
    happy: happy.id,
    brouillon: brouillon.id,
    ancien: ancien.id,
    croissants: croissants.id,
    item1: item1!.id,
    item2: item2!.id,
    itemB: itemB!.id,
  });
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

/** HTML rendu (entités décodées), « → url » pour une redirection, « 404 ». */
async function page(id: string): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    const result = await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);
    return renderToStaticMarkup(result as ReactElement)
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

/** Texte visible d'un rendu HTML (balises et attributs retirés). */
function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

type ActionName = "ajouterMedia" | "ajouterMediaDepose" | "modifierElement" | "retirerElement" | "reordonnerElements" | "annulerModifications" | "publierEcran";

async function act(name: ActionName, values: Record<string, string | string[]>): Promise<EditorActionState | string> {
  const actions = await import("./actions");
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  try {
    return await actions[name](EDITOR_IDLE, fd);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const itemsOf = async (screenId: string) =>
  (
    await f.handle.db
      .select()
      .from(screenItems)
      .where(eq(screenItems.screenId, screenId))
      .orderBy(screenItems.position, screenItems.createdAt)
  ).map((i) => ({ id: i.id, mediaId: i.mediaId, position: i.position, d: i.durationSeconds, from: i.fromAt?.toISOString() ?? null, to: i.toAt?.toISOString() ?? null }));
const publishJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));

async function addPublishJob(status: "running" | "waiting" | "failed" | "succeeded", steps: JobStep["status"][]) {
  const keys = [
    ["sent", "Envoyée au serveur"],
    ["downloaded", "Téléchargée par l'écran"],
    ["confirmed", "Affichage confirmé par capture"],
  ] as const;
  await f.handle.db.insert(jobs).values({
    type: "publish",
    clientId: f.ids.A,
    status,
    payload: { screenId: ids.vitrine },
    steps: keys.map(([key, label], i) => ({ key, label, status: steps[i]! })),
    error: "Xibo a répondu 500 sur /api/playlist/widget",
    finishedAt: status === "failed" || status === "succeeded" ? new Date() : null,
  });
}

describe("page « Modifier un écran »", () => {
  it("liste ordonnée, réglages, mini médiathèque, compteur, 3 étapes, capture ; sans jargon ni données de B", async () => {
    await as("a");
    const html = await page(ids.vitrine);
    expect(html).toContain("Modifier l'écran « Vitrine »</h1>");
    // Liste dans l'ordre, avec type, durée et période.
    const first = html.indexOf("Menu du midi</h3>");
    const second = html.indexOf("Happy hour</h3>");
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    expect(html).toContain("Image · Durée\u00a0: 15 s");
    expect(html).toContain("Vidéo · Durée\u00a0: automatique (vidéo en entier)");
    expect(html).toContain("Période\u00a0: Tout le temps");
    // Changement d'heure d'octobre : heure de Paris précisée, valeur du champ en heure murale.
    expect(html).toContain("Période\u00a0: Du 25/10/2026 02:30 (heure d'hiver) au 01/12/2026 00:00");
    expect(html).toMatch(/name="debut"[^>]*value="2026-10-25T02:30"/);
    expect(html).toMatch(/name="fin"[^>]*value="2026-12-01T00:00"/);
    // Boutons accessibles (vrais <button>, libellés explicites) ; le premier ne peut pas monter.
    expect(html).toMatch(/<button type="button" disabled=""[^>]*aria-label="Monter « Menu du midi » d'une place"/);
    expect(html).toContain('aria-label="Descendre « Menu du midi » d\'une place"');
    expect(html).toMatch(/<button type="button" disabled=""[^>]*aria-label="Descendre « Happy hour » d'une place"/);
    expect(html).toContain('aria-label="Retirer « Happy hour » de l\'écran"');
    expect(html).toMatch(/<label[^>]*for="reglages-[^"]+-duree"[^>]*>Durée d'affichage \(en secondes\)<\/label>/);
    // Mini médiathèque : médias prêts ajoutables, les autres signalés et sans bouton.
    expect(html).toContain('aria-label="Ajouter « Menu du midi » à l\'écran"');
    expect(html).toContain('aria-label="Ajouter « Happy hour » à l\'écran"');
    expect(html).not.toContain('aria-label="Ajouter « Brouillon » à l\'écran"');
    expect(html).not.toContain('aria-label="Ajouter « Ancienne promo » à l\'écran"');
    expect(html).toContain("Pas encore envoyé vers les écrans");
    expect(html).toContain("En cours de suppression");
    expect(html).toContain('href="/mediatheque"');
    // Barre du bas : rien n'a encore été publié → 2 modifications.
    expect(html).toMatch(/data-testid="compteur-modifications"[^>]*>2 modifications pas encore publiées</);
    expect(html).toMatch(/<button type="button"[^>]*>Annuler<\/button>/);
    expect(html).toMatch(/<button type="submit" value="publier"[^>]*name="intention">Publier sur l'écran<\/button>/);
    // Suivi en 3 étapes (jamais publié : tout à faire).
    expect(html.match(/data-testid="etape-publication" data-etat="todo"/g)).toHaveLength(3);
    expect(html).toContain("1. Envoyée au serveur");
    expect(html).toContain("2. Téléchargée par l'écran");
    expect(html).toContain("3. Affichage confirmé par capture");
    expect(html).toContain("Pas encore publié.");
    // À l'écran en ce moment.
    expect(html).toContain("À l'écran en ce moment");
    expect(html).toContain("Pas encore de capture");
    expect(html).toContain('aria-label="Rafraîchir la capture de l\'écran Vitrine"');
    // Jamais les données de B, jamais de jargon.
    expect(html).not.toContain("Croissants secrets");
    expect(html).not.toContain(ids.croissants);
    expect(html).not.toMatch(/xibo|playlist|widget|layout|tâche|\/api\/playlist/i);
    expect(html).not.toContain("bandeau-espace");
  });

  it("écran vide : message clair, « Aucune modification à publier », pas de bouton Annuler", async () => {
    await as("a");
    const html = await page(ids.terrasse);
    expect(html).toContain("Rien ne passe encore sur cet écran.");
    expect(html).toContain("Aucune modification à publier");
    expect(html).not.toMatch(/>Annuler<\/button>/);
  });

  it("étapes : en cours, en attente (écran hors ligne), échec avec message, réussie ; compteur au singulier", async () => {
    await as("a");
    await addPublishJob("running", ["succeeded", "running", "pending"]);
    let html = await page(ids.vitrine);
    expect(html).toMatch(/data-etat="done"[^]*Envoyée au serveur[^]*Fait/);
    expect(html).toMatch(/data-etat="in_progress"[^]*Téléchargée par l'écran[^]*En cours…/);
    expect(html).toContain("Publication en cours…");

    await f.handle.db.delete(jobs).where(eq(jobs.type, "publish"));
    await addPublishJob("waiting", ["succeeded", "waiting", "pending"]);
    html = await page(ids.vitrine);
    expect(html).toMatch(/data-etat="waiting"[^>]*>[^]*?Téléchargée par l'écran[^]*?En attente\u00a0: écran éteint ou hors ligne/);
    expect(html).toContain("L'écran est hors ligne\u00a0: la publication reprendra toute seule dès qu'il se reconnecte.");

    await f.handle.db.delete(jobs).where(eq(jobs.type, "publish"));
    await addPublishJob("failed", ["succeeded", "failed", "pending"]);
    // Dates de demande fixées (T46) : le texte attendu ne dépend pas de l'heure où le test tourne.
    const requestedAt = (iso: string) => f.handle.db.update(jobs).set({ createdAt: new Date(iso) }).where(eq(jobs.type, "publish"));
    await requestedAt("2026-10-25T01:30:00.000Z");
    expect(await page(ids.vitrine)).toContain('Demandée le <time dateTime="2026-10-25T01:30:00.000Z">25/10/2026 02:30 (heure d\'hiver)</time>');
    await requestedAt("2026-11-27T17:05:00.000Z");
    html = await page(ids.vitrine);
    expect(html).toMatch(/data-etat="failed"[^>]*>[^]*?Téléchargée par l'écran[^]*?Échec/);
    expect(html).toContain("l'écran ne l'a pas téléchargé à temps");
    // T61 : le message nomme un bouton qui est vraiment dans la page.
    const named = /Vous pouvez réessayer avec « ([^»]+) »/.exec(html)?.[1];
    expect(named).toBeDefined();
    expect(html).toContain(`>${named}</button>`);
    expect(html).toContain('Demandée le <time dateTime="2026-11-27T17:05:00.000Z">27/11/2026 18:05</time>');
    // Le message technique de la tâche n'est jamais montré : ni code d'erreur
    // dans le texte visible (les attributs peuvent contenir « 500 » par hasard :
    // identifiant tiré au sort, heure en « .500Z »), ni « xibo » ni chemin
    // d'API nulle part dans le HTML.
    expect(visibleText(html)).not.toMatch(/\b(?:500|502|503|404)\b|\bHTTP\b/i);
    expect(html).not.toMatch(/xibo|\/api\//i);

    // Dernière publication réussie, instantané = liste actuelle sauf une durée.
    await f.handle.db.delete(jobs).where(eq(jobs.type, "publish"));
    await addPublishJob("succeeded", ["succeeded", "succeeded", "succeeded"]);
    const items = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({
        publishedItems: items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.id === ids.item1 ? 20 : i.d, fromAt: i.from, toAt: i.to })),
        publishedAt: new Date(),
      })
      .where(eq(screens.id, ids.vitrine));
    html = await page(ids.vitrine);
    expect(html.match(/data-testid="etape-publication" data-etat="done"/g)).toHaveLength(3);
    expect(html).toMatch(/data-testid="compteur-modifications"[^>]*>1 modification pas encore publiée</);
  });

  it("accès : autre client, admin dans l'espace de B, identifiant inconnu → 404 ; anonyme → /connexion ; admin hors espace → /admin", async () => {
    await as("b");
    expect(await page(ids.vitrine)).toBe("404");
    await as("a");
    expect(await page(ids.ecranB)).toBe("404");
    expect(await page("id-inconnu")).toBe("404");
    await asAdminIn(f.ids.B);
    expect(await page(ids.vitrine)).toBe("404");
    await asAdminIn(f.ids.A);
    const html = await page(ids.vitrine);
    expect(html).toContain("bandeau-espace");
    expect(html).toContain("Menu du midi");
    expect(html).not.toContain("Croissants secrets");
    await as("admin");
    expect(await page(ids.vitrine)).toBe("→ /admin");
    await as("anonyme");
    expect(await page(ids.vitrine)).toBe("→ /connexion");
  });
});

describe("actions de la page « Modifier un écran »", () => {
  const space = () => f.ids.A;

  it("ajouter : un média prêt va en fin de liste ; pas prêt / en suppression → refus clair", async () => {
    await as("a");
    expect(await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: space() })).toEqual({
      status: "ok",
      message: "« Menu du midi » a été ajouté à la fin de la liste.",
    });
    const items = await itemsOf(ids.vitrine);
    expect(items.map((i) => i.mediaId)).toEqual([ids.menu, ids.happy, ids.menu]);
    expect(items[2]!.position).toBe(2);
    expect(state.revalidated).toContain(`/ecrans/${ids.vitrine}`);
    expect(await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.brouillon, espaceClientId: space() })).toEqual({
      status: "error",
      message: MEDIA_NOT_READY("Brouillon"),
    });
    const deleting = await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.ancien, espaceClientId: space() });
    expect(deleting).toMatchObject({ status: "error" });
    expect((deleting as EditorActionState).message).toMatch(/suppression/);
    expect(await itemsOf(ids.vitrine)).toHaveLength(3);
  });

  it("modifier : durée (vide = automatique) et période en heure de Paris, avec refus lisibles", async () => {
    await as("a");
    const base = { itemId: ids.item1, espaceClientId: space() };
    expect(await act("modifierElement", { ...base, duree: "20", debut: "2026-03-29T03:00", fin: "2026-10-25T02:30" })).toMatchObject({
      status: "ok",
    });
    let item = (await itemsOf(ids.vitrine))[0]!;
    // 03:00 le jour du passage à l'heure d'été = 01:00 UTC ; 02:30 le 25 octobre = premier passage (heure d'été).
    expect(item).toMatchObject({ d: 20, from: "2026-03-29T01:00:00.000Z", to: "2026-10-25T00:30:00.000Z" });

    expect(await act("modifierElement", { ...base, duree: "", debut: "", fin: "" })).toMatchObject({ status: "ok" });
    item = (await itemsOf(ids.vitrine))[0]!;
    expect(item).toMatchObject({ d: null, from: null, to: null });

    // Heure sautée en mars : refus clair, rien n'est écrit.
    const gap = await act("modifierElement", { ...base, duree: "8", debut: "2026-03-29T02:15", fin: "" });
    expect(gap).toMatchObject({ status: "error" });
    expect((gap as EditorActionState).message).toContain("29/03/2026 à 02:15 n'existe pas à Paris");
    expect((await itemsOf(ids.vitrine))[0]).toMatchObject({ d: null, from: null });

    expect(await act("modifierElement", { ...base, duree: "abc", debut: "", fin: "" })).toEqual({ status: "error", message: DURATION_INVALID });
    expect(await act("modifierElement", { ...base, duree: "1.5", debut: "", fin: "" })).toEqual({ status: "error", message: DURATION_INVALID });
    expect(await act("modifierElement", { ...base, duree: "0", debut: "", fin: "" })).toMatchObject({
      status: "error",
      message: expect.stringContaining("entre 1 seconde et 24 heures"),
    });
    expect(await act("modifierElement", { ...base, duree: "", debut: "2026-06-02T10:00", fin: "2026-06-01T10:00" })).toMatchObject({
      status: "error",
      message: "La fin de la période d'affichage doit être après son début.",
    });
    expect(await act("modifierElement", { ...base, duree: "", debut: "", fin: "2038-01-02T10:00" })).toMatchObject({
      status: "error",
      message: expect.stringContaining("31 décembre 2037"),
    });
    expect((await itemsOf(ids.vitrine))[0]).toMatchObject({ d: null, from: null, to: null });
  });

  it("modifier : une date d'octobre renvoyée telle qu'affichée garde l'instant enregistré (heure d'hiver)", async () => {
    await as("a");
    expect(
      await act("modifierElement", { itemId: ids.item2, espaceClientId: space(), duree: "30", debut: "2026-10-25T02:30", fin: "2026-12-01T00:00" }),
    ).toMatchObject({ status: "ok" });
    expect((await itemsOf(ids.vitrine))[1]).toMatchObject({ d: 30, from: "2026-10-25T01:30:00.000Z", to: "2026-11-30T23:00:00.000Z" });
  });

  it("retirer, réordonner (liste complète), annuler (jamais publié → liste vide)", async () => {
    await as("a");
    expect(await act("reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1], espaceClientId: space() })).toEqual({
      status: "ok",
      message: "Ordre enregistré.",
    });
    expect((await itemsOf(ids.vitrine)).map((i) => i.id)).toEqual([ids.item2, ids.item1]);
    const partial = await act("reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item1], espaceClientId: space() });
    expect((partial as EditorActionState).message).toContain("La liste a changé entre-temps");

    expect(await act("retirerElement", { itemId: ids.item2, espaceClientId: space() })).toEqual({
      status: "ok",
      message: "« Happy hour » a été retiré de la liste.",
    });
    expect((await itemsOf(ids.vitrine)).map((i) => i.id)).toEqual([ids.item1]);
    expect(await act("retirerElement", { itemId: ids.item2, espaceClientId: space() })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });

    expect(await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: space() })).toEqual({
      status: "ok",
      message: "Modifications annulées\u00a0: rien n'avait encore été publié sur cet écran, la liste est vide.",
    });
    expect(await itemsOf(ids.vitrine)).toEqual([]);
  });

  it("annuler : retour à la dernière publication ; média publié supprimé entre-temps → message clair", async () => {
    await as("a");
    const items = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({ publishedItems: items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })) })
      .where(eq(screens.id, ids.vitrine));
    await act("retirerElement", { itemId: ids.item2, espaceClientId: space() });
    await act("modifierElement", { itemId: ids.item1, espaceClientId: space(), duree: "99", debut: "", fin: "" });
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.happy));
    const result = (await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: space() })) as EditorActionState;
    expect(result.status).toBe("ok");
    expect(result.message).toContain("Modifications annulées\u00a0: la liste est revenue à la dernière publication.");
    expect(result.message).toContain("« Happy hour » est en cours de suppression");
    expect(result.message).toContain("il n'a pas pu être remis");
    expect(await itemsOf(ids.vitrine)).toEqual([items[0]]);
  });

  it("publier : tâche créée puis réutilisée ; écran pas prêt ou média pas prêt → refus lisible", async () => {
    await as("a");
    expect(await act("publierEcran", { screenId: ids.vitrine, espaceClientId: space() })).toEqual({ status: "ok", message: PUBLISH_REQUESTED });
    expect(await act("publierEcran", { screenId: ids.vitrine, espaceClientId: space() })).toEqual({ status: "ok", message: PUBLISH_ALREADY });
    expect(await publishJobs()).toHaveLength(1);
    expect(await act("publierEcran", { screenId: ids.terrasse, espaceClientId: space() })).toEqual({ status: "error", message: SCREEN_NOT_READY });
    await f.handle.db.delete(jobs).where(eq(jobs.type, "publish"));
    await f.handle.db.insert(screenItems).values({ screenId: ids.vitrine, mediaId: ids.brouillon, position: 5 });
    const refused = (await act("publierEcran", { screenId: ids.vitrine, espaceClientId: space() })) as EditorActionState;
    expect(refused).toMatchObject({ status: "error" });
    expect(refused.message).toContain("« Brouillon » n'est pas encore prêt");
    expect(refused.message).not.toMatch(/xibo|\b\d{3}\b/i);
    expect(await publishJobs()).toHaveLength(0);
  });

  it("isolation : B ne peut ni ajouter, ni modifier, ni retirer, ni réordonner, ni annuler, ni publier sur l'écran de A", async () => {
    const before = await itemsOf(ids.vitrine);
    await as("b");
    const b = f.ids.B;
    const attempts: [ActionName, Record<string, string | string[]>][] = [
      ["ajouterMedia", { screenId: ids.vitrine, mediaId: ids.croissants, espaceClientId: b }],
      ["ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: b }],
      ["modifierElement", { itemId: ids.item1, duree: "5", debut: "", fin: "", espaceClientId: b }],
      ["retirerElement", { itemId: ids.item1, espaceClientId: b }],
      ["reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1], espaceClientId: b }],
      ["annulerModifications", { screenId: ids.vitrine, espaceClientId: b }],
      ["publierEcran", { screenId: ids.vitrine, espaceClientId: b }],
    ];
    for (const [name, values] of attempts) {
      expect(await act(name, values), name).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    }
    // A ne peut pas non plus ajouter le média de B ni toucher l'élément de B.
    await as("a");
    expect(await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.croissants, espaceClientId: f.ids.A })).toEqual({
      status: "error",
      message: NOT_FOUND_MESSAGE,
    });
    expect(await act("retirerElement", { itemId: ids.itemB, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    expect(await act("modifierElement", { itemId: ids.itemB, duree: "5", debut: "", fin: "", espaceClientId: f.ids.A })).toEqual({
      status: "error",
      message: NOT_FOUND_MESSAGE,
    });
    expect(await itemsOf(ids.vitrine)).toEqual(before);
    expect(await itemsOf(ids.ecranB)).toHaveLength(1);
    expect(await publishJobs()).toHaveLength(0);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.targetType, "screen"))).toEqual([]);
  });

  it("admin dans l'espace de B : refusé sur l'écran de A ; dans l'espace de A : agit pour A (audit avec l'admin réel)", async () => {
    await asAdminIn(f.ids.B);
    expect(await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.B })).toEqual({
      status: "error",
      message: NOT_FOUND_MESSAGE,
    });
    await asAdminIn(f.ids.A);
    expect(await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    const [entry] = await f.handle.db.select().from(auditLog).where(and(eq(auditLog.action, "screen_item.add"), eq(auditLog.targetId, ids.vitrine)));
    expect(entry).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.A, clientId: f.ids.A });
  });

  it("espace changé dans un autre onglet, anonyme, admin hors espace : refusés sans rien écrire", async () => {
    const before = await itemsOf(ids.vitrine);
    const all: [ActionName, Record<string, string | string[]>][] = [
      ["ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu }],
      ["modifierElement", { itemId: ids.item1, duree: "5", debut: "", fin: "" }],
      ["retirerElement", { itemId: ids.item1 }],
      ["reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1] }],
      ["annulerModifications", { screenId: ids.vitrine }],
      ["publierEcran", { screenId: ids.vitrine }],
    ];
    await as("a");
    for (const [name, values] of all) {
      expect(await act(name, { ...values, espaceClientId: f.ids.B }), name).toEqual({ status: "error", message: OTHER_TAB_ERROR });
      expect(await act(name, values), name).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    }
    await as("anonyme");
    for (const [name, values] of all) expect(await act(name, { ...values, espaceClientId: f.ids.A }), name).toBe("→ /connexion");
    await as("admin");
    for (const [name, values] of all) expect(await act(name, { ...values, espaceClientId: f.ids.A }), name).toBe("→ /admin");
    expect(await itemsOf(ids.vitrine)).toEqual(before);
    expect(await publishJobs()).toHaveLength(0);
  });
});

/** Version des réglages d'un élément, telle que la page la donne au formulaire. */
function versionOf(html: string, itemId: string): string {
  const m = new RegExp(`name="itemId" value="${itemId}"/>[^]*?name="version" value="([^"]*)"`).exec(html);
  if (!m) throw new Error(`version introuvable pour ${itemId}`);
  return m[1]!;
}

describe("T08c : la version des réglages d'un élément ne change qu'avec ses réglages visibles", () => {
  it("déplacement et fin de publication : même version (saisie refusée gardée) ; durée modifiée ou « Annuler » : nouvelle version", async () => {
    await as("a");
    const v1 = versionOf(await page(ids.vitrine), ids.item1);
    const v2 = versionOf(await page(ids.vitrine), ids.item2);

    // Déplacement (l'ordre change, pas les réglages).
    expect(await act("reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1], espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    let html = await page(ids.vitrine);
    expect(html.indexOf("Happy hour</h3>")).toBeLessThan(html.indexOf("Menu du midi</h3>"));
    expect(versionOf(html, ids.item1)).toBe(v1);
    expect(versionOf(html, ids.item2)).toBe(v2);

    // Fin d'une publication : le worker enregistre le widget de chaque élément et l'instantané publié.
    await f.handle.db.update(screenItems).set({ xiboWidgetId: 501 }).where(eq(screenItems.id, ids.item1));
    await f.handle.db.update(screenItems).set({ xiboWidgetId: 502 }).where(eq(screenItems.id, ids.item2));
    const items = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({ publishedItems: items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })), publishedAt: new Date() })
      .where(eq(screens.id, ids.vitrine));
    await addPublishJob("succeeded", ["succeeded", "succeeded", "succeeded"]);
    html = await page(ids.vitrine);
    expect(versionOf(html, ids.item1)).toBe(v1);
    expect(versionOf(html, ids.item2)).toBe(v2);

    // Réglage réellement modifié : nouvelle version pour CET élément seulement.
    expect(await act("modifierElement", { itemId: ids.item1, duree: "42", debut: "", fin: "", espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    html = await page(ids.vitrine);
    const v1b = versionOf(html, ids.item1);
    expect(v1b).not.toBe(v1);
    expect(versionOf(html, ids.item2)).toBe(v2);

    // « Annuler » remet les réglages publiés (réécrits) : nouvelle version, la saisie refusée est oubliée.
    expect(await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    html = await page(ids.vitrine);
    expect(versionOf(html, ids.item1)).not.toBe(v1b);
  });
});

describe("T08c : période terminée signalée sur la page", () => {
  it("fin de période passée : avertissement sur cet élément seulement ; fin à venir : rien", async () => {
    await f.handle.db.update(screenItems).set({ toAt: new Date("2026-01-01T00:00:00+01:00") }).where(eq(screenItems.id, ids.item1));
    await f.handle.db.update(screenItems).set({ fromAt: null, toAt: new Date("2037-12-31T23:59:00+01:00") }).where(eq(screenItems.id, ids.item2));
    await as("a");
    const html = await page(ids.vitrine);
    expect(html.match(/Cette période est terminée\u00a0: ce média ne passera plus\./g)).toHaveLength(1);
    const ended = html.indexOf("Cette période est terminée");
    expect(ended).toBeGreaterThan(html.indexOf("Menu du midi</h3>"));
    expect(ended).toBeLessThan(html.indexOf("Happy hour</h3>"));
  });
});

describe("T08d : dépôt d'un fichier sur la page « Modifier un écran »", () => {
  /** Envoi par la même route que la médiathèque (session = cookies de `state.headers`). */
  async function upload(bytes: Uint8Array, name: string, space = f.ids.A) {
    const { POST } = await import("@/app/api/medias/route");
    const headers = new Headers({
      host: "app.example.com",
      origin: "http://app.example.com",
      "content-type": "application/octet-stream",
      "x-espace-client": space,
    });
    const request = new Request(`http://app.example.com/api/medias?nom=${encodeURIComponent(name)}`, {
      method: "POST",
      body: bytes as BodyInit,
      headers,
      duplex: "half",
    } as RequestInit);
    const response = await POST(request);
    return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; media?: { id: string; name: string } } };
  }
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);

  /** Ce que fait le worker quand l'envoi vers les écrans réussit. */
  async function finishUpload(mediaId: string) {
    await f.handle.db.update(media).set({ xiboMediaId: 77 }).where(eq(media.id, mediaId));
    await f.handle.db
      .update(jobs)
      .set({ status: "succeeded", finishedAt: new Date() })
      .where(and(eq(jobs.type, "upload_media"), eq(jobs.clientId, f.ids.A)));
  }

  it("envoi réussi : média dans la médiathèque de A, « en attente » pendant l'envoi, puis ajouté en fin de liste et compté", async () => {
    await as("a");
    const counterBefore = visibleText(await page(ids.vitrine)).match(/(\d+) modifications? pas encore publiée/)?.[1] ?? "0";
    const sent = await upload(PNG, "Affiche soldes.png");
    expect(sent.status).toBe(201);
    const mediaId = sent.body.media!.id;
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, mediaId));
    expect(row).toMatchObject({ clientId: f.ids.A, name: "Affiche soldes.png" });

    // Pendant l'envoi vers les écrans : rien n'est ajouté.
    const values = { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A };
    expect(await act("ajouterMediaDepose", values)).toEqual({ status: "idle", message: DROP_WAITING, waiting: true });
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).toEqual([ids.menu, ids.happy]);

    await finishUpload(mediaId);
    expect(await act("ajouterMediaDepose", values)).toEqual({ status: "ok", message: ADDED("Affiche soldes.png") });
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).toEqual([ids.menu, ids.happy, mediaId]);
    expect(state.revalidated).toContain(`/ecrans/${ids.vitrine}`);
    // Rappel (réponse perdue, second onglet) : rien n'est rajouté.
    expect(await act("ajouterMediaDepose", values)).toEqual({ status: "ok", message: ALREADY_ADDED("Affiche soldes.png") });
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).toEqual([ids.menu, ids.happy, mediaId]);
    const html = visibleText(await page(ids.vitrine));
    expect(html).toContain("Affiche soldes.png");
    const counterAfter = html.match(/(\d+) modifications? pas encore publiée/)?.[1];
    expect(Number(counterAfter)).toBe(Number(counterBefore) + 1);
  });

  it("la page propose la zone de dépôt avec un vrai bouton « Choisir un fichier »", async () => {
    await as("a");
    const html = await page(ids.vitrine);
    expect(html).toContain("Ajouter un fichier de votre appareil");
    expect(html).toMatch(/<input[^>]*type="file"/);
    expect(html).toMatch(/<label[^>]*for="[^"]+"[^>]*>Choisir un fichier<\/label>/);
  });

  it("fichier refusé : message clair, rien dans la médiathèque ni sur l'écran", async () => {
    await as("a");
    const mediaBefore = await f.handle.db.select().from(media);
    const sent = await upload(new TextEncoder().encode("%PDF-1.7\n"), "devis.pdf");
    expect(sent.status).toBe(415);
    expect(sent.body.ok).toBe(false);
    expect(sent.body.error).toMatch(/format|JPG|PNG|MP4/i);
    expect(sent.body.error).not.toMatch(/xibo|http|\b4\d\d\b/i);
    expect(await f.handle.db.select().from(media)).toHaveLength(mediaBefore.length);
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("envoi vers les écrans en échec : message clair, rien ajouté ; média jamais envoyé : refus", async () => {
    await as("a");
    const sent = await upload(PNG, "Promo.png");
    const mediaId = sent.body.media!.id;
    await f.handle.db
      .update(jobs)
      .set({ status: "failed", error: "Xibo a répondu 500", finishedAt: new Date() })
      .where(and(eq(jobs.type, "upload_media"), eq(jobs.clientId, f.ids.A)));
    const failed = await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A });
    expect(failed).toMatchObject({ status: "error" });
    expect((failed as EditorActionState).message).not.toMatch(/xibo|500/i);
    // « Brouillon » : aucun envoi en cours ni réussi.
    expect(await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId: ids.brouillon, espaceClientId: f.ids.A })).toEqual({
      status: "error",
      message: DROP_NOT_SENT,
    });
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("isolation : B ne peut pas déposer sur l'écran de A, A ne peut pas lier le média de B ; autre onglet refusé", async () => {
    const before = await itemsOf(ids.vitrine);
    await as("b");
    // B envoie un fichier dans SA médiathèque puis tente de le lier à l'écran de A.
    const sent = await upload(PNG, "Pain.png", f.ids.B);
    expect(sent.status).toBe(201);
    const mediaB = sent.body.media!.id;
    await f.handle.db.update(media).set({ xiboMediaId: 88 }).where(eq(media.id, mediaB));
    await f.handle.db.update(jobs).set({ status: "succeeded", finishedAt: new Date() }).where(eq(jobs.clientId, f.ids.B));
    for (const mediaId of [mediaB, ids.menu]) {
      expect(await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.B })).toEqual({
        status: "error",
        message: NOT_FOUND_MESSAGE,
      });
    }
    // A ne peut lier ni le média tout juste envoyé par B, ni un ancien média de B.
    await as("a");
    for (const mediaId of [mediaB, ids.croissants]) {
      expect(await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toEqual({
        status: "error",
        message: NOT_FOUND_MESSAGE,
      });
    }
    // A ne peut pas déposer sur l'écran de B.
    expect(await act("ajouterMediaDepose", { screenId: ids.ecranB, mediaId: ids.menu, espaceClientId: f.ids.A })).toEqual({
      status: "error",
      message: NOT_FOUND_MESSAGE,
    });
    // Envoi depuis une page d'un autre espace (autre onglet) : refusé.
    expect((await upload(PNG, "x.png", f.ids.B)).status).toBe(409);
    expect(await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.B })).toEqual({
      status: "error",
      message: OTHER_TAB_ERROR,
    });
    expect(await itemsOf(ids.vitrine)).toEqual(before);
    expect(await itemsOf(ids.ecranB)).toHaveLength(1);
  });
});

describe("T08d : refus puis « Annuler » sur un écran déjà publié", () => {
  it("une date refusée n'écrit rien ; « Annuler » remet la liste et les champs publiés, le fichier déposé reste dans la médiathèque", async () => {
    await as("a");
    const published = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({
        publishedItems: published.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })),
        publishedAt: new Date(),
      })
      .where(eq(screens.id, ids.vitrine));
    const space = f.ids.A;
    // Une modification acceptée, puis une date refusée (02:30 n'existe pas le 29 mars 2026, heure d'été).
    expect(await act("modifierElement", { itemId: ids.item1, espaceClientId: space, duree: "40", debut: "", fin: "" })).toMatchObject({ status: "ok" });
    const refused = await act("modifierElement", { itemId: ids.item1, espaceClientId: space, duree: "40", debut: "2026-03-29T02:30", fin: "" });
    expect(refused).toMatchObject({ status: "error" });
    expect((await itemsOf(ids.vitrine)).find((i) => i.id === ids.item1)).toMatchObject({ d: 40, from: null });
    // Un média prêt ajouté depuis la page (comme un fichier déposé).
    const [deposed] = await f.handle.db
      .insert(media)
      .values({ clientId: space, name: "Déposé", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 16 })
      .returning();
    expect(await act("ajouterMediaDepose", { screenId: ids.vitrine, mediaId: deposed!.id, espaceClientId: space })).toMatchObject({ status: "ok" });
    expect(visibleText(await page(ids.vitrine))).toContain("2 modifications pas encore publiées");

    expect(await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: space })).toEqual({
      status: "ok",
      message: "Modifications annulées\u00a0: la liste est revenue à la dernière publication.",
    });
    const after = await itemsOf(ids.vitrine);
    expect(after.map(({ id, mediaId, d, from, to }) => ({ id, mediaId, d, from, to }))).toEqual(
      published.map(({ id, mediaId, d, from, to }) => ({ id, mediaId, d, from, to })),
    );
    const html = await page(ids.vitrine);
    expect(visibleText(html)).toContain("Aucune modification à publier");
    expect(html).toMatch(new RegExp(`id="reglages-${ids.item1}-duree"[^>]*value="15"|value="15"[^>]*id="reglages-${ids.item1}-duree"`));
    // Le média déposé reste dans la médiathèque du client.
    expect(await f.handle.db.select().from(media).where(eq(media.id, deposed!.id))).toHaveLength(1);
  });
});
