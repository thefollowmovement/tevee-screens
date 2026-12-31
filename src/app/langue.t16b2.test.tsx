// T16b2 : pages des campagnes en anglais, de bout en bout (page → service des
// campagnes → garde → session better-auth → base PGlite) : liste, nouvelle
// campagne, modifier, actions (refus par code), commerçant, gérant, admin dans
// l'espace d'un client, isolation. Même montage que langue.t16b1.test.tsx.
// Aucun appel au serveur des écrans : les actions écrivent en base et créent une tâche.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type MessageKey } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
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
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    state.revalidated.push(p);
  },
  refresh: () => undefined,
}));
vi.mock("next/font/local", () => ({
  default: () => ({ className: "police-albert", variable: "variable-albert", style: {} }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids = {
  vitrine: "",
  terrasse: "",
  fourB: "",
  promo: "",
  brouillon: "",
  mediaB: "",
  happy: "",
  soldes: "",
  noel: "",
  essai: "",
  campB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16b2-"));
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
async function addCampaign(
  values: Omit<CampaignInsert, "mode"> & { mode?: CampaignInsert["mode"] },
  mediaIds: string[],
  screenIds: string[],
) {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ mode: "replace", ...values })
    .returning();
  for (const [position, mediaId] of mediaIds.entries()) await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position });
  for (const screenId of screenIds) await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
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
  await db.update(users).set({ locale: "fr" });
  const screen = async (clientId: string, name: string, n: number) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n })
      .returning();
    await db
      .insert(jobs)
      .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    return row!.id;
  };
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 2);
  ids.fourB = await screen(f.ids.B, "Four secret B", 3);
  const mk = async (clientId: string, name: string, extra: Partial<typeof media.$inferInsert> = {}) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", ...extra })
        .returning()
    )[0]!.id;
  ids.promo = await mk(f.ids.A, "Promo cafe", { xiboMediaId: 11 });
  ids.brouillon = await mk(f.ids.A, "Brouillon");
  ids.mediaB = await mk(f.ids.B, "Media secret B", { xiboMediaId: 15 });
  ids.happy = await addCampaign(
    { clientId: f.ids.A, name: "Happy hour", frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-01-01" },
    [ids.promo],
    [ids.vitrine],
  );
  ids.soldes = await addCampaign(
    { clientId: f.ids.A, name: "Soldes", frequency: "weekdays", weekdays: [6, 7], allDay: true, startDate: "2026-01-03", status: "paused" },
    [ids.promo],
    [ids.terrasse],
  );
  await db.insert(jobs).values({
    type: "sync_campaign",
    clientId: f.ids.A,
    status: "failed",
    error: CAMPAIGN_MESSAGES.mediaNotReady,
    payload: { campaignId: ids.soldes },
    createdByRole: "client",
  });
  ids.noel = await addCampaign(
    {
      clientId: f.ids.A,
      name: "Noel 2037",
      frequency: "once",
      startTime: "18:00",
      endTime: "22:00",
      startDate: "2037-12-24",
      endDate: "2037-12-24",
      mode: "rotation",
    },
    [ids.promo],
    [ids.vitrine, ids.terrasse],
  );
  ids.essai = await addCampaign(
    { clientId: f.ids.A, name: "Essai", frequency: "daily", allDay: true, startDate: "2026-01-01", status: "paused" },
    [ids.brouillon],
    [ids.vitrine],
  );
  ids.campB = await addCampaign(
    { clientId: f.ids.B, name: "Campagne secrete B", frequency: "daily", allDay: true, startDate: "2026-01-01" },
    [ids.mediaB],
    [ids.fourB],
  );
});

// --- Outils -------------------------------------------------------------------

async function as(who: "admin" | "a" | "b") {
  ipCounter += 1;
  state.headers = await f.login(who, `203.0.113.${ipCounter % 250}`);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function setLocale(userId: string, locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
}

/** Entités écrites par `renderToStaticMarkup` (jamais `&nbsp;` : l'insécable reste un caractère). */
const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
async function render(load: () => Promise<ReactElement>): Promise<string> {
  try {
    return decode(renderToStaticMarkup(await load()));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/**
 * Texte visible (balises retirées, espaces regroupés, insécables → espaces : `\s`
 * compte aussi l'insécable et la fine insécable).
 */
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
/**
 * Texte visible au texte exact (T101b) : balises retirées, espaces ordinaires et
 * retours à la ligne regroupés, mais l'insécable et la fine insécable gardées
 * (`\s` les compterait comme des espaces).
 */
const visibleExact = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[ \t\r\n]+/g, " ");

const listPage = async (searchParams: Record<string, string> = {}) => {
  const { default: Page } = await import("./(client)/campagnes/page");
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never));
};
const newPage = async () => {
  const { default: Page } = await import("./(client)/campagnes/nouvelle/page");
  return render(() => Page());
};
const editPage = async (id: string) => {
  const { default: Page } = await import("./(client)/campagnes/[id]/modifier/page");
  return render(() => Page({ params: Promise.resolve({ id }) } as never));
};

function form(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}
const idle = { status: "idle" as const, message: null };
const idleForm = { status: "idle" as const, message: null, errors: {} };

/** Clés traduites par T16b2 (et les filtres repris de T16b1). */
const T16B2_PREFIXES = [
  "campaigns.",
  "campaignState.",
  "campaignPeriod.",
  "campaignActions.",
  "campaignPage.",
  "campaignForm.",
  "picker.",
  "sharedScreens.",
  "restaurantFilter.",
] as const;

/**
 * Aucun texte français des groupes de clés T16b2 : chaque morceau fixe du
 * texte français (autour des `{paramètres}`) de 4 caractères ou plus est absent.
 */
function expectNoFrench(html: string) {
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const page = normalizeSpaces(html);
  let checked = 0;
  for (const key of Object.keys(fr) as MessageKey[]) {
    if (!T16B2_PREFIXES.some((p) => key.startsWith(p)) || fr[key] === en[key]) continue;
    for (const piece of fr[key].split(/\{\w+\}/)) {
      const raw = piece.trim();
      // Morceau trop court, ou mot commun aux deux langues (« Pause » dans “Pause campaign”).
      if (raw.length < 4 || en[key].includes(raw)) continue;
      const text = normalizeSpaces(raw);
      checked += 1;
      expect(page, `texte français « ${text} » (${key})`).not.toContain(text);
    }
  }
  expect(checked).toBeGreaterThan(50);
}

/** Noms saisis (jamais traduits) : retirés avant de chercher des lettres françaises. */
const NAMES = ["Le Comptoir", "Gérant A", "Admin Tevee", "Salle"];
function frenchAccents(html: string): string[] {
  let text = visible(html).replace(/Français/g, "");
  for (const name of NAMES) text = text.split(name).join("");
  return text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}

function expectEnglish(pages: Record<string, string>) {
  for (const [name, html] of Object.entries(pages)) {
    expect(html.startsWith("→") || html === "404", `${name} rendue`).toBe(false);
    expectNoFrench(html);
    expect(frenchAccents(html), `${name} : lettres françaises`).toEqual([]);
    expect(visible(html), name).not.toMatch(/\b(Campagnes?|Modifier|Toutes|Programmées|En clair|Écrans|Période|Aucune?)\b/);
    // Jamais de mot technique, de code HTTP ni de donnée d'un autre client.
    expect(html, name).not.toMatch(/xibo|layout|display group|HTTP \d{3}|\bevent\b/i);
    expect(html, name).not.toContain("secret");
  }
}

// --- Tests ----------------------------------------------------------------------

describe("T16b2 : commerçant réglé en anglais", () => {
  it("liste, nouvelle campagne, modifier : entièrement en anglais, sans donnée d'un autre client", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const pages = {
      liste: await listPage({ enregistree: "creee" }),
      nouvelle: await newPage(),
      modifier: await editPage(ids.happy),
    };
    expectEnglish(pages);
    const list = visible(pages.liste);
    expect(pages.liste).toContain("Campaigns</h1>");
    expect(list).toContain("Campaign created. Follow the update of your screens below.");
    for (const tab of ["All", "Playing now", "Upcoming", "Finished"]) expect(pages.liste).toContain(`>${tab}</a>`);
    expect(list).toContain(
      "In plain words: Every day from 6:00 PM to 8:00 PM, starting Thursday, January 1, 2026, with no end date, 1 design, instead of your usual content.",
    );
    expect(list).toContain("Starting Thursday, January 1, 2026, no end date");
    expect(list).toMatch(/Next: \w{3}, Dec 24, 2037, 6:00 PM/);
    expect(list).toContain("On Thursday, December 24, 2037");
    expect(list).toContain("Terrasse, Vitrine");
    expect(list).toContain("Paused");
    expect(list).toContain("In the rotation");
    expect(list).toContain("Replaces");
    // Échec de mise à jour écrit en français par le worker : traduit par sa clé.
    expect(list).toContain(en["campaignSync.mediaNotReady"]);
    expect(pages.liste).toContain('aria-label="Retry the update of “Soldes”"');
    expect(pages.liste).toContain('aria-label="Resume “Soldes”"');
    expect(pages.liste).toContain('aria-label="Pause “Happy hour”"');
    expect(list).toContain("Delete the campaign “Happy hour”?");

    const nouvelle = visible(pages.nouvelle);
    expect(nouvelle).toContain("New campaign");
    expect(nouvelle).toContain("1. Name");
    expect(nouvelle).toContain("3. On which screens?");
    expect(nouvelle).toContain("All screens");
    expect(nouvelle).toContain("Fill in the form: a summary of your campaign will show up here.");

    const modifier = visible(pages.modifier);
    expect(modifier).toContain("Edit the campaign “Happy hour”");
    expect(modifier).toContain("Every day from 6:00 PM to 8:00 PM, starting Thursday, January 1, 2026, with no end date, 1 design on Vitrine");
    expect(modifier).toContain("Week preview");
    expect(modifier).toContain("Save the campaign");
  });

  it("isolation : la campagne d'un autre client reste introuvable, aussi en anglais (page et actions)", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    expect(await editPage(ids.campB)).toBe("404");
    expect(await listPage()).not.toContain("Campagne secrete B");
    const actions = await import("./(client)/campagnes/actions");
    expect(await actions.mettreEnPause(idle, form({ campaignId: ids.campB, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["campaignActions.notFound"],
    });
    expect(await actions.dupliquer(idle, form({ campaignId: ids.campB, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["campaignActions.notFound"],
    });
    // Et B, en anglais lui aussi, ne voit que la sienne.
    await setLocale(f.ids.userB, "en");
    await as("b");
    const listB = await listPage();
    expect(listB).toContain("Campagne secrete B");
    expect(listB).not.toContain("Happy hour");
    expect(await editPage(ids.happy)).toBe("404");
  });

  it("actions : réponses et refus (garde, validation, worker) dans la langue de la personne", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const actions = await import("./(client)/campagnes/actions");
    const target = (campaignId: string) => form({ campaignId, espaceClientId: f.ids.A });
    expect(await actions.mettreEnPause(idle, target(ids.happy))).toEqual({ status: "ok", message: en["campaignActions.paused"] });
    expect(await actions.reprendre(idle, target(ids.happy))).toEqual({ status: "ok", message: en["campaignActions.resumed"] });
    expect(await actions.supprimer(idle, target(ids.noel))).toEqual({
      status: "ok",
      message: en["campaignActions.deletionRequested"],
    });
    // Campagne en cours de suppression : refus de la garde par code.
    expect(await actions.mettreEnPause(idle, target(ids.noel))).toEqual({ status: "error", message: en["campaignError.beingDeleted"] });
    // Design pas encore envoyé : refus de la garde avec le nom saisi, jamais traduit.
    expect(await actions.reprendre(idle, target(ids.essai))).toEqual({
      status: "error",
      message: "“Brouillon” isn't ready yet (still uploading or the upload failed): wait for the upload to finish or remove it from the campaign.",
    });
    // Copie : nom « Copy of … » et message anglais.
    expect(await actions.dupliquer(idle, target(ids.happy))).toEqual({
      status: "ok",
      message: "Copy created and paused: “Copy of Happy hour”. Edit it, then click “Resume campaign” to play it.",
    });
    const names = (await f.handle.db.select({ name: campaigns.name }).from(campaigns)).map((r) => r.name);
    expect(names).toContain("Copy of Happy hour");
    // Autre onglet.
    expect(await actions.mettreEnPause(idle, form({ campaignId: ids.happy, espaceClientId: f.ids.B }))).toEqual({
      status: "error",
      message: en["error.otherTab"],
    });
  });

  it("enregistrer : refus par champ en anglais (y compris heure sautée du 29 mars), choix d'un autre client introuvable", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { enregistrerCampagne } = await import("./(client)/campagnes/actions");
    const base = {
      espaceClientId: f.ids.A,
      name: "Brunch",
      mediaIds: [ids.promo],
      screenIds: [ids.vitrine],
      frequency: "once",
      startDate: "2037-03-29",
      endDate: "2037-03-29",
      startTime: "02:30",
      endTime: "04:00",
      mode: "replace",
    };
    const refused = await enregistrerCampagne(idleForm, form({ ...base, name: "", screenIds: [] }));
    expect(refused.status).toBe("error");
    expect(refused.message).toBe(en["campaignActions.formInvalid"]);
    expect(refused.errors.name).toBe(en["campaignError.nameMissing"]);
    expect(refused.errors.screenIds).toBe(en["campaignError.screensMissing"]);
    // 29 mars 2037 = dernier dimanche de mars : 02:30 n'existe pas à Paris.
    expect(refused.errors.startTime?.replace(/\u00a0/g, " ")).toBe(
      "Sunday, March 29, 2037 at 2:30 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    const other = await enregistrerCampagne(idleForm, form({ ...base, startTime: "10:00", endTime: "12:00", mediaIds: [ids.mediaB] }));
    expect(other).toEqual({ status: "error", message: en["campaignActions.choiceNotFound"], errors: {} });
    const broken = await enregistrerCampagne(idleForm, form({ ...base, mediaIds: Array.from({ length: 201 }, () => ids.promo) }));
    expect(broken.message).toBe(en["campaignActions.formBroken"]);
  });

  it("médiathèque : un média encore utilisé liste ses endroits en anglais (noms intacts)", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { supprimerMedia } = await import("./(client)/mediatheque/actions");
    const refus = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.promo, espaceClientId: f.ids.A }));
    expect(refus).toMatchObject({ status: "error", message: en["mediaActions.inUse"] });
    const places = (refus as { places: string[] }).places;
    expect(places).toEqual(expect.arrayContaining(["Campaign “Happy hour”", "Campaign “Soldes”", "Campaign “Noel 2037”"]));
    for (const place of places) expect(place).not.toMatch(/[«»éè]|campagne/);
  });

  it("filtre par restaurant et message vide en anglais (« … on screens at Salle »)", async () => {
    const { db } = f.handle;
    const [salle] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Salle" }).returning();
    await db.update(screens).set({ restaurantId: salle!.id }).where(eq(screens.id, ids.terrasse));
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const html = await listPage({ restaurant: salle!.id, onglet: "terminees" });
      expectEnglish({ filtre: html });
      expect(html).toContain('aria-label="Filter by restaurant"');
      expect(visible(html)).toContain("All restaurants");
      expect(visible(html)).toContain("No finished campaigns on screens at Salle.");
      const nouvelle = visible(await newPage());
      expect(nouvelle).toContain("All restaurants");
      expect(nouvelle).toContain("The whole restaurant");
      expect(nouvelle).toContain("0 screens selected");
    } finally {
      const [comptoir] = await db.select().from(restaurants).where(eq(restaurants.name, "Le Comptoir")).limit(1);
      await db.update(screens).set({ restaurantId: comptoir!.id }).where(eq(screens.id, ids.terrasse));
      await db.delete(restaurants).where(eq(restaurants.id, salle!.id));
    }
  });
});

describe("T16b2 : gérant (compte limité à un restaurant) réglé en anglais", () => {
  it("campagne qui passe aussi ailleurs : note, écrans comptés et refus de la garde en anglais", async () => {
    const { db } = f.handle;
    const [salle] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Salle" }).returning();
    await db.update(screens).set({ restaurantId: salle!.id }).where(eq(screens.id, ids.terrasse));
    await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: salle!.id, clientId: f.ids.A });
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const pages = { liste: await listPage(), modifier: await editPage(ids.noel) };
      expectEnglish(pages);
      const list = visible(pages.liste);
      // « Noel 2037 » passe sur Terrasse (à lui) et Vitrine (autre restaurant, jamais nommée).
      expect(list).toContain("Terrasse + 1 screen at another restaurant");
      expect(list).toContain(en["campaigns.sharedNote"]);
      expect(pages.liste).not.toContain("Vitrine");
      expect(pages.liste).not.toContain("Happy hour");
      expect(visible(pages.modifier)).toContain(en["campaigns.sharedNote"]);
      expect(visible(pages.modifier)).toContain("Back to campaigns");
      const actions = await import("./(client)/campagnes/actions");
      expect(await actions.mettreEnPause(idle, form({ campaignId: ids.noel, espaceClientId: f.ids.A }))).toEqual({
        status: "error",
        message: en["campaignError.sharedDenied"],
      });
      expect(await editPage(ids.happy)).toBe("404");
    } finally {
      await db.delete(userRestaurants).where(eq(userRestaurants.userId, f.ids.userA));
      await db.update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userA));
      const [comptoir] = await db.select().from(restaurants).where(eq(restaurants.name, "Le Comptoir")).limit(1);
      await db.update(screens).set({ restaurantId: comptoir!.id }).where(eq(screens.id, ids.terrasse));
      await db.delete(restaurants).where(eq(restaurants.id, salle!.id));
    }
  });
});

describe("T16b2 : admin dans l'espace d'un client — sa propre langue", () => {
  it("admin anglophone dans l'espace d'un client francophone : pages en anglais", async () => {
    await setLocale(f.ids.admin, "en");
    await asAdminIn(f.ids.A);
    const pages = { liste: await listPage(), modifier: await editPage(ids.happy) };
    expectEnglish(pages);
    expect(pages.liste).toContain("Campaigns</h1>");
  });

  it("admin francophone dans l'espace d'un client anglophone : pages en français", async () => {
    await setLocale(f.ids.userA, "en");
    await asAdminIn(f.ids.A);
    const html = await listPage();
    expect(html).toContain("Campagnes</h1>");
    expect(visibleExact(html)).toContain("En clair\u00a0:");
  });
});

describe("T16b2 : compte en français inchangé", () => {
  it("liste, actions et endroits d'un média utilisé : textes d'avant", async () => {
    await as("a");
    const list = visibleExact(await listPage());
    expect(list).toContain(
      "En clair\u00a0: Tous les jours de 18:00 à 20:00, à partir du jeudi 1er janvier 2026, sans date de fin, 1 design, à la place du contenu habituel.",
    );
    expect(list).toContain("À partir du jeudi 1er janvier 2026, sans date de fin");
    expect(list).toContain("Dans la rotation");
    // Écrit en base par le worker (CAMPAIGN_MESSAGES) : le texte français exact, insécable comprise.
    expect(list).toContain(
      "Un design de la campagne n'est pas prêt (envoi en cours ou en échec)\u00a0: retirez-le ou attendez la fin de l'envoi.",
    );
    const actions = await import("./(client)/campagnes/actions");
    expect(await actions.reprendre(idle, form({ campaignId: ids.essai, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message:
        "« Brouillon » n'est pas encore prêt (envoi en cours ou en échec)\u00a0: attendez la fin de l'envoi ou retirez-le de la campagne.",
    });
    expect((await actions.dupliquer(idle, form({ campaignId: ids.happy, espaceClientId: f.ids.A }))).message).toBe(
      "Copie créée en pause\u00a0: « Copie de Happy hour ». Modifiez-la, puis cliquez sur « Reprendre » pour la diffuser.",
    );
    const { supprimerMedia } = await import("./(client)/mediatheque/actions");
    const refus = await supprimerMedia({ status: "idle" }, form({ mediaId: ids.promo, espaceClientId: f.ids.A }));
    expect((refus as { places: string[] }).places).toEqual(
      expect.arrayContaining(["La campagne « Happy hour »", "La campagne « Copie de Happy hour »"]),
    );
  });
});
