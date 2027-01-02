// T09c : page « Campagnes », formulaire et actions serveur, de bout en bout
// (page → service des campagnes → garde → session better-auth → base PGlite).
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés. Aucun
// appel au serveur des écrans : les actions écrivent en base et créent une tâche.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { OTHER_TAB_ERROR } from "@/server/auth/next";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { MESSAGES } from "@/server/campaigns/validate";
import { auditLog, campaignMedia, campaigns, campaignScreens, jobs, media, screens, sessions } from "@/server/db/schema";
import {
  ACTION_IDLE,
  CAMPAIGN_NOT_FOUND,
  CHOICE_NOT_FOUND,
  DELETION_REQUESTED,
  FORM_IDLE,
  FORM_INVALID,
  PAUSED,
  RESUMED,
  type CampaignActionState,
  type CampaignFormState,
} from "./campaign-state";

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
  usePathname: () => "/campagnes",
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
const ids = {
  vitrine: "",
  terrasse: "",
  ecranB: "",
  menu: "",
  happy: "",
  brouillon: "",
  croissants: "",
  live: "",
  next: "",
  ended: "",
  paused: "",
  deleting: "",
  campB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-campagnes-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

type CampaignInsert = typeof campaigns.$inferInsert;

async function addCampaign(values: Omit<CampaignInsert, "mode"> & { mode?: CampaignInsert["mode"] }, mediaIds: string[], screenIds: string[]) {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ mode: "replace", ...values })
    .returning();
  for (const [position, mediaId] of mediaIds.entries()) await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position });
  for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!;
}

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  const [vitrine] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31 })
    .returning();
  const [terrasse] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, name: "Terrasse", xiboDisplayId: 2, xiboDisplayGroupId: 22, xiboPlaylistId: 32 })
    .returning();
  const [ecranB] = await db
    .insert(screens)
    .values({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3, xiboDisplayGroupId: 23, xiboPlaylistId: 33 })
    .returning();
  for (const [screen, clientId] of [
    [vitrine!, f.ids.A],
    [terrasse!, f.ids.A],
    [ecranB!, f.ids.B],
  ] as const) {
    await db.insert(jobs).values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: screen.id }, createdByRole: "admin" });
  }
  const mk = (clientId: string, name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    db
      .insert(media)
      .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", ...extra })
      .returning()
      .then((r) => r[0]!);
  const menu = await mk(f.ids.A, "Menu du midi", { xiboMediaId: 11 });
  const happy = await mk(f.ids.A, "Happy hour", { xiboMediaId: 12, type: "video", mimeType: "video/mp4" });
  const brouillon = await mk(f.ids.A, "Brouillon");
  const croissants = await mk(f.ids.B, "Croissants secrets", { xiboMediaId: 15 });

  const live = await addCampaign(
    { clientId: f.ids.A, name: "Promo permanente", frequency: "daily", allDay: true, startDate: "2026-01-01" },
    [menu.id, happy.id],
    [vitrine!.id, terrasse!.id],
  );
  const next = await addCampaign(
    {
      clientId: f.ids.A,
      name: "Soirée de Noël 2037",
      frequency: "once",
      allDay: false,
      startTime: "18:00",
      endTime: "22:00",
      startDate: "2037-12-24",
      endDate: "2037-12-24",
      mode: "rotation",
    },
    [happy.id],
    [vitrine!.id],
  );
  const ended = await addCampaign(
    { clientId: f.ids.A, name: "Soldes 2001", frequency: "weekdays", weekdays: [6, 7], allDay: true, startDate: "2001-01-06", endDate: "2001-01-28" },
    [menu.id],
    [terrasse!.id],
  );
  const paused = await addCampaign(
    { clientId: f.ids.A, name: "Brunch du dimanche", frequency: "weekdays", weekdays: [7], startTime: "10:00", endTime: "14:00", startDate: "2026-01-04", status: "paused" },
    [menu.id],
    [vitrine!.id],
  );
  const deleting = await addCampaign(
    { clientId: f.ids.A, name: "Ancienne affiche", frequency: "daily", allDay: true, startDate: "2026-01-01", deletingAt: new Date() },
    [menu.id],
    [vitrine!.id],
  );
  const campB = await addCampaign(
    { clientId: f.ids.B, name: "Galette secrète", frequency: "daily", allDay: true, startDate: "2026-01-01" },
    [croissants.id],
    [ecranB!.id],
  );
  Object.assign(ids, {
    vitrine: vitrine!.id,
    terrasse: terrasse!.id,
    ecranB: ecranB!.id,
    menu: menu.id,
    happy: happy.id,
    brouillon: brouillon.id,
    croissants: croissants.id,
    live: live.id,
    next: next.id,
    ended: ended.id,
    paused: paused.id,
    deleting: deleting.id,
    campB: campB.id,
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

async function listPage(searchParams: Record<string, string> = {}): Promise<string> {
  const { default: Page } = await import("./page");
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
}
async function newPage(): Promise<string> {
  const { default: Page } = await import("./nouvelle/page");
  return render(() => Page());
}
async function editPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/modifier/page");
  return render(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never));
}

/** Les lignes (une par campagne) : nom → HTML de la ligne. */
function lines(html: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const part of html.split('<li data-testid="campagne"').slice(1)) {
    const name = /<h2[^>]*>([^<]*)<\/h2>/.exec(part)?.[1] ?? "";
    result.set(name, part);
  }
  return result;
}

type ListActionName = "mettreEnPause" | "reprendre" | "dupliquer" | "supprimer";

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function act(name: ListActionName, campaignId: string, espaceClientId = f.ids.A): Promise<CampaignActionState | string> {
  const actions = await import("./actions");
  try {
    return await actions[name](ACTION_IDLE, formData({ campaignId, espaceClientId }));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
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
  name: "Happy hour du vendredi",
  mediaIds: [ids.happy, ids.menu],
  screenIds: [ids.vitrine],
  frequency: "weekdays",
  weekdays: ["5"],
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2037-01-02",
  endDate: "2037-03-27",
  mode: "rotation",
});

const row = async (id: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const syncJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"));
const mediaOf = async (id: string) =>
  (await f.handle.db.select().from(campaignMedia).where(eq(campaignMedia.campaignId, id)).orderBy(campaignMedia.position)).map((m) => m.mediaId);
const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/|\b[45]\d\d\b|tâche/i;

describe("page « Campagnes » : liste et onglets", () => {
  it("une ligne par campagne : état, « En clair », écrans, période, mode, actions ; sans données de B ni jargon", async () => {
    await as("a");
    const html = await listPage();
    expect(html).toContain("Campagnes</h1>");
    expect(html).toMatch(/<a[^>]*href="\/campagnes\/nouvelle"[^>]*>Nouvelle campagne<\/a>/);
    const l = lines(html);
    expect([...l.keys()].sort()).toEqual(
      ["Ancienne affiche", "Brunch du dimanche", "Promo permanente", "Soirée de Noël 2037", "Soldes 2001"].sort(),
    );

    const live = l.get("Promo permanente")!;
    expect(live).toMatch(/^ data-etat="live"/);
    expect(live).toContain("En diffusion maintenant");
    expect(live).toContain("En clair\u00a0: </span>Tous les jours, toute la journée");
    expect(live).toContain("Terrasse, Vitrine");
    expect(live).toContain("À partir du jeudi 1er janvier 2026, sans date de fin");
    expect(live).toContain(">Remplace<");
    // Pas de fichier sur le disque dans ce test : vignette remplacée par « Pas d'aperçu ».
    expect(live).toContain("Pas d'aperçu");

    const next = l.get("Soirée de Noël 2037")!;
    expect(next).toMatch(/^ data-etat="next"/);
    expect(next).toContain("Prochaine\u00a0: jeu. 24 déc. 2037 18:00");
    expect(next).toContain("Le jeudi 24 décembre 2037");
    expect(next).toContain(">Dans la rotation<");

    const ended = l.get("Soldes 2001")!;
    expect(ended).toMatch(/^ data-etat="ended"/);
    expect(ended).toContain("Terminée");
    expect(ended).toContain("Du samedi 6 janvier 2001 au dimanche 28 janvier 2001");

    const paused = l.get("Brunch du dimanche")!;
    expect(paused).toMatch(/^ data-etat="paused"/);
    expect(paused).toContain("En pause");
    expect(paused).toMatch(/<button type="submit"[^>]*aria-label="Reprendre « Brunch du dimanche »"[^>]*>Reprendre<\/button>/);

    // Actions d'une campagne active : vrais liens et boutons, libellés explicites.
    expect(live).toMatch(new RegExp(`<a[^>]*href="/campagnes/${ids.live}/modifier"[^>]*>Modifier</a>`));
    expect(live).toContain('aria-label="Modifier « Promo permanente »"');
    expect(live).toMatch(/<button type="submit"[^>]*aria-label="Pause « Promo permanente »"[^>]*>Pause<\/button>/);
    expect(live).toMatch(/<button type="submit"[^>]*aria-label="Dupliquer « Promo permanente »"[^>]*>Dupliquer<\/button>/);
    expect(live).toMatch(/<button type="button"[^>]*aria-label="Supprimer « Promo permanente »"[^>]*>Supprimer<\/button>/);
    // Confirmation de suppression dans une vraie boîte de dialogue.
    expect(live).toContain("Supprimer la campagne « Promo permanente »\u00a0?");
    expect(live).toMatch(/<button type="submit"[^>]*>Oui, supprimer<\/button>/);
    expect(live).toContain(`name="espaceClientId" value="${f.ids.A}"`);

    // En cours de suppression : affichée comme telle, sans actions.
    const deleting = l.get("Ancienne affiche")!;
    expect(deleting).toMatch(/^ data-etat="deleting"/);
    expect(deleting).toContain("En cours de suppression");
    expect(deleting).not.toMatch(/>(Modifier|Pause|Reprendre|Dupliquer|Supprimer)</);

    expect(html).not.toContain("Galette secrète");
    expect(html).not.toContain(ids.campB);
    expect(html).not.toContain("Croissants secrets");
    expect(html).not.toMatch(JARGON);
    expect(html).not.toContain("bandeau-espace");
  });

  it("onglets : En diffusion / Programmées / Terminées (en pause et en suppression : seulement dans « Toutes »)", async () => {
    await as("a");
    const names = async (onglet: string) => [...lines(await listPage({ onglet })).keys()];
    expect(await names("en-diffusion")).toEqual(["Promo permanente"]);
    expect(await names("programmees")).toEqual(["Soirée de Noël 2037"]);
    expect(await names("terminees")).toEqual(["Soldes 2001"]);
    expect(await names("n-importe-quoi")).toHaveLength(5);
    const html = await listPage({ onglet: "programmees" });
    expect(html).toMatch(/<a aria-current="page"[^>]*href="\/campagnes\?onglet=programmees">Programmées<\/a>/);
    expect(html).toMatch(/<a[^>]*href="\/campagnes"[^>]*>Toutes<\/a>/);
    // Onglet vide : message clair.
    await f.handle.db.delete(campaigns).where(eq(campaigns.id, ids.next));
    expect(await listPage({ onglet: "programmees" })).toContain("Aucune campagne programmée.");
  });

  it("état vide accueillant, avec un lien pour créer la première campagne", async () => {
    await f.handle.db.delete(campaigns).where(eq(campaigns.clientId, f.ids.A));
    await as("a");
    const html = await listPage();
    expect(html).toContain("Pas encore de campagne");
    expect(html).toMatch(/<a[^>]*href="\/campagnes\/nouvelle"[^>]*>Créer ma première campagne<\/a>/);
    expect(html).not.toContain("Filtrer les campagnes");
  });

  it("mise à jour des écrans : en cours, puis échec lisible (sans détail technique) avec « Réessayer la mise à jour »", async () => {
    await as("a");
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "running",
      payload: { campaignId: ids.live, syncRequests: 1 },
      createdByRole: "client",
    });
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.paused, syncRequests: 1 },
      error: "Xibo a répondu 500 sur /api/schedule",
      createdByRole: "client",
      finishedAt: new Date(),
    });
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.deleting, syncRequests: 1 },
      error: CAMPAIGN_MESSAGES.screenNotReady,
      createdByRole: "client",
      finishedAt: new Date(),
    });
    const l = lines(await listPage());
    expect(l.get("Promo permanente")).toContain("Mise à jour des écrans en cours…");
    const paused = l.get("Brunch du dimanche")!;
    expect(paused).toContain(CAMPAIGN_MESSAGES.failed);
    expect(paused).not.toMatch(JARGON);
    // Réessayer = recliquer « Pause » sur une campagne en pause (T09b).
    expect(paused).toMatch(/<button type="submit"[^>]*aria-label="Réessayer la mise à jour de « Brunch du dimanche »"[^>]*>Réessayer la mise à jour<\/button>/);
    expect(l.get("Promo permanente")).not.toContain("Réessayer la mise à jour");
    // Suppression en échec : message lisible conservé, seul bouton « Réessayer la suppression ».
    const deleting = l.get("Ancienne affiche")!;
    expect(deleting).toContain(CAMPAIGN_MESSAGES.screenNotReady);
    expect(deleting).toMatch(/aria-label="Réessayer la suppression de « Ancienne affiche »"[^>]*>Réessayer la suppression<\/button>/);
    expect(deleting).not.toMatch(/>(Modifier|Pause|Dupliquer)</);
  });

  it("tâche d'un autre client sur l'identifiant d'une campagne de A : sans effet sur la page de A", async () => {
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.B,
      status: "failed",
      payload: { campaignId: ids.live, syncRequests: 1 },
      error: "panne",
      createdByRole: "admin",
    });
    await as("a");
    expect(lines(await listPage()).get("Promo permanente")).not.toContain("maj-ecrans");
  });

  it("bandeau après un enregistrement ; protections de la page (non connecté, admin hors espace)", async () => {
    await as("a");
    expect(await listPage({ enregistree: "creee" })).toContain("Campagne créée.");
    expect(await listPage({ enregistree: "<script>" })).not.toContain("campagne-enregistree");
    await as("anonyme");
    expect(await listPage()).toBe("→ /connexion");
    await as("admin");
    expect(await listPage()).toBe("→ /admin");
  });

  it("admin dans l'espace de B : voit les campagnes de B seulement, avec le bandeau", async () => {
    await asAdminIn(f.ids.B);
    const html = await listPage();
    expect([...lines(html).keys()]).toEqual(["Galette secrète"]);
    expect(html).toContain("bandeau-espace");
    expect(html).toContain(`name="espaceClientId" value="${f.ids.B}"`);
  });
});

describe("actions de la liste", () => {
  it("Pause puis Reprendre : statut changé, mise à jour des écrans demandée, page revalidée", async () => {
    await as("a");
    expect(await act("mettreEnPause", ids.live)).toEqual({ status: "ok", message: PAUSED });
    expect((await row(ids.live))!.status).toBe("paused");
    expect((await syncJobs()).filter((j) => j.payload.campaignId === ids.live)).toHaveLength(1);
    expect(state.revalidated).toContain("/campagnes");
    // Recliquer « Pause » (réessayer) relance la mise à jour sans erreur.
    expect(await act("mettreEnPause", ids.live)).toEqual({ status: "ok", message: PAUSED });
    expect(await act("reprendre", ids.live)).toEqual({ status: "ok", message: RESUMED });
    expect((await row(ids.live))!.status).toBe("active");
    expect(lines(await listPage()).get("Promo permanente")).toContain("Mise à jour des écrans en cours…");
  });

  it("Dupliquer : copie en pause, mêmes designs dans le même ordre", async () => {
    await as("a");
    const result = await act("dupliquer", ids.live);
    expect(result).toMatchObject({ status: "ok" });
    expect((result as CampaignActionState).message).toContain("« Copie de Promo permanente »");
    const [copy] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Copie de Promo permanente"));
    expect(copy).toMatchObject({ status: "paused", clientId: f.ids.A });
    expect(await mediaOf(copy!.id)).toEqual([ids.menu, ids.happy]);
  });

  it("Supprimer : campagne marquée en cours de suppression, affichée comme telle", async () => {
    await as("a");
    expect(await act("supprimer", ids.next)).toEqual({ status: "ok", message: DELETION_REQUESTED });
    expect((await row(ids.next))!.deletingAt).not.toBeNull();
    const line = lines(await listPage()).get("Soirée de Noël 2037")!;
    expect(line).toContain("En cours de suppression");
    expect(line).toContain("Retrait de vos écrans en cours…");
    // Une campagne en cours de suppression refuse les autres actions, avec un message clair.
    expect(await act("mettreEnPause", ids.next)).toEqual({ status: "error", message: "Cette campagne est en cours de suppression." });
  });

  it("isolation : la campagne de B est « introuvable » pour A (pause, reprise, copie, suppression), rien ne change", async () => {
    await as("a");
    for (const name of ["mettreEnPause", "reprendre", "dupliquer", "supprimer"] as const) {
      expect(await act(name, ids.campB)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    }
    expect(await act("mettreEnPause", "pas-un-identifiant")).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    const b = (await row(ids.campB))!;
    expect(b).toMatchObject({ status: "active", deletingAt: null });
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A))).toHaveLength(5);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("mauvais espace (autre onglet) refusé ; non connecté → /connexion ; admin hors espace → /admin", async () => {
    await as("a");
    expect(await act("mettreEnPause", ids.live, f.ids.B)).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect(await act("supprimer", ids.live, "")).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect((await row(ids.live))!).toMatchObject({ status: "active", deletingAt: null });
    await as("anonyme");
    expect(await act("mettreEnPause", ids.live)).toBe("→ /connexion");
    await as("admin");
    expect(await act("mettreEnPause", ids.live)).toBe("→ /admin");
  });

  it("admin dans l'espace de B : agit sur la campagne de B, pas sur celle de A", async () => {
    await asAdminIn(f.ids.B);
    expect(await act("mettreEnPause", ids.campB, f.ids.B)).toEqual({ status: "ok", message: PAUSED });
    expect((await row(ids.campB))!.status).toBe("paused");
    expect(await act("mettreEnPause", ids.live, f.ids.B)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    expect(await act("mettreEnPause", ids.live, f.ids.A)).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect((await row(ids.live))!.status).toBe("active");
  });
});

describe("formulaire « Nouvelle campagne / modifier »", () => {
  it("page Nouvelle campagne : 5 étapes dans l'ordre, médias et écrans du client seulement", async () => {
    await as("a");
    const html = await newPage();
    expect(html).toContain("Nouvelle campagne</h1>");
    const order = ["1. Nom", "2. Quels designs\u00a0?", "3. Sur quels écrans\u00a0?", "4. Quand\u00a0?", "5. Comment\u00a0?"].map((t) => html.indexOf(t));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("En clair");
    expect(html).toContain('aria-label="Ajouter « Menu du midi » à la campagne"');
    expect(html).toContain('aria-label="Ajouter « Happy hour » à la campagne"');
    // Pas encore prêt : visible mais sans bouton.
    expect(html).toContain("Brouillon");
    expect(html).not.toContain('aria-label="Ajouter « Brouillon » à la campagne"');
    // T15b1 : case d'écran du composant partagé (nom dans un `<span>` imbriqué).
    expect(html).toMatch(/<label[^>]*><input type="checkbox"[^>]*name="screenIds" value="[^"]+"\/><span[^>]*><span[^>]*>Vitrine<\/span><\/span><\/label>/);
    expect(html).toMatch(/<input type="radio"[^>]*name="frequency" value="weekdays"/);
    expect(html).toMatch(/<input type="radio"[^>]*name="mode" value="rotation"/);
    expect(html).not.toContain("Croissants secrets");
    expect(html).not.toContain("Four à pain");
    expect(html).not.toMatch(JARGON);
  });

  it("création valide : retour à la liste, campagne de A avec ses designs dans l'ordre, mise à jour en cours", async () => {
    await as("a");
    expect(await save(validForm())).toBe("→ /campagnes?enregistree=creee");
    const [created] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Happy hour du vendredi"));
    expect(created).toMatchObject({
      clientId: f.ids.A,
      frequency: "weekdays",
      weekdays: [5],
      startTime: "18:00",
      endTime: "20:00",
      startDate: "2037-01-02",
      endDate: "2037-03-27",
      mode: "rotation",
      status: "active",
    });
    expect(await mediaOf(created!.id)).toEqual([ids.happy, ids.menu]);
    expect((await syncJobs()).map((j) => j.payload.campaignId)).toEqual([created!.id]);
    const line = lines(await listPage({ enregistree: "creee" })).get("Happy hour du vendredi")!;
    expect(line).toContain("Mise à jour des écrans en cours…");
    expect(line).toContain("Le vendredi de 18:00 à 20:00, du vendredi 2 janvier 2037 au vendredi 27 mars 2037");
  });

  it("toute la journée, sans date de fin : heures ignorées", async () => {
    await as("a");
    const result = await save({ ...validForm(), frequency: "daily", allDay: "1", endDate: "", startTime: "99:99" });
    expect(result).toBe("→ /campagnes?enregistree=creee");
    const [created] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Happy hour du vendredi"));
    expect(created).toMatchObject({ allDay: true, startTime: null, endTime: null, endDate: null, weekdays: [] });
  });

  it("refus : un message par champ, rien n'est créé", async () => {
    await as("a");
    const result = (await save({
      ...validForm(),
      name: "  ",
      mediaIds: [],
      screenIds: [],
      weekdays: [],
      startTime: "20:00",
      endTime: "18:00",
    })) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toBe(FORM_INVALID);
    expect(result.errors).toMatchObject({
      name: MESSAGES.nameMissing,
      mediaIds: MESSAGES.mediaMissing,
      screenIds: MESSAGES.screensMissing,
      weekdays: MESSAGES.weekdaysMissing,
    });
    expect(result.errors.endTime).toBeDefined();
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A))).toHaveLength(5);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("design pas encore prêt : refus lisible", async () => {
    await as("a");
    const result = (await save({ ...validForm(), mediaIds: [ids.brouillon] })) as CampaignFormState;
    expect(result).toMatchObject({ status: "error" });
    expect(result.message).toContain("« Brouillon » n'est pas encore prêt");
  });

  it("isolation : design ou écran de B → « introuvable », rien n'est créé ni modifié", async () => {
    await as("a");
    expect(await save({ ...validForm(), mediaIds: [ids.croissants] })).toEqual({ status: "error", message: CHOICE_NOT_FOUND, errors: {} });
    expect(await save({ ...validForm(), screenIds: [ids.ecranB] })).toEqual({ status: "error", message: CHOICE_NOT_FOUND, errors: {} });
    expect(await save({ ...validForm(), campaignId: ids.live, screenIds: [ids.vitrine, ids.ecranB] })).toEqual({
      status: "error",
      message: CHOICE_NOT_FOUND,
      errors: {},
    });
    expect(await f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A))).toHaveLength(5);
    expect((await row(ids.live))!.name).toBe("Promo permanente");
    expect(await syncJobs()).toHaveLength(0);
  });

  it("modification : valeurs préremplies, enregistrement, retour à la liste", async () => {
    await as("a");
    const html = await editPage(ids.next);
    expect(html).toContain("Modifier la campagne « Soirée de Noël 2037 »</h1>");
    expect(html).toMatch(/name="name" value="Soirée de Noël 2037"/);
    expect(html).toMatch(/<input type="radio"[^>]*name="frequency" checked="" value="once"/);
    expect(html).toMatch(/name="startDate" value="2037-12-24"/);
    expect(html).toMatch(/name="startTime" value="18:00"/);
    expect(html).toContain(`name="campaignId" value="${ids.next}"`);
    expect(html).toContain("En clair");
    expect(html).toContain("Une seule fois, le jeudi 24 décembre 2037 de 18:00 à 22:00");

    const result = await save({
      ...validForm(),
      campaignId: ids.next,
      name: "Réveillon",
      frequency: "once",
      weekdays: [],
      startDate: "2037-12-31",
      endDate: "2037-12-31",
      startTime: "20:00",
      endTime: "23:30",
      mediaIds: [ids.menu],
      screenIds: [ids.vitrine, ids.terrasse],
      mode: "replace",
    });
    expect(result).toBe("→ /campagnes?enregistree=modifiee");
    expect((await row(ids.next))!).toMatchObject({ name: "Réveillon", frequency: "once", startDate: "2037-12-31", startTime: "20:00", mode: "replace" });
    expect(await mediaOf(ids.next)).toEqual([ids.menu]);
  });

  it("isolation : modifier la campagne de B → 404 (page) et « introuvable » (action), rien ne change", async () => {
    await as("a");
    expect(await editPage(ids.campB)).toBe("404");
    expect(await editPage("pas-un-identifiant")).toBe("404");
    expect(await save({ ...validForm(), campaignId: ids.campB, mediaIds: [ids.croissants], screenIds: [ids.ecranB] })).toEqual({
      status: "error",
      message: CAMPAIGN_NOT_FOUND,
      errors: {},
    });
    expect(await save({ ...validForm(), campaignId: ids.campB })).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    expect((await row(ids.campB))!.name).toBe("Galette secrète");
    expect(await syncJobs()).toHaveLength(0);
  });

  it("campagne en cours de suppression : page sans formulaire", async () => {
    await as("a");
    const html = await editPage(ids.deleting);
    expect(html).toContain("en cours de suppression");
    expect(html).not.toContain('name="name"');
  });

  it("mauvais espace refusé ; admin dans l'espace de B crée pour B avec les médias de B", async () => {
    await as("a");
    expect(await save({ ...validForm(), espaceClientId: f.ids.B })).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    await asAdminIn(f.ids.B);
    const html = await newPage();
    expect(html).toContain("Croissants secrets");
    expect(html).not.toContain("Menu du midi");
    expect(await save({ ...validForm(), espaceClientId: f.ids.B })).toEqual({ status: "error", message: CHOICE_NOT_FOUND, errors: {} });
    expect(
      await save({ ...validForm(), espaceClientId: f.ids.B, name: "Galette 2", mediaIds: [ids.croissants], screenIds: [ids.ecranB] }),
    ).toBe("→ /campagnes?enregistree=creee");
    const [created] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Galette 2"));
    expect(created!.clientId).toBe(f.ids.B);
  });

  it("liste de choix trop longue : refusée sans lecture", async () => {
    await as("a");
    const result = (await save({ ...validForm(), mediaIds: Array.from({ length: 201 }, () => ids.menu) })) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toContain("rechargez la page");
  });
});
