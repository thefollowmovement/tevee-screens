// QA T09c : cas limites de la page « Campagnes », du formulaire et des actions
// (identifiants malformés, listes dupliquées/trop longues, noms, dates,
// changements d'heure, actions répétées, onglets inconnus, échecs de mise à
// jour). Même montage que campagnes.test.tsx : page → service → garde → PGlite.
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

const campaignsOfA = () => f.handle.db.select().from(campaigns).where(eq(campaigns.clientId, f.ids.A));
const BAD_IDS = ["", "\u0000", "a\u0000b", "x".repeat(500), "' OR 1=1 --", "../../admin", " "];

async function saveErr(values: Record<string, string | string[]>): Promise<CampaignFormState> {
  const result = await save(values);
  expect(typeof result).not.toBe("string");
  const state = result as CampaignFormState;
  expect(state.status).toBe("error");
  expect(JSON.stringify(state)).not.toMatch(JARGON);
  return state;
}

describe("QA — identifiants malformés ou d'un autre client", () => {
  it("URL /campagnes/[id]/modifier : identifiant malformé, inexistant ou de B → 404, jamais d'erreur serveur", async () => {
    await as("a");
    for (const id of [...BAD_IDS.filter((i) => i !== ""), "00000000-0000-0000-0000-000000000000", ids.campB, `${ids.live} `]) {
      expect(await editPage(id), JSON.stringify(id)).toBe("404");
    }
  });

  it("chaque action de liste : identifiant malformé ou absent → « introuvable », rien ne change", async () => {
    await as("a");
    const actions = await import("./actions");
    for (const name of ["mettreEnPause", "reprendre", "dupliquer", "supprimer"] as const) {
      for (const id of BAD_IDS) {
        expect(await act(name, id), `${name} ${JSON.stringify(id)}`).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
      }
      // Champ campaignId absent du formulaire.
      expect(await actions[name](ACTION_IDLE, formData({ espaceClientId: f.ids.A }))).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND });
    }
    expect(await campaignsOfA()).toHaveLength(5);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("enregistrement avec un campaignId malformé → « introuvable », rien n'est créé", async () => {
    await as("a");
    for (const id of ["\u0000", "x".repeat(500), "' OR 1=1 --"]) {
      expect(await saveErr({ ...validForm(), campaignId: id })).toEqual({ status: "error", message: CAMPAIGN_NOT_FOUND, errors: {} });
    }
    expect(await campaignsOfA()).toHaveLength(5);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("design ou écran malformé → « introuvable » (création et modification), rien ne change", async () => {
    await as("a");
    for (const bad of ["\u0000", "x".repeat(500), "inconnu"]) {
      expect(await saveErr({ ...validForm(), mediaIds: [ids.menu, bad] })).toMatchObject({ message: CHOICE_NOT_FOUND });
      expect(await saveErr({ ...validForm(), screenIds: [bad] })).toMatchObject({ message: CHOICE_NOT_FOUND });
      expect(await saveErr({ ...validForm(), campaignId: ids.live, screenIds: [bad] })).toMatchObject({ message: CHOICE_NOT_FOUND });
    }
    expect(await campaignsOfA()).toHaveLength(5);
    expect(await mediaOf(ids.live)).toEqual([ids.menu, ids.happy]);
  });

  it("admin dans l'espace de B : la page de modification d'une campagne de A est 404 ; pages protégées sans session", async () => {
    await asAdminIn(f.ids.B);
    expect(await editPage(ids.live)).toBe("404");
    expect(await editPage(ids.campB)).toContain("Modifier la campagne « Galette secrète »");
    await as("anonyme");
    expect(await editPage(ids.live)).toBe("→ /connexion");
    expect(await newPage()).toBe("→ /connexion");
    expect(await listPage()).toBe("→ /connexion");
    expect(await save(validForm())).toBe("→ /connexion");
    await as("admin");
    expect(await editPage(ids.live)).toBe("→ /admin");
    expect(await newPage()).toBe("→ /admin");
    expect(await save(validForm())).toBe("→ /admin");
    expect(await campaignsOfA()).toHaveLength(5);
  });
});

describe("QA — listes de designs / écrans / jours", () => {
  it("design ou écran en double → refus lisible, rien n'est créé ni modifié", async () => {
    await as("a");
    await saveErr({ ...validForm(), mediaIds: [ids.menu, ids.menu] });
    await saveErr({ ...validForm(), screenIds: [ids.vitrine, ids.vitrine] });
    await saveErr({ ...validForm(), campaignId: ids.live, screenIds: [ids.vitrine, ids.vitrine] });
    expect(await campaignsOfA()).toHaveLength(5);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("listes vides → une erreur sous chaque champ", async () => {
    await as("a");
    const result = await saveErr({ ...validForm(), mediaIds: [], screenIds: [] });
    expect(result.errors).toMatchObject({ mediaIds: MESSAGES.mediaMissing, screenIds: MESSAGES.screensMissing });
  });

  it("201 écrans ou 201 jours envoyés → refusés sans lecture ; 200 designs inconnus → « introuvable »", async () => {
    await as("a");
    const many = (v: string) => Array.from({ length: 201 }, () => v);
    expect((await saveErr({ ...validForm(), screenIds: many(ids.vitrine) })).message).toContain("rechargez la page");
    expect((await saveErr({ ...validForm(), weekdays: many("5") })).message).toContain("rechargez la page");
    const result = await saveErr({ ...validForm(), mediaIds: Array.from({ length: 200 }, (_, i) => `inconnu-${i}`) });
    expect(result.message).toBe(CHOICE_NOT_FOUND);
    expect(await campaignsOfA()).toHaveLength(5);
  });

  it("fichier envoyé à la place d'un identifiant → refus lisible", async () => {
    await as("a");
    const actions = await import("./actions");
    const fd = formData({ ...validForm() });
    fd.append("mediaIds", new File(["x"], "x.png"));
    const result = await actions.enregistrerCampagne(FORM_IDLE, fd);
    expect(result.status).toBe("error");
    expect(result.message).toContain("rechargez la page");
  });

  it("« Certains jours » : aucun jour, jour 0 / 8 / texte, aucun jour dans la période", async () => {
    await as("a");
    expect((await saveErr({ ...validForm(), weekdays: [] })).errors.weekdays).toBe(MESSAGES.weekdaysMissing);
    for (const bad of ["0", "8", "lundi", "1.5"]) {
      expect((await saveErr({ ...validForm(), weekdays: [bad] })).errors.weekdays, bad).toBe(MESSAGES.weekdaysInvalid);
    }
    // Lundi 5 janvier 2037 seulement, mais « le vendredi ».
    expect((await saveErr({ ...validForm(), startDate: "2037-01-05", endDate: "2037-01-05" })).errors.weekdays).toBe(MESSAGES.noDayInRange);
    expect(await campaignsOfA()).toHaveLength(5);
  });
});

describe("QA — nom", () => {
  it("vide, invisible, trop long, saut de ligne → message sous « Nom » ; 80 caractères accepté", async () => {
    await as("a");
    expect((await saveErr({ ...validForm(), name: "" })).errors.name).toBe(MESSAGES.nameMissing);
    expect((await saveErr({ ...validForm(), name: "​ ​" })).errors.name).toBe(MESSAGES.nameMissing);
    expect((await saveErr({ ...validForm(), name: "é".repeat(81) })).errors.name).toBe(MESSAGES.nameTooLong);
    expect((await saveErr({ ...validForm(), name: "Promo\nNoël" })).errors.name).toBe(MESSAGES.nameInvalid);
    expect((await saveErr({ ...validForm(), name: "Promo‮leon" })).errors.name).toBe(MESSAGES.nameInvalid);
    expect(await save({ ...validForm(), name: "é".repeat(80) })).toBe("→ /campagnes?enregistree=creee");
  });

  it("nom avec du HTML : enregistré tel quel, affiché échappé dans la liste et le formulaire", async () => {
    await as("a");
    const name = `<img src=x onerror="alert(1)"> & "promo"`;
    expect(await save({ ...validForm(), name })).toBe("→ /campagnes?enregistree=creee");
    const { default: Page } = await import("./page");
    const raw = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) } as never));
    expect(raw).not.toContain("<img src=x");
    expect(raw).toContain("&lt;img src=x");
    const [created] = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, name));
    const { default: Edit } = await import("./[id]/modifier/page");
    const rawEdit = renderToStaticMarkup(await Edit({ params: Promise.resolve({ id: created!.id }), searchParams: Promise.resolve({}) } as never));
    expect(rawEdit).not.toContain("<img src=x");
  });
});

describe("QA — dates, minuit et changements d'heure (Paris)", () => {
  it("fin avant début, date impossible, année hors limites, campagne déjà terminée", async () => {
    await as("a");
    expect((await saveErr({ ...validForm(), startDate: "2037-03-27", endDate: "2037-01-02" })).errors.endDate).toBeDefined();
    expect((await saveErr({ ...validForm(), startDate: "2037-02-30" })).errors.startDate).toBe(MESSAGES.startDateInvalid);
    expect((await saveErr({ ...validForm(), startDate: "" })).errors.startDate).toBeDefined();
    expect((await saveErr({ ...validForm(), startDate: "2100-01-01", endDate: "" })).errors.startDate).toBe(MESSAGES.dateOutOfRange);
    expect((await saveErr({ ...validForm(), startDate: "2001-01-05", endDate: "2001-01-26" })).errors.endDate).toBe(MESSAGES.alreadyEnded);
    expect(await campaignsOfA()).toHaveLength(5);
  });

  it("modifier une campagne déjà terminée reste possible (seule la création refuse le passé)", async () => {
    await as("a");
    const html = await editPage(ids.ended);
    expect(html).toContain('name="name" value="Soldes 2001"');
    const result = await save({
      ...validForm(),
      campaignId: ids.ended,
      name: "Soldes 2001 bis",
      weekdays: ["6", "7"],
      startDate: "2001-01-06",
      endDate: "2001-01-28",
    });
    expect(result).toBe("→ /campagnes?enregistree=modifiee");
    expect((await row(ids.ended))!.name).toBe("Soldes 2001 bis");
  });

  it("une seule fois le dimanche 29 mars 2037 à 02:30 (heure sautée) → refus sous l'heure de début", async () => {
    await as("a");
    const result = await saveErr({
      ...validForm(),
      frequency: "once",
      startDate: "2037-03-29",
      endDate: "2037-03-29",
      startTime: "02:30",
      endTime: "04:00",
    });
    expect(result.errors.startTime).toContain("n'existe pas à Paris");
    expect(await campaignsOfA()).toHaveLength(5);
  });

  it("une seule fois le dimanche 25 octobre 2037 à 02:30 (heure répétée) → acceptée, « En clair » cohérent", async () => {
    await as("a");
    const result = await save({
      ...validForm(),
      name: "Nuit du changement",
      frequency: "once",
      startDate: "2037-10-25",
      endDate: "2037-10-25",
      startTime: "02:30",
      endTime: "04:00",
    });
    expect(result).toBe("→ /campagnes?enregistree=creee");
    const line = lines(await listPage()).get("Nuit du changement")!;
    expect(line).toContain("25 octobre 2037");
    expect(line).toContain("02:30");
  });

  it("récurrente : 02:xx refusé en début et en fin ; plage qui passe minuit refusée", async () => {
    await as("a");
    expect((await saveErr({ ...validForm(), frequency: "daily", startTime: "02:00", endTime: "05:00" })).errors.startTime).toBe(
      MESSAGES.ambiguousHour,
    );
    expect((await saveErr({ ...validForm(), startTime: "00:30", endTime: "02:59" })).errors.endTime).toBe(MESSAGES.ambiguousHour);
    expect(Object.values((await saveErr({ ...validForm(), frequency: "daily", startTime: "22:00", endTime: "01:00" })).errors)).toContain(
      MESSAGES.crossesMidnight,
    );
    expect((await saveErr({ ...validForm(), startTime: "", endTime: "" })).errors).toMatchObject({
      startTime: MESSAGES.startTimeMissing,
      endTime: MESSAGES.endTimeMissing,
    });
    expect((await saveErr({ ...validForm(), startTime: "25:00" })).errors.startTime).toBe(MESSAGES.startTimeInvalid);
    expect(await campaignsOfA()).toHaveLength(5);
  });

  it("récurrente qui traverse les deux changements d'heure (03:00–04:00, toute l'année 2037) → acceptée", async () => {
    await as("a");
    const result = await save({
      ...validForm(),
      name: "Toute l'année",
      frequency: "daily",
      startTime: "03:00",
      endTime: "04:00",
      startDate: "2037-01-01",
      endDate: "2037-12-31",
    });
    expect(result).toBe("→ /campagnes?enregistree=creee");
  });

  it("fréquence ou mode inconnus → message sous le champ", async () => {
    await as("a");
    const result = await saveErr({ ...validForm(), frequency: "hourly", mode: "takeover" });
    expect(result.errors).toMatchObject({ frequency: MESSAGES.frequency, mode: MESSAGES.mode });
  });
});

describe("QA — actions répétées et campagne en cours de suppression", () => {
  it("double clic sur Supprimer : pas d'erreur serveur, campagne toujours « en cours de suppression »", async () => {
    await as("a");
    expect(await act("supprimer", ids.live)).toEqual({ status: "ok", message: DELETION_REQUESTED });
    const second = await act("supprimer", ids.live);
    expect(typeof second).toBe("object");
    expect(JSON.stringify(second)).not.toMatch(JARGON);
    expect((await row(ids.live))!.deletingAt).not.toBeNull();
    // Les autres actions sont refusées, lisiblement.
    for (const name of ["mettreEnPause", "reprendre", "dupliquer"] as const) {
      const r = (await act(name, ids.live)) as CampaignActionState;
      expect(r.status, name).toBe("error");
      expect(r.message).not.toMatch(JARGON);
    }
  });

  it("modifier une campagne en cours de suppression par l'action → refus lisible, rien ne change", async () => {
    await as("a");
    const result = await saveErr({ ...validForm(), campaignId: ids.deleting, name: "Renommée" });
    expect(result.message).toContain("en cours de suppression");
    expect((await row(ids.deleting))!.name).toBe("Ancienne affiche");
    expect(await syncJobs()).toHaveLength(0);
  });

  it("Dupliquer deux fois, puis la copie : trois copies en pause chez A, sans tâche pour les écrans", async () => {
    await as("a");
    expect(await act("dupliquer", ids.live)).toMatchObject({ status: "ok" });
    expect(await act("dupliquer", ids.live)).toMatchObject({ status: "ok" });
    const copies = await f.handle.db.select().from(campaigns).where(eq(campaigns.name, "Copie de Promo permanente"));
    expect(copies).toHaveLength(2);
    expect(await act("dupliquer", copies[0]!.id)).toMatchObject({ status: "ok" });
    const all = await campaignsOfA();
    expect(all).toHaveLength(8);
    expect(all.filter((c) => c.name.startsWith("Copie de")).every((c) => c.status === "paused")).toBe(true);
    expect(all.some((c) => c.name === "Copie de Copie de Promo permanente")).toBe(true);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("copie d'une campagne au nom de 80 caractères : nom ≤ 80 et la copie reste modifiable", async () => {
    await as("a");
    const long = await addCampaign(
      { clientId: f.ids.A, name: "N".repeat(80), frequency: "daily", allDay: true, startDate: "2037-01-01" },
      [ids.menu],
      [ids.vitrine],
    );
    expect(await act("dupliquer", long.id)).toMatchObject({ status: "ok" });
    const copy = (await campaignsOfA()).find((c) => c.name.startsWith("Copie de N"))!;
    expect([...copy.name].length).toBeLessThanOrEqual(80);
    const html = await editPage(copy.id);
    expect(html).toContain(`value="${copy.name}"`);
    expect(
      await save({ ...validForm(), campaignId: copy.id, name: copy.name, frequency: "daily", allDay: "1", startDate: "2037-01-01", endDate: "" }),
      // T26 : la copie est en pause, le bandeau le dit (« toujours en pause »).
    ).toBe("→ /campagnes?enregistree=modifiee-en-pause");
  });

  it("Reprendre une campagne en pause dont un design n'est pas prêt → refus lisible, reste en pause", async () => {
    await as("a");
    const c = await addCampaign(
      { clientId: f.ids.A, name: "Avec brouillon", frequency: "daily", allDay: true, startDate: "2037-01-01", status: "paused" },
      [ids.brouillon],
      [ids.vitrine],
    );
    const result = (await act("reprendre", c.id)) as CampaignActionState;
    expect(result.status).toBe("error");
    expect(result.message).toContain("Brouillon");
    expect(result.message).not.toMatch(JARGON);
    expect((await row(c.id))!.status).toBe("paused");
  });
});

describe("QA — onglets, bandeau et mise à jour en échec", () => {
  it("onglet inconnu, vide, répété ou dangereux → « Toutes »", async () => {
    await as("a");
    const all = [...lines(await listPage()).keys()].sort();
    expect(all).toHaveLength(5);
    for (const onglet of ["inconnu", "", "TERMINEES", "<script>", "terminees "]) {
      const html = await listPage({ onglet });
      expect([...lines(html).keys()].sort(), onglet).toEqual(all);
      expect(html).toMatch(/aria-current="page"[^>]*>Toutes</);
    }
    const { default: Page } = await import("./page");
    const html = await render(() => Page({ searchParams: Promise.resolve({ onglet: ["terminees", "programmees"] }) } as never));
    expect([...lines(html).keys()].sort()).toEqual(all);
  });

  it("`?enregistree=` inconnu → pas de bandeau", async () => {
    await as("a");
    for (const value of ["autre", "<b>x</b>", ""]) {
      expect(await listPage({ enregistree: value })).not.toContain('data-testid="campagne-enregistree"');
    }
  });

  it("échec de mise à jour d'une campagne active : message générique, « Réessayer » relance une nouvelle tâche", async () => {
    await as("a");
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.live, syncRequests: 1 },
      error: "HTTP 401 invalid_token on POST /api/schedule (displayGroupIds[])",
      createdByRole: "client",
      finishedAt: new Date(),
    });
    let line = lines(await listPage()).get("Promo permanente")!;
    expect(line).toContain(CAMPAIGN_MESSAGES.failed);
    expect(line).not.toMatch(JARGON);
    expect(line).toContain("Réessayer la mise à jour");
    // « Réessayer » sur une campagne active = « Reprendre » (même statut).
    expect(await act("reprendre", ids.live)).toEqual({ status: "ok", message: RESUMED });
    expect((await row(ids.live))!.status).toBe("active");
    line = lines(await listPage()).get("Promo permanente")!;
    expect(line).toContain("Mise à jour des écrans en cours…");
    expect(line).not.toContain(CAMPAIGN_MESSAGES.failed);
  });

  it("échec ancien suivi d'une réussite → plus de message d'échec ; message « nouvelle modification » jamais affiché comme échec", async () => {
    await as("a");
    const old = new Date(Date.now() - 60_000);
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.live, syncRequests: 1 },
      error: "timeout",
      createdByRole: "client",
      createdAt: old,
      finishedAt: old,
    });
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "succeeded",
      payload: { campaignId: ids.live, syncRequests: 1 },
      createdByRole: "client",
      finishedAt: new Date(),
    });
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.next, syncRequests: 1 },
      error: CAMPAIGN_MESSAGES.requestedAgain,
      createdByRole: "client",
      finishedAt: new Date(),
    });
    const l = lines(await listPage());
    expect(l.get("Promo permanente")).not.toContain('data-etat="failed"');
    expect(l.get("Promo permanente")).not.toContain("Réessayer");
    expect(l.get("Soirée de Noël 2037")).toContain(CAMPAIGN_MESSAGES.failed);
    expect(l.get("Soirée de Noël 2037")).not.toContain(CAMPAIGN_MESSAGES.requestedAgain);
  });
});

describe("QA — espace et réessai d'une campagne en pause", () => {
  it("modification envoyée depuis un autre espace (onglet périmé) → refusée, rien ne change ; erreurs de champ = message général", async () => {
    await as("a");
    for (const espaceClientId of [f.ids.B, "", "\u0000"]) {
      expect(await saveErr({ ...validForm(), espaceClientId, campaignId: ids.live, name: "Piratée" })).toEqual({
        status: "error",
        message: OTHER_TAB_ERROR,
        errors: {},
      });
    }
    expect((await row(ids.live))!.name).toBe("Promo permanente");
    expect((await saveErr({ ...validForm(), name: "" })).message).toBe(FORM_INVALID);
  });

  it("« Réessayer la mise à jour » d'une campagne en pause (= Pause à nouveau) → nouvelle tâche, reste en pause", async () => {
    await as("a");
    await f.handle.db.insert(jobs).values({
      type: "sync_campaign",
      clientId: f.ids.A,
      status: "failed",
      payload: { campaignId: ids.paused, syncRequests: 1 },
      error: "ECONNRESET",
      createdByRole: "client",
      finishedAt: new Date(Date.now() - 1000),
    });
    expect(await act("mettreEnPause", ids.paused)).toEqual({ status: "ok", message: PAUSED });
    expect((await row(ids.paused))!.status).toBe("paused");
    const line = lines(await listPage()).get("Brunch du dimanche")!;
    expect(line).toContain("Mise à jour des écrans en cours…");
    expect(line).not.toContain("Réessayer la mise à jour");
  });
});
