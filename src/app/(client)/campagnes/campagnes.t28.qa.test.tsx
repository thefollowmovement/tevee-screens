// T28 — QA : actions « Reprendre » et « Enregistrer et diffuser » de bout en
// bout (action → service → garde → session → PGlite), cas limites : double
// clic, identifiants truqués, campagne supprimée ou en cours de suppression,
// « certains jours » dont le dernier jour coché est passé, « Enregistrer »
// seul, admin dans l'espace de B, messages sans jargon. Seuls `next/*` sont
// simulés. Dates 2025 (passées) ou 2037 (à venir) : indépendantes de l'horloge.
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

const JARGON = /xibo|playlist|layout|schedule|event|display|http|\b[1-5]\d\d\b|sync|job/i;
const BEING_DELETED = fr["campaignError.beingDeleted"];

describe("T28 QA — « Reprendre » (liste)", () => {
  it("double clic (deux envois simultanés) sur une campagne terminée : deux refus, aucune tâche", async () => {
    await as("a");
    const results = await Promise.all([reprendre(ids.ended), reprendre(ids.ended)]);
    for (const r of results) expect(r).toEqual({ status: "error", message: ENDED_FR });
    expect((await row(ids.ended)).status).toBe("paused");
    expect(await syncJobs(ids.ended)).toHaveLength(0);
    expect(await resumeAudits()).toHaveLength(0);
  });

  it.each([
    ["vide", ""],
    ["pas un identifiant", "abc"],
    ["injection", "'; DROP TABLE campaigns; --"],
    ["identifiant inconnu", "00000000-0000-4000-8000-000000000000"],
  ])("identifiant truqué (%s) : « introuvable », jamais d'erreur brute", async (_l, id) => {
    await as("a");
    expect(await reprendre(id)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
  });

  it("espace truqué (A envoie l'espace de B) : refus, la campagne de B ne bouge pas", async () => {
    await as("a");
    const result = await reprendre(ids.endedB, f.ids.B);
    expect(result.status).toBe("error");
    expect(result.message).not.toMatch(/termin/i);
    expect((await row(ids.endedB)).status).toBe("paused");
  });

  it("campagne terminée en cours de suppression : message « en cours de suppression » ; effacée : « introuvable »", async () => {
    await as("a");
    await f.handle.db.update(campaigns).set({ deletingAt: new Date() }).where(eq(campaigns.id, ids.ended));
    expect(await reprendre(ids.ended)).toEqual({ status: "error", message: BEING_DELETED });
    await f.handle.db.delete(campaigns).where(eq(campaigns.id, ids.ended));
    expect(await reprendre(ids.ended)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
  });

  it("admin dans l'espace de B : la campagne terminée de B est refusée « terminée » ; celle de A « introuvable »", async () => {
    await asAdminIn(f.ids.B);
    expect(await reprendre(ids.endedB, f.ids.B)).toEqual({ status: "error", message: ENDED_FR });
    expect(await reprendre(ids.ended, f.ids.B)).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    expect((await row(ids.endedB)).status).toBe("paused");
    expect((await row(ids.ended)).status).toBe("paused");
  });

  it("campagne active terminée (« Réessayer la mise à jour ») : toujours permis, comme avant", async () => {
    await f.handle.db.update(campaigns).set({ status: "active" }).where(eq(campaigns.id, ids.ended));
    await as("a");
    expect(await reprendre(ids.ended)).toEqual({ status: "ok", message: RESUMED });
  });

  it("messages FR et EN sans jargon technique", async () => {
    for (const text of [ENDED_FR, ENDED_EN, `${STILL_PAUSED} ${ENDED_FR}`, `${en["campaignForm.savedButStillPaused"]} ${ENDED_EN}`]) {
      expect(text).not.toMatch(JARGON);
    }
  });
});

describe("T28 QA — « Enregistrer et diffuser »", () => {
  it("« certains jours » : dernier lundi coché (06/01/2025) avant la date de fin (12/01/2025), tous deux passés → enregistré, en pause, message honnête", async () => {
    await as("a");
    // Lundis seulement du mer. 01/01 au dim. 12/01/2025 : dernier lundi le 06/01/2025.
    const refused = (await saveAndResume(
      { startDate: "2025-01-01", endDate: "2025-01-12" },
      { frequency: "weekdays", weekdays: "1" },
    )) as CampaignFormState;
    expect(refused.status).toBe("error");
    expect(refused.message).toBe(`${STILL_PAUSED} ${ENDED_FR}`);
    expect(await row(ids.ended)).toMatchObject({ frequency: "weekdays", weekdays: [1], endDate: "2025-01-12", status: "paused" });
    expect(await resumeAudits()).toHaveLength(0);
  });

  it("créneau horaire, une seule fois, fin passée : enregistré, en pause, message honnête", async () => {
    await as("a");
    const refused = (await saveAndResume(
      { startDate: "2025-03-30", endDate: "2025-03-31" },
      { frequency: "once", allDay: "", startTime: "22:00", endTime: "02:00" },
    )) as CampaignFormState;
    expect(refused).toMatchObject({ status: "error", message: `${STILL_PAUSED} ${ENDED_FR}` });
    expect(await row(ids.ended)).toMatchObject({ frequency: "once", startTime: "22:00", endTime: "02:00", status: "paused" });
  });

  it("« Enregistrer » seul (sans diffuser) sur une campagne terminée : enregistré, en pause, aucun refus", async () => {
    await as("a");
    expect(await saveAndResume({ startDate: "2025-01-01", endDate: "2025-01-15" }, { diffuser: "" })).toBe(
      "→ /campagnes?enregistree=modifiee-en-pause",
    );
    expect(await row(ids.ended)).toMatchObject({ endDate: "2025-01-15", status: "paused" });
    expect(await resumeAudits()).toHaveLength(0);
  });

  it("dates corrigées sans date de fin : diffusée", async () => {
    await as("a");
    expect(await saveAndResume({ startDate: "2037-02-01", endDate: "" })).toBe("→ /campagnes?enregistree=modifiee-diffusee");
    expect(await row(ids.ended)).toMatchObject({ endDate: null, status: "active" });
    expect(await resumeAudits()).toHaveLength(1);
  });

  it("double envoi simultané « Enregistrer et diffuser » avec une fin passée : jamais diffusée", async () => {
    await as("a");
    const results = await Promise.all([
      saveAndResume({ startDate: "2025-01-01", endDate: "2025-02-28" }),
      saveAndResume({ startDate: "2025-01-01", endDate: "2025-02-28" }),
    ]);
    for (const r of results) expect((r as CampaignFormState).message).toBe(`${STILL_PAUSED} ${ENDED_FR}`);
    expect((await row(ids.ended)).status).toBe("paused");
    expect(await resumeAudits()).toHaveLength(0);
  });

  it("anglais, « certains jours » passé : message honnête en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await as("a");
    const refused = (await saveAndResume(
      { startDate: "2025-01-01", endDate: "2025-01-12" },
      { frequency: "weekdays", weekdays: "1" },
    )) as CampaignFormState;
    expect(refused.message).toBe(`${en["campaignForm.savedButStillPaused"]} ${ENDED_EN}`);
  });
});
