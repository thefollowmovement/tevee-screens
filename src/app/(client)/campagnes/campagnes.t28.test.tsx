// T28 : « Reprendre » (liste) et « Enregistrer et diffuser » (T26) refusent de
// remettre en diffusion une campagne en pause déjà terminée, de bout en bout
// (action → service des campagnes → garde → session better-auth → base
// PGlite). Seuls `next/*` sont simulés ; aucun appel au serveur des écrans.
// Dates fixes très passées (2025) ou très lointaines (2037) : indépendantes de
// l'heure réelle de la machine (les bornes exactes sont testées dans
// src/server/campaigns/service.t28.test.ts, horloge figée).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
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
  users,
} from "@/server/db/schema";
import {
  ACTION_IDLE,
  CAMPAIGN_NOT_FOUND,
  FORM_IDLE,
  RESUMED,
  type CampaignActionState,
  type CampaignFormState,
} from "./campaign-state";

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
  usePathname: () => "/campagnes",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const ENDED_FR = "Cette campagne est terminée\u00a0: changez ses dates pour la diffuser à nouveau.";
const ENDED_EN = en["campaignError.endedResume"];
const STILL_PAUSED = fr["campaignForm.savedButStillPaused"];

let f: AuthFixture;
let storageDir: string;
const ids = { vitrine: "", ecranB: "", menu: "", croissants: "", ended: "", future: "", endedB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t28-"));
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
  await db.delete(restaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  const resto = async (clientId: string, name: string) => (await db.insert(restaurants).values({ clientId, name }).returning())[0]!.id;
  const screen = async (clientId: string, restaurantId: string, name: string, n: number) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId, name, xiboDisplayId: n, xiboPlaylistId: 300 + n, xiboDisplayGroupId: 200 + n })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, await resto(f.ids.A, "Bastille"), "Vitrine", 1);
  ids.ecranB = await screen(f.ids.B, await resto(f.ids.B, "Boulangerie Martin"), "Four à pain", 3);
  for (const [screenId, clientId] of [
    [ids.vitrine, f.ids.A],
    [ids.ecranB, f.ids.B],
  ] as const) {
    await db.insert(jobs).values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  }
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId })
        .returning()
    )[0]!.id;
  ids.menu = await mk(f.ids.A, "Menu du midi", 11);
  ids.croissants = await mk(f.ids.B, "Croissants", 15);
  const campaign = async (clientId: string, name: string, endDate: string | null, mediaId: string, screenId: string) => {
    const startDate = endDate === null ? "2037-01-01" : "2025-01-01";
    const [row] = await db
      .insert(campaigns)
      .values({ clientId, name, frequency: "daily", allDay: true, startDate, endDate, mode: "replace", status: "paused" })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    return row!.id;
  };
  ids.ended = await campaign(f.ids.A, "Soldes de janvier", "2025-01-31", ids.menu, ids.vitrine);
  ids.future = await campaign(f.ids.A, "Promo de printemps", null, ids.menu, ids.vitrine);
  ids.endedB = await campaign(f.ids.B, "Galette des rois", "2025-01-31", ids.croissants, ids.ecranB);
});

async function as(who: "a" | "b") {
  state.headers = await f.login(who);
}
async function asAdminIn(clientId: string) {
  state.headers = await f.login("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function reprendre(campaignId: string, espaceClientId = f.ids.A): Promise<CampaignActionState> {
  const actions = await import("./actions");
  return actions.reprendre(ACTION_IDLE, formData({ campaignId, espaceClientId }));
}

/** « Enregistrer et diffuser » sur la campagne terminée de A, avec les dates données. */
async function saveAndResume(dates: { startDate: string; endDate: string }, extra: Record<string, string> = {}) {
  const actions = await import("./actions");
  const fd = formData({
    espaceClientId: f.ids.A,
    campaignId: ids.ended,
    name: "Soldes d'hiver",
    mediaIds: [ids.menu],
    screenIds: [ids.vitrine],
    frequency: "daily",
    allDay: "1",
    mode: "replace",
    diffuser: "1",
    ...dates,
    ...extra,
  });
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
const resumeAudits = async () => (await f.handle.db.select().from(auditLog)).filter((a) => a.action === "campaign.resume");

describe("T28 — « Reprendre » (liste)", () => {
  it("campagne en pause terminée : refus clair, toujours en pause, aucune tâche, jamais « Suivez ci-dessous »", async () => {
    await as("a");
    const result = await reprendre(ids.ended);
    expect(result).toEqual({ status: "error", message: ENDED_FR });
    expect(result.message).not.toMatch(/Suivez ci-dessous|remise sur vos écrans|xibo/i);
    expect((await row(ids.ended)).status).toBe("paused");
    expect(await syncJobs(ids.ended)).toHaveLength(0);
    expect(await resumeAudits()).toHaveLength(0);
  });

  it("en anglais : message traduit", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    expect(ENDED_EN).toBe("This campaign is finished: change its dates to show it again.");
    expect(await reprendre(ids.ended)).toEqual({ status: "error", message: ENDED_EN });
    expect((await row(ids.ended)).status).toBe("paused");
  });

  it("campagne sans date de fin : reprise comme avant", async () => {
    await as("a");
    expect(await reprendre(ids.future)).toEqual({ status: "ok", message: RESUMED });
    expect((await row(ids.future)).status).toBe("active");
    expect(await syncJobs(ids.future)).toHaveLength(1);
  });

  it("isolation : la campagne terminée de B est « introuvable » pour A (jamais « terminée »), rien ne bouge", async () => {
    await as("a");
    expect(await reprendre(ids.endedB)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    expect((await row(ids.endedB)).status).toBe("paused");
    expect(await syncJobs(ids.endedB)).toHaveLength(0);
  });

  it("admin dans l'espace de A : même règle ; la campagne de B reste introuvable", async () => {
    await asAdminIn(f.ids.A);
    expect(await reprendre(ids.ended)).toEqual({ status: "error", message: ENDED_FR });
    expect(await reprendre(ids.endedB)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    expect(await reprendre(ids.future)).toEqual({ status: "ok", message: RESUMED });
    expect((await row(ids.ended)).status).toBe("paused");
    expect(await syncJobs(ids.ended)).toHaveLength(0);
  });
});

describe("T28 — « Enregistrer et diffuser »", () => {
  it("fin enregistrée toujours passée : modifications gardées, toujours en pause, message honnête ; puis dates corrigées → diffusée", async () => {
    await as("a");
    const refused = (await saveAndResume({ startDate: "2025-01-01", endDate: "2025-02-28" })) as CampaignFormState;
    expect(refused.status).toBe("error");
    expect(refused.message).toBe(`${STILL_PAUSED} ${ENDED_FR}`);
    expect(refused.message).not.toMatch(/Suivez ci-dessous|xibo|playlist|layout/i);
    expect(await row(ids.ended)).toMatchObject({ name: "Soldes d'hiver", endDate: "2025-02-28", status: "paused" });
    expect(await resumeAudits()).toHaveLength(0);
    // Seule la tâche de l'enregistrement existe : la reprise refusée n'a rien demandé de plus.
    const [job] = await syncJobs(ids.ended);
    expect(job?.payload.syncRequests).toBe(0);
    expect(await syncJobs(ids.ended)).toHaveLength(1);

    expect(await saveAndResume({ startDate: "2037-02-01", endDate: "2037-02-28" })).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await row(ids.ended)).toMatchObject({ startDate: "2037-02-01", endDate: "2037-02-28", status: "active" });
    expect(await resumeAudits()).toHaveLength(1);
  });

  it("en anglais : message honnête en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    const refused = (await saveAndResume({ startDate: "2025-01-01", endDate: "2025-01-31" })) as CampaignFormState;
    expect(refused.message).toBe(`${en["campaignForm.savedButStillPaused"]} ${ENDED_EN}`);
    expect((await row(ids.ended)).status).toBe("paused");
  });

  it("isolation : B ne peut ni enregistrer ni diffuser la campagne de A (autre espace refusé, rien ne bouge)", async () => {
    await as("b");
    const result = (await saveAndResume({ startDate: "2037-02-01", endDate: "" })) as CampaignFormState;
    expect(result.status).toBe("error");
    // Depuis son propre espace : la campagne de A est « introuvable ».
    const fromOwnSpace = (await saveAndResume(
      { startDate: "2037-02-01", endDate: "" },
      { espaceClientId: f.ids.B, mediaIds: ids.croissants, screenIds: ids.ecranB },
    )) as CampaignFormState;
    expect(fromOwnSpace).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    expect(await row(ids.ended)).toMatchObject({ name: "Soldes de janvier", endDate: "2025-01-31", status: "paused" });
    expect(await syncJobs(ids.ended)).toHaveLength(0);
  });
});
