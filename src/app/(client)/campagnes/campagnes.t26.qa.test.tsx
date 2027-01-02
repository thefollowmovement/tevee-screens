// T26 QA — cas limites de « campagne en pause plus claire » (page → action →
// service → garde → base PGlite). Seuls `next/*` sont simulés ; le service des
// campagnes est le vrai, avec une panne injectable sur la reprise
// (`state.resumeFailure`) pour vérifier les messages honnêtes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { AccessDeniedError, NotFoundError } from "@/server/auth";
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
import { CAMPAIGN_NOT_FOUND, FORM_IDLE, type CampaignFormState } from "./campaign-state";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, resumeFailure: null as null | (() => Error) }));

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
vi.mock("@/server/campaigns/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/campaigns/service")>();
  return {
    ...real,
    resumeCampaign: (...args: Parameters<typeof real.resumeCampaign>) => {
      const failure = state.resumeFailure;
      if (failure) return Promise.reject(failure());
      return real.resumeCampaign(...args);
    },
  };
});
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
  ended: "",
  deleting: "",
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
  state.resumeFailure = null;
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
  ids.ended = await campaign(f.ids.A, "Promo de 2020", "paused", ids.menu, [ids.vitrine]);
  await db.update(campaigns).set({ startDate: "2020-01-01", endDate: "2020-01-31" }).where(eq(campaigns.id, ids.ended));
  ids.deleting = await campaign(f.ids.A, "Copie qui part", "paused", ids.menu, [ids.vitrine]);
  await db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, ids.deleting));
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
const NEW_KEYS = [
  "campaigns.saved.updatedPaused",
  "campaigns.saved.updatedResumed",
  "campaignForm.saveAndResume",
  "campaignForm.pausedNote",
  "campaignForm.savedButStillPaused",
] as const;

const activeSyncJobs = async (campaignId: string) =>
  (await syncJobs(campaignId)).filter((j) => j.status === "pending" || j.status === "running" || j.status === "waiting");

describe("T26 QA — admin dans l'espace d'un client", () => {
  it("admin dans l'espace de A : bandeau d'espace visible, encadré et bouton présents ; « Enregistrer et diffuser » enregistre et reprend", async () => {
    await asAdminIn(f.ids.A);
    const html = await editPage(ids.paused);
    expect(html).toContain('data-testid="bandeau-espace"');
    expect(html).toContain(PAUSED_NOTE);
    expect(html).toContain(`>${SAVE_AND_RESUME}</button>`);
    expect(await save(form(ids.paused, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await row(ids.paused)).toMatchObject({ name: "Promo modifiée", status: "active" });
    expect(await audits("campaign.resume")).toHaveLength(1);
  });

  it("admin dans l'espace de A : création et campagne active sans encadré ni bouton ; « diffuser » forgé à la création ignoré", async () => {
    await asAdminIn(f.ids.A);
    for (const html of [await newPage(), await editPage(ids.active)]) {
      expect(html).toContain('data-testid="bandeau-espace"');
      expect(html).not.toContain(PAUSED_NOTE);
      expect(html).not.toContain('name="diffuser"');
    }
    const fd = form("", { diffuser: "1", name: "Nouvelle promo", startDate: "2037-03-01" });
    expect(await save(fd)).toBe("→ /campagnes?enregistree=creee");
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("admin dans l'espace de B : « Enregistrer et diffuser » sur une campagne de A → refus, rien n'est modifié ni repris", async () => {
    await asAdminIn(f.ids.B);
    expect(await editPage(ids.paused)).toBe("404");
    for (const espace of [f.ids.A, f.ids.B]) {
      const result = (await save(form(ids.paused, { diffuser: "1" }, espace))) as CampaignFormState;
      expect(result.status).toBe("error");
    }
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });
});

describe("T26 QA — gérant hors de ses restaurants", () => {
  it("campagne en pause uniquement à Montmartre : 404 pour le gérant de Bastille, « Enregistrer et diffuser » refusé", async () => {
    const { db } = f.handle;
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Terrasse en pause", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace", status: "paused" })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: c!.id, mediaId: ids.menu, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: c!.id, screenId: ids.terrasse });
    await asGerantBastille();
    expect(await editPage(c!.id)).toBe("404");
    const result = (await save(form(c!.id, { diffuser: "1", screenIds: [ids.vitrine] }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(await row(c!.id)).toMatchObject({ name: "Terrasse en pause", status: "paused" });
    expect(await syncJobs(c!.id)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("campagne en pause de Bastille, formulaire truqué qui ajoute un écran de Montmartre : enregistrement refusé, aucune reprise", async () => {
    await asGerantBastille();
    const result = (await save(form(ids.paused, { diffuser: "1", screenIds: [ids.vitrine, ids.terrasse] }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).not.toContain(STILL_PAUSED);
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });
});

describe("T26 QA — campagne supprimée, en cours de suppression ou terminée", () => {
  it("campagne en pause en cours de suppression : pas de formulaire ni de bouton ; « Enregistrer et diffuser » refusé sans reprise", async () => {
    await as("a");
    const html = await editPage(ids.deleting);
    expect(html).not.toContain(SAVE_AND_RESUME);
    expect(html).not.toContain('name="diffuser"');
    const result = (await save(form(ids.deleting, { diffuser: "1" }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).not.toContain(STILL_PAUSED);
    expect(await row(ids.deleting)).toMatchObject({ name: "Copie qui part", status: "paused" });
    expect(await syncJobs(ids.deleting)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("campagne effacée de la base avant l'envoi : « introuvable », aucune reprise, pas de page d'erreur", async () => {
    await as("a");
    await f.handle.db.delete(campaigns).where(eq(campaigns.id, ids.paused));
    expect(await save(form(ids.paused, { diffuser: "1" }))).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("campagne terminée en pause : encadré affiché ; le résultat est cohérent (diffusée → active, sinon toujours en pause)", async () => {
    await as("a");
    expect(await editPage(ids.ended)).toContain(PAUSED_NOTE);
    const result = await save(form(ids.ended, { diffuser: "1", startDate: "2020-01-01", endDate: "2020-01-31", name: "Promo de 2020" }));
    const status = (await row(ids.ended)).status;
    if (result === "→ /campagnes?enregistree=modifiee-diffusee") {
      expect(status).toBe("active");
      expect(await audits("campaign.resume")).toHaveLength(1);
    } else {
      expect(typeof result).toBe("object");
      expect((result as CampaignFormState).status).toBe("error");
      expect(status).toBe("paused");
      expect(await audits("campaign.resume")).toHaveLength(0);
    }
  });
});

describe("T26 QA — adresse truquée ?enregistree=…", () => {
  it("?enregistree=modifiee-diffusee tapé à la main : seul le texte s'affiche, la campagne reste en pause, aucune tâche", async () => {
    await as("a");
    const html = await listPage({ enregistree: "modifiee-diffusee" });
    expect(html).toContain(fr["campaigns.saved.updatedResumed"]);
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
    expect(await audits("campaign.update")).toHaveLength(0);
  });

  it("valeurs piégées (__proto__, constructor, toString, hasOwnProperty, casse, espaces, tableau) : aucun bandeau, pas de plantage", async () => {
    await as("a");
    for (const value of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "MODIFIEE-EN-PAUSE", " modifiee-en-pause", "modifiee-en-pause ", "modifiee-diffusee\u0000", ""]) {
      const html = await listPage({ enregistree: value });
      expect(html, value).not.toContain('data-testid="campagne-enregistree"');
    }
    const { default: Page } = await import("./page");
    const html = await render(() =>
      Page({ params: Promise.resolve({}), searchParams: Promise.resolve({ enregistree: ["modifiee-en-pause", "modifiee-diffusee"] }) } as never),
    );
    expect(html).not.toContain('data-testid="campagne-enregistree"');
  });
});

describe("T26 QA — double envoi et valeurs de « diffuser »", () => {
  it("double envoi à la suite : la 1re reprend, la 2e voit une campagne active (message habituel), une seule reprise", async () => {
    await as("a");
    expect(await save(form(ids.paused, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await save(form(ids.paused, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee");
    expect((await row(ids.paused)).status).toBe("active");
    expect(await audits("campaign.resume")).toHaveLength(1);
    expect(await activeSyncJobs(ids.paused)).toHaveLength(1);
  });

  it("double envoi simultané : pas de plantage, campagne active, une seule tâche de mise à jour en attente", async () => {
    await as("a");
    const results = await Promise.all([save(form(ids.paused, { diffuser: "1" })), save(form(ids.paused, { diffuser: "1" }))]);
    for (const r of results) expect(String(r)).toMatch(/^→ \/campagnes\?enregistree=modifiee(-diffusee)?$/);
    expect(results).toContain("→ /campagnes?enregistree=modifiee-diffusee");
    expect((await row(ids.paused)).status).toBe("active");
    expect(await activeSyncJobs(ids.paused)).toHaveLength(1);
  });

  it("« diffuser » autre que « 1 » (0, true, vide, « 1 » avec espace) : enregistrement seul, toujours en pause", async () => {
    await as("a");
    for (const value of ["0", "true", "", " 1", "1 ", "on"]) {
      expect(await save(form(ids.paused, { diffuser: value })), value).toBe("→ /campagnes?enregistree=modifiee-en-pause");
    }
    expect((await row(ids.paused)).status).toBe("paused");
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("« diffuser » répété (1 puis 0) : la première valeur décide, une seule reprise", async () => {
    await as("a");
    const fd = form(ids.paused);
    fd.append("diffuser", "1");
    fd.append("diffuser", "0");
    expect(await save(fd)).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await audits("campaign.resume")).toHaveLength(1);
  });
});

describe("T26 QA — enregistrement refusé : aucune reprise", () => {
  it("fin avant le début, design d'un autre client, écran d'un autre client, formulaire cassé : erreur habituelle, rien n'est repris", async () => {
    await as("a");
    const broken: Record<string, string | string[]>[] = [
      { endDate: "2037-01-15", startDate: "2037-02-01" },
      { mediaIds: [ids.croissants] },
      { screenIds: [ids.ecranB] },
      { mediaIds: [] },
      { screenIds: [] },
      { frequency: "n'importe quoi" },
    ];
    for (const extra of broken) {
      const result = (await save(form(ids.paused, { diffuser: "1", ...extra }))) as CampaignFormState;
      expect(result.status, JSON.stringify(extra)).toBe("error");
      expect(result.message ?? "", JSON.stringify(extra)).not.toContain(STILL_PAUSED);
    }
    expect(await row(ids.paused)).toMatchObject({ name: "Copie de Promo", status: "paused" });
    expect(await syncJobs(ids.paused)).toHaveLength(0);
    expect(await audits("campaign.resume")).toHaveLength(0);
    expect(await audits("campaign.update")).toHaveLength(0);
  });
});

describe("T26 QA — reprise refusée après l'enregistrement (panne injectée)", () => {
  it("panne imprévue du service (ex. serveur des écrans en erreur 500) : message honnête exact, sans détail technique ; modifications gardées", async () => {
    await as("a");
    state.resumeFailure = () => new Error("Xibo 500 Internal Server Error at http://xibo.example.com/api/schedule token=abc");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    spy.mockRestore();
    expect(result).toEqual({ status: "error", message: STILL_PAUSED, errors: {} });
    expect(result.message).not.toMatch(/xibo|500|http|token|remise en diffusion\.|Suivez ci-dessous/i);
    expect(await row(ids.paused)).toMatchObject({ name: "Promo modifiée", status: "paused" });
    expect(await audits("campaign.update")).toHaveLength(1);
    expect(await audits("campaign.resume")).toHaveLength(0);
  });

  it("panne imprévue en anglais : message anglais, pas de français", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    state.resumeFailure = () => new Error("ETIMEDOUT");
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    spy.mockRestore();
    expect(result).toEqual({ status: "error", message: en["campaignForm.savedButStillPaused"], errors: {} });
    expect((await row(ids.paused)).status).toBe("paused");
  });

  it("campagne supprimée entre l'enregistrement et la reprise : « toujours en pause » + « introuvable », FR et EN", async () => {
    await as("a");
    state.resumeFailure = () => new NotFoundError("campagne");
    let result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message).toBe(`${STILL_PAUSED} ${fr["campaignActions.notFound"]}`);
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    expect(result.message).toBe(`${en["campaignForm.savedButStillPaused"]} ${en["campaignActions.notFound"]}`);
  });

  it("reprise refusée par la garde (accès refusé) : message honnête, jamais le bandeau « remise en diffusion »", async () => {
    await as("a");
    state.resumeFailure = () => new AccessDeniedError();
    const result = (await save(form(ids.paused, { diffuser: "1" }))) as CampaignFormState;
    expect(result.status).toBe("error");
    expect(result.message?.startsWith(STILL_PAUSED)).toBe(true);
    expect(result.message).not.toContain("remise en diffusion.");
    expect((await row(ids.paused)).status).toBe("paused");
  });

  it("« Enregistrer » simple (sans diffuser) ne tente jamais la reprise, même si elle tomberait en panne", async () => {
    await as("a");
    state.resumeFailure = () => new Error("ne doit pas être appelée");
    expect(await save(form(ids.paused))).toBe("→ /campagnes?enregistree=modifiee-en-pause");
    expect(await save(form(ids.active, { diffuser: "1" }))).toBe("→ /campagnes?enregistree=modifiee");
  });
});

describe("T26 QA — textes", () => {
  it("les messages renvoient au vrai libellé du bouton de reprise de la liste (FR « Reprendre », EN « Resume campaign »)", () => {
    for (const key of ["campaignForm.pausedNote", "campaigns.saved.updatedPaused"] as const) {
      expect(fr[key]).toContain(`« ${fr["campaignActions.resume"]} »`);
      expect(en[key]).toContain(`“${en["campaignActions.resume"]}”`);
    }
    expect(fr["campaigns.saved.updatedPaused"]).toBe(
      "Campagne enregistrée. Elle est toujours en pause\u00a0: cliquez sur « Reprendre » pour la diffuser.",
    );
    expect(fr["campaignForm.pausedNote"]).toBe(
      "Cette campagne est en pause\u00a0: elle ne passera pas sur vos écrans tant que vous n'aurez pas cliqué sur « Reprendre ».",
    );
  });

  it("nouveaux textes FR et EN : non vides, différents, sans jargon technique ni emoji", () => {
    for (const key of NEW_KEYS) {
      for (const text of [fr[key], en[key]]) {
        expect(text.trim().length, key).toBeGreaterThan(10);
        expect(text, key).not.toMatch(/xibo|playlist|layout|display|job|tâche|sync|api|\{|\}/i);
        expect(text, key).not.toMatch(/\p{Extended_Pictographic}/u);
      }
      expect(fr[key], key).not.toBe(en[key]);
    }
  });

  it("le bandeau « toujours en pause » n'annonce pas de mise à jour des écrans ; le bandeau « diffusée » si", () => {
    expect(fr["campaigns.saved.updatedPaused"]).not.toContain("Suivez ci-dessous");
    expect(en["campaigns.saved.updatedPaused"]).not.toMatch(/follow the update/i);
    expect(fr["campaigns.saved.updatedResumed"]).toContain("Suivez ci-dessous");
  });
});
