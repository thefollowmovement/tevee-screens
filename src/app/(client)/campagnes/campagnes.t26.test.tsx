// T26 : campagne en pause plus claire, de bout en bout (page → action →
// service des campagnes → garde → session better-auth → base PGlite). Seuls
// `next/*` sont simulés ; aucun appel au serveur des écrans.
// - Encadré « en pause » et bouton « Enregistrer et diffuser » seulement pour
//   une campagne en pause.
// - Bandeau après enregistrement selon l'état lu en base (pas le formulaire).
// - « Enregistrer et diffuser » : enregistre puis reprend (service existant) ;
//   enregistrement refusé → rien n'est repris ; reprise refusée → message honnête.
// - Isolation : autre client, gérant (campagne qui passe hors de ses restaurants).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { CAMPAIGN_SHARED_DENIED } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { CAMPAIGN_NOT_FOUND, FORM_IDLE, FORM_INVALID, type CampaignFormState } from "./campaign-state";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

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
  bastille: "",
  montmartre: "",
  vitrine: "",
  terrasse: "",
  ecranB: "",
  menu: "",
  brouillon: "",
  croissants: "",
  active: "",
  paused: "",
  pausedMixte: "",
  pausedB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t26-"));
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
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(campaigns);
  await db.delete(screens);
  await db.delete(media);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  const resto = async (clientId: string, name: string) => (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille");
  ids.montmartre = await resto(f.ids.A, "Montmartre");
  const martin = await resto(f.ids.B, "Boulangerie Martin");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId, name, xiboDisplayId: n, xiboPlaylistId: 300 + n, xiboDisplayGroupId: 200 + n })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2);
  ids.ecranB = await screen(f.ids.B, martin, "Four à pain", 3);
  for (const [screenId, clientId] of [
    [ids.vitrine, f.ids.A],
    [ids.terrasse, f.ids.A],
    [ids.ecranB, f.ids.B],
  ] as const) {
    await db.insert(jobs).values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }
  const mk = async (clientId: string, name: string, xiboMediaId: number | null) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId })
        .returning()
    )[0]!.id;
  ids.menu = await mk(f.ids.A, "Menu du midi", 11);
  ids.brouillon = await mk(f.ids.A, "Brouillon", null);
  ids.croissants = await mk(f.ids.B, "Croissants", 15);
  const campaign = async (clientId: string, name: string, status: "active" | "paused", mediaId: string, screenIds: string[]) => {
    const [row] = await db
      .insert(campaigns)
      .values({ clientId, name, frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace", status })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
    for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    return row!.id;
  };
  ids.active = await campaign(f.ids.A, "Promo active", "active", ids.menu, [ids.vitrine]);
  ids.paused = await campaign(f.ids.A, "Copie de Promo", "paused", ids.menu, [ids.vitrine]);
  ids.pausedMixte = await campaign(f.ids.A, "Copie mixte", "paused", ids.menu, [ids.vitrine, ids.terrasse]);
  ids.pausedB = await campaign(f.ids.B, "Galette en pause", "paused", ids.croissants, [ids.ecranB]);
});

async function as(who: "a" | "b") {
  state.headers = await f.login(who);
}
async function asGerantBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
  await as("a");
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
async function editPage(id: string): Promise<string> {
  const { default: Page } = await import("./[id]/modifier/page");
  return render(() => Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never));
}
async function newPage(): Promise<string> {
  const { default: Page } = await import("./nouvelle/page");
  return render(() => Page());
}
async function listPage(searchParams: Record<string, string>): Promise<string> {
  const { default: Page } = await import("./page");
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
}

/** Formulaire de modification complet (espace de `espace`, A par défaut). */
function form(campaignId: string, extra: Record<string, string | string[]> = {}, espace = f.ids.A): FormData {
  const values: Record<string, string | string[]> = {
    espaceClientId: espace,
    campaignId,
    name: "Promo modifiée",
    mediaIds: [ids.menu],
    screenIds: [ids.vitrine],
    frequency: "daily",
    allDay: "1",
    startDate: "2037-02-01",
    endDate: "",
    mode: "rotation",
    ...extra,
  };
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function save(fd: FormData): Promise<CampaignFormState | string> {
  const actions = await import("./actions");
  try {
    return await actions.enregistrerCampagne(FORM_IDLE, fd);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const row = async (id: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const syncJobs = async (campaignId: string) =>
  (await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).filter((j) => j.payload.campaignId === campaignId);
const audits = async (action: string) => (await f.handle.db.select().from(auditLog)).filter((a) => a.action === action);

const PAUSED_NOTE = fr["campaignForm.pausedNote"];
const SAVE_AND_RESUME = fr["campaignForm.saveAndResume"];
const STILL_PAUSED = fr["campaignForm.savedButStillPaused"];

describe("T26 — formulaire de modification d'une campagne en pause", () => {
  it("campagne en pause : encadré lisible (role=status) et bouton « Enregistrer et diffuser » à côté de « Enregistrer »", async () => {
    await as("a");
    const html = await editPage(ids.paused);
    expect(PAUSED_NOTE).toBe(
      "Cette campagne est en pause\u00a0: elle ne passera pas sur vos écrans tant que vous n'aurez pas cliqué sur « Reprendre ».",
    );
    expect(html).toMatch(new RegExp(`<p role="status" data-testid="campagne-en-pause"[^>]*>${PAUSED_NOTE}</p>`));
    expect(html).toMatch(/<button type="submit"[^>]*>Enregistrer la campagne<\/button>/);
    const resumeButton = /<button ([^>]*)>Enregistrer et diffuser<\/button>/.exec(html)?.[1] ?? "";
    expect(resumeButton).toContain('type="submit"');
    expect(resumeButton).toContain('name="diffuser"');
    expect(resumeButton).toMatch(/class="[^"]*min-h-11/);
  });

  it("campagne active ou nouvelle campagne : ni encadré ni bouton « Enregistrer et diffuser »", async () => {
    await as("a");
    for (const html of [await editPage(ids.active), await newPage()]) {
      expect(html).toContain('name="name"');
      expect(html).not.toContain("campagne-en-pause");
      expect(html).not.toContain(PAUSED_NOTE);
      expect(html).not.toContain(SAVE_AND_RESUME);
      expect(html).not.toContain('name="diffuser"');
    }
  });

  it("en anglais : encadré et bouton traduits", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    const html = await editPage(ids.paused);
    expect(html).toContain(en["campaignForm.pausedNote"]);
    expect(html).toContain(`>${en["campaignForm.saveAndResume"]}</button>`);
    expect(html).not.toContain(PAUSED_NOTE);
  });
});

describe("T26 — message après l'enregistrement (état lu en base)", () => {
  it("campagne en pause enregistrée : bandeau « toujours en pause », elle reste en pause", async () => {
    await as("a");
    expect(await save(form(ids.paused))).toBe("→ /campagnes?enregistree=modifiee-en-pause");
    expect(await row(ids.paused)).toMatchObject({ name: "Promo modifiée", status: "paused" });
    expect(await audits("campaign.resume")).toHaveLength(0);
    const html = await listPage({ enregistree: "modifiee-en-pause" });
    expect(html).toMatch(
      /<p role="status" data-testid="campagne-enregistree"[^>]*>Campagne enregistrée\. Elle est toujours en pause\u00a0: cliquez sur « Reprendre » pour la diffuser\.<\/p>/,
    );
    expect(html).not.toContain("Suivez ci-dessous la mise à jour de vos écrans");
  });

  it("campagne active : message habituel inchangé ; « diffuser » envoyé à la main est sans effet", async () => {
    await as("a");
    expect(await save(form(ids.active))).toBe("→ /campagnes?enregistree=modifiee");
    expect(await save(form(ids.active, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee");
    expect((await row(ids.active)).status).toBe("active");
    expect(await audits("campaign.resume")).toHaveLength(0);
    expect(await listPage({ enregistree: "modifiee" })).toContain(
      "Campagne enregistrée. Suivez ci-dessous la mise à jour de vos écrans.",
    );
  });

  it("l'état vient de la base, pas du formulaire : un champ « paused » forgé ne change rien", async () => {
    await as("a");
    expect(await save(form(ids.active, { paused: "1", status: "paused" }))).toBe("→ /campagnes?enregistree=modifiee");
    expect(await save(form(ids.paused, { paused: "0", status: "active" }))).toBe("→ /campagnes?enregistree=modifiee-en-pause");
    expect((await row(ids.paused)).status).toBe("paused");
  });

  it("bandeaux en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    expect(await listPage({ enregistree: "modifiee-en-pause" })).toContain(en["campaigns.saved.updatedPaused"]);
    expect(await listPage({ enregistree: "modifiee-diffusee" })).toContain(en["campaigns.saved.updatedResumed"]);
  });
});

describe("T26 — « Enregistrer et diffuser »", () => {
  it("enregistre puis reprend par le service existant (journal « reprise », tâche de mise à jour) ; bandeau clair", async () => {
    await as("a");
    expect(await save(form(ids.paused, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await row(ids.paused)).toMatchObject({ name: "Promo modifiée", mode: "rotation", startDate: "2037-02-01", status: "active" });
    expect(await audits("campaign.update")).toHaveLength(1);
    expect(await audits("campaign.resume")).toHaveLength(1);
    const pending = (await syncJobs(ids.paused)).filter((j) => j.status === "pending");
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(await listPage({ enregistree: "modifiee-diffusee" })).toContain(
      "Campagne enregistrée et remise en diffusion. Suivez ci-dessous la mise à jour de vos écrans.",
    );
  });

  it("enregistrement refusé : rien n'est repris, l'erreur habituelle s'affiche", async () => {
    await as("a");
    const result = (await save(form(ids.paused, { diffuser: "1", name: "  " }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toBe(FORM_INVALID);
    expect(result.errors.name).toBeDefined();
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("enregistrement réussi mais reprise refusée (design pas prêt) : modifications gardées, « toujours en pause » dit clairement", async () => {
    await as("a");
    const result = (await save(form(ids.paused, { diffuser: "1", mediaIds: [ids.brouillon] }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toContain(STILL_PAUSED);
    expect(result.message).toContain("« Brouillon »");
    expect(result.message).not.toMatch(/remise en diffusion\.|Suivez ci-dessous/);
    expect(result.message).not.toMatch(/xibo|playlist|layout|\b[45]\d\d\b/i);
    expect(await row(ids.paused)).toMatchObject({ name: "Promo modifiée", status: "paused" });
    expect(await audits("campaign.update")).toHaveLength(1);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("reprise refusée en anglais : message honnête en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    const result = (await save(form(ids.paused, { diffuser: "1", mediaIds: [ids.brouillon] }))) as CampaignFormState;
    expect(result.message).toContain(en["campaignForm.savedButStillPaused"]);
    expect(result.message).not.toContain(STILL_PAUSED);
    expect((await row(ids.paused)).status).toBe("paused");
  });
});

describe("T26 — isolation", () => {
  it("autre client : « Enregistrer et diffuser » sur la campagne de B → « introuvable », rien n'est modifié ni repris", async () => {
    await as("a");
    expect(await editPage(ids.pausedB)).toBe("404");
    expect(await save(form(ids.pausedB, { diffuser: "1" }))).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    expect(
      await save(form(ids.pausedB, { diffuser: "1", mediaIds: [ids.croissants], screenIds: [ids.ecranB] })),
    ).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    expect(await row(ids.pausedB)).toMatchObject({ name: "Galette en pause", status: "paused" });
    expect(await syncJobs(ids.pausedB)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("B dans son espace ne peut pas viser l'espace de A (autre onglet) : refus, campagne de A intacte", async () => {
    await as("b");
    const result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
  });

  it("gérant : campagne en pause qui passe aussi hors de ses restaurants → pas de formulaire ni de bouton ; l'action est refusée et rien n'est repris", async () => {
    await asGerantBastille();
    const html = await editPage(ids.pausedMixte);
    expect(html).toContain("campagne-partagee");
    expect(html).not.toContain(SAVE_AND_RESUME);
    const result = (await save(form(ids.pausedMixte, { diffuser: "1" }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toBe(CAMPAIGN_SHARED_DENIED);
    expect(await row(ids.pausedMixte)).toMatchObject({ name: "Copie mixte", status: "paused" });
    expect(await syncJobs(ids.pausedMixte)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("gérant : campagne en pause de ses restaurants → « Enregistrer et diffuser » enregistre et reprend", async () => {
    await asGerantBastille();
    expect(await editPage(ids.paused)).toContain(SAVE_AND_RESUME);
    expect(await save(form(ids.paused, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect((await row(ids.paused)).status).toBe("active");
  });
});
