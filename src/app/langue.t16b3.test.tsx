// T16b3 : diffusion express et planning en anglais, de bout en bout (page →
// services → garde → session better-auth → base PGlite) : commerçant, gérant,
// admin dans l'espace d'un client, refus par code, isolation entre clients,
// compte français inchangé. Même montage que langue.t16b2.test.tsx.
// Horloge figée au jeudi 26 novembre 2026, 11:30 à Paris. Aucun appel au
// serveur des écrans : les actions écrivent en base et créent une tâche.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type MessageKey } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import {
  auditLog,
  campaigns,
  campaignMedia,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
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
  usePathname: () => "/diffusion-express",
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

/** Jeudi 26 novembre 2026, 11:30 à Paris. */
const NOW = new Date("2026-11-26T10:30:00Z");

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids = {
  bastille: "",
  montmartre: "",
  nation: "",
  vitrine: "",
  terrasse: "",
  cuisine: "",
  fourB: "",
  promo: "",
  brouillon: "",
  mediaB: "",
  live: "",
  shared: "",
  ended: "",
  expressB: "",
};
/** Ce qui appartient à B : jamais dans le HTML de A. */
const SECRETS_B = () => ["Nation secrete", "Four secret B", "Pain secret B", "Galette secrete B", ids.fourB, ids.mediaB, ids.expressB];

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16b3-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcasts);
  await db.delete(campaigns);
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr" });
  await db.delete(screens);
  await db.delete(media);
  await db.delete(restaurants);
  const resto = async (clientId: string, name: string, closingTime: string | null) =>
    (await db.insert(restaurants).values({ clientId, name, closingTime }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille", "23:30");
  ids.montmartre = await resto(f.ids.A, "Montmartre", null);
  ids.nation = await resto(f.ids.B, "Nation secrete", "22:00");
  const screen = async (clientId: string, restaurantId: string, name: string, n: number, prepared = true) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, restaurantId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n, lastSeenAt: NOW, online: true, mediaStatus: "up_to_date" })
      .returning();
    if (prepared) {
      await db
        .insert(jobs)
        .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    }
    return row!.id;
  };
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2);
  ids.cuisine = await screen(f.ids.A, ids.bastille, "Cuisine", 3, false);
  ids.fourB = await screen(f.ids.B, ids.nation, "Four secret B", 4);
  const mk = async (clientId: string, name: string, xiboMediaId: number | null) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!
      .id;
  ids.promo = await mk(f.ids.A, "Promo midi", 11);
  ids.brouillon = await mk(f.ids.A, "Brouillon", null);
  ids.mediaB = await mk(f.ids.B, "Pain secret B", 12);
  const broadcast = async (
    clientId: string,
    mediaId: string,
    screenIds: string[],
    values: Partial<typeof expressBroadcasts.$inferInsert>,
  ) => {
    const [row] = await db
      .insert(expressBroadcasts)
      .values({
        clientId,
        mediaId,
        status: "active",
        startsAt: new Date("2026-11-26T09:00:00Z"),
        endsAt: new Date("2026-11-26T12:00:00Z"),
        xiboEventId: 70,
        ...values,
      })
      .returning();
    for (const screenId of screenIds) await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
    return row!.id;
  };
  // En cours : jeudi 10:00 → 13:00 (Paris) sur Vitrine.
  ids.live = await broadcast(f.ids.A, ids.promo, [ids.vitrine], {});
  // En cours sur Vitrine ET Terrasse (deux restaurants) jusqu'à demain 02:00.
  ids.shared = await broadcast(f.ids.A, ids.promo, [ids.vitrine, ids.terrasse], {
    startsAt: new Date("2026-11-26T09:30:00Z"),
    endsAt: new Date("2026-11-27T01:00:00Z"),
    xiboEventId: 71,
  });
  // Terminée hier ; son lancement avait échoué (message écrit en français par le worker).
  ids.ended = await broadcast(f.ids.A, ids.promo, [ids.terrasse], {
    status: "failed",
    startsAt: new Date("2026-11-25T17:00:00Z"),
    endsAt: new Date("2026-11-25T18:00:00Z"),
    xiboEventId: null,
  });
  await db.insert(jobs).values({
    type: "sync_express",
    clientId: f.ids.A,
    status: "failed",
    error: EXPRESS_MESSAGES.mediaNotReady,
    payload: { broadcastId: ids.ended },
    createdByRole: "client",
  });
  ids.expressB = await broadcast(f.ids.B, ids.mediaB, [ids.fourB], { xiboEventId: 72 });
  // Campagne : tous les jours 18:00 → 20:00 sur Vitrine ; et une campagne de B.
  const campaign = async (clientId: string, name: string, mediaId: string, screenId: string) => {
    const [row] = await db
      .insert(campaigns)
      .values({ clientId, name, mode: "replace", frequency: "daily", startTime: "18:00", endTime: "20:00", startDate: "2026-01-01" })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  };
  await campaign(f.ids.A, "Happy hour", ids.promo, ids.vitrine);
  await campaign(f.ids.B, "Galette secrete B", ids.mediaB, ids.fourB);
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
/** Compte A limité au restaurant Bastille (gérant). */
async function limitToBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
}

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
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
/** Texte visible (balises retirées, espaces regroupés, insécables → espaces). */
const visible = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/[  ]/g, " ")
    .replace(/\s+/g, " ");

const expressPage = async () => {
  const { default: Page } = await import("./(client)/diffusion-express/page");
  return render(() => Page());
};
const planningPage = async (searchParams: Record<string, string> = {}) => {
  const { default: Page } = await import("./(client)/planning/page");
  return render(() => Page({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) } as never) as Promise<ReactElement>);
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

/** Clés traduites par T16b3 (et celles reprises du sélecteur d'écrans et des filtres). */
const T16B3_PREFIXES = [
  "express.",
  "expressStatus.",
  "expressForm.",
  "expressEnd.",
  "expressClosing.",
  "expressSync.",
  "expressError.",
  "expressAction.",
  "planning.",
  "picker.",
  "sharedScreens.",
  "restaurantFilter.",
] as const;

/** Aucun morceau fixe (≥ 4 caractères) d'un texte français des clés T16b3. */
function expectNoFrench(html: string) {
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const page = normalizeSpaces(html);
  let checked = 0;
  for (const key of Object.keys(fr) as MessageKey[]) {
    if (!T16B3_PREFIXES.some((p) => key.startsWith(p)) || fr[key] === en[key]) continue;
    for (const piece of fr[key].split(/\{\w+\}/)) {
      const raw = piece.trim();
      if (raw.length < 4 || en[key].includes(raw)) continue;
      const text = normalizeSpaces(raw);
      checked += 1;
      expect(page, `texte français « ${text} » (${key})`).not.toContain(text);
    }
  }
  expect(checked).toBeGreaterThan(100);
}

/** Noms saisis (jamais traduits) : retirés avant de chercher des lettres françaises. */
const NAMES = ["Le Comptoir", "Gérant A", "Admin Tevee", "Boulangerie Martin"];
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
    expect(visible(html), name).not.toMatch(/\b(Écrans|Début|Fin|Arrêter|jusqu|Semaine|Légende|minuit|Diffusion)\b/);
    // Jamais de mot technique, de code HTTP ni de donnée d'un autre client.
    expect(html, name).not.toMatch(/xibo|layout|display group|playlist|HTTP \d{3}|\bevent\b/i);
    for (const secret of SECRETS_B()) expect(html, `${name} : ${secret}`).not.toContain(secret);
  }
}

// --- Tests ----------------------------------------------------------------------

describe("T16b3 : commerçant réglé en anglais", () => {
  it("page Diffusion express : formulaire, Until closing, récapitulatif, liste, Stop, états", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const html = await expressPage();
    expectEnglish({ express: html });
    const text = visible(html);
    expect(html).toContain("Express broadcast</h1>");
    expect(text).toContain("A design on your screens right away, ahead of everything else, for as long as you choose.");
    for (const step of ["1. Which design?", "2. On which screens?", "3. For how long?"]) expect(text).toContain(step);
    for (const choice of ["1 hour", "Until a set time", "Custom dates", "Until closing"]) expect(text).toContain(choice);
    // Sélecteur d'écrans partagé, en anglais (client à deux restaurants).
    expect(text).toContain("All restaurants");
    expect(text).toContain("The whole restaurant");
    expect(text).toContain("Not ready yet: the Tevee team is finishing the setup.");
    expect(text).toContain("Online");
    // Récapitulatif : compteur partagé, fin en heure de Paris au format anglais.
    expect(text).toContain("Summary");
    expect(text).toContain("2 screens in 2 restaurants");
    expect(text).toContain("for 1 hour");
    expect(text).toContain("Will replace the current broadcast on: Terrasse, Vitrine (“Promo midi”) Afterwards, each screen automatically goes back");
    expect(text).toContain("Broadcast now");
    // Liste : en cours, partagée, échec relu par son code.
    expect(text).toContain("Right now");
    expect(text).toContain("Playing now");
    expect(text).toContain("until 1:00 PM");
    expect(text).toContain("until tomorrow at 2:00 AM");
    expect(text).toContain("Starts 10:00 AM");
    expect(text).toContain("Recent broadcasts");
    expect(text).toContain("Couldn't start");
    expect(text).toContain(en["expressSync.mediaNotReady"]);
    expect(text).toContain("yesterday at 6:00 PM");
    expect(html).toContain('aria-label="Stop “Promo midi”"');
    expect(text).toContain("Stop the broadcast “Promo midi”?");
    expect(text).toContain("Yes, stop it");
  });

  it("page Planning : semaine, jours, heures anglaises de Paris, légende, navigation", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const html = await planningPage();
    expectEnglish({ planning: html });
    const text = visible(html);
    expect(html).toContain("Schedule</h1>");
    expect(text).toContain("Week of November 23, 2026");
    expect(text).toContain("← Previous week");
    expect(text).toContain("Next week →");
    expect(html).toContain('aria-label="Change week"');
    expect(html).toContain('aria-label="Filter by screen"');
    expect(text).toContain("All screens");
    expect(text).toContain("Thu, Nov 26");
    expect(text).toContain("6:00 PM – 8:00 PM");
    expect(text).toContain("Express broadcast: Promo midi");
    expect(text).toContain("10:00 AM – 1:00 PM");
    expect(text).toContain("10:30 AM – midnight");
    expect(text).toContain("Key");
    expect(text).toContain("Express broadcast — plays ahead of everything");
    expect(text).toContain("Replaces the usual content");
    expect(text).toContain("Outside these time slots, your screens show their usual content.");
    expect(text).toContain("Today");
    expect(text).toContain("Now: 11:30 AM");
    expect(text).toContain("Happy hour, Thursday, November 26, from 6:00 PM to 8:00 PM. Replaces the usual content. Screens: Vitrine.");
    expect(text).toContain("8 AM");
    expect(text).toContain("Edit the campaign Happy hour");
    // Semaine vide : message et bouton en anglais.
    // 60 semaines avant : avant le début de la campagne (1er janvier 2026).
    const empty = await planningPage({ semaine: "-60" });
    expectEnglish({ vide: empty });
    expect(visible(empty)).toContain("Nothing planned this week: your screens show their usual content.");
    expect(visible(empty)).toContain("Create a campaign");
  });

  it("actions : refus par champ et par code (saisie, garde, fermeture, heure sautée) en anglais", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { lancerDiffusion } = await import("./(client)/diffusion-express/actions");
    const base = { espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.terrasse], fin: "duree", dureeMinutes: "60" };
    const empty = await lancerDiffusion(idleForm, form({ ...base, mediaId: "", screenIds: [] }));
    expect(empty).toEqual({
      status: "error",
      message: en["expressAction.formInvalid"],
      errors: { mediaId: en["expressForm.mediaMissing"], screenIds: en["expressForm.screensMissing"] },
    });
    // Écran pas encore préparé : refus de la garde, nom saisi jamais traduit.
    const notReady = await lancerDiffusion(idleForm, form({ ...base, screenIds: [ids.cuisine] }));
    expect(notReady.errors.screenIds).toBe(
      "“Cuisine” isn't ready yet: the Tevee team is finishing its setup. Try again a little later.",
    );
    const draft = await lancerDiffusion(idleForm, form({ ...base, mediaId: ids.brouillon }));
    expect(draft.errors.mediaId).toBe(
      "“Brouillon” isn't ready yet (still uploading or the upload failed): wait for the upload to finish or choose another design.",
    );
    // « Until closing » : Montmartre n'a pas d'heure de fermeture.
    const closing = await lancerDiffusion(idleForm, form({ ...base, fin: "fermeture", screenIds: [ids.vitrine, ids.terrasse] }));
    expect(closing.errors.fin).toBe("Montmartre has no closing time.");
    // 28 mars 2027 = dernier dimanche de mars : 02:30 n'existe pas à Paris.
    const skipped = await lancerDiffusion(idleForm, form({ ...base, fin: "date", dateFin: "2027-03-28T02:30" }));
    expect(skipped.errors.dateFin?.replace(/ /g, " ")).toBe(
      "Sunday, March 28, 2027 at 2:30 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    const tooLong = await lancerDiffusion(idleForm, form({ ...base, fin: "duree", dureeMinutes: "20000" }));
    expect(tooLong.errors.dureeMinutes).toBe(en["expressForm.endTooLate"]);
    const broken = await lancerDiffusion(idleForm, form({ ...base, screenIds: Array.from({ length: 201 }, () => ids.terrasse) }));
    expect(broken.message).toBe(en["expressAction.formBroken"]);
    const twice = await lancerDiffusion(idleForm, form({ ...base, screenIds: [ids.terrasse, ids.terrasse] }));
    expect(twice.errors.screenIds).toBe(en["expressAction.screenTwice"]);
    expect(await lancerDiffusion(idleForm, form({ ...base, espaceClientId: f.ids.B }))).toEqual({
      status: "error",
      message: en["error.otherTab"],
      errors: {},
    });
    // Accepté : réponse en anglais.
    expect(await lancerDiffusion(idleForm, form(base))).toEqual({
      status: "ok",
      message: en["expressAction.launchRequested"],
      errors: {},
    });
  });

  it("Arrêter : réponses et refus en anglais", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { annulerDiffusion } = await import("./(client)/diffusion-express/actions");
    const target = (id: string) => form({ id, espaceClientId: f.ids.A });
    expect(await annulerDiffusion(idle, target(ids.ended))).toEqual({ status: "error", message: en["expressAction.alreadyOver"] });
    expect(await annulerDiffusion(idle, target(ids.live))).toEqual({ status: "ok", message: en["expressAction.cancelRequested"] });
  });
});

describe("T16b3 : isolation entre clients, aussi en anglais", () => {
  it("la diffusion d'un autre client reste introuvable (pages et actions) ; B ne voit que la sienne", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { annulerDiffusion, lancerDiffusion } = await import("./(client)/diffusion-express/actions");
    expect(await annulerDiffusion(idle, form({ id: ids.expressB, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["expressAction.notFound"],
    });
    // Visuel ou écran de B choisi par A : « introuvable », en anglais.
    for (const forged of [
      { mediaId: ids.mediaB, screenIds: [ids.vitrine] },
      { mediaId: ids.promo, screenIds: [ids.fourB] },
    ]) {
      expect(await lancerDiffusion(idleForm, form({ espaceClientId: f.ids.A, fin: "duree", dureeMinutes: "60", ...forged }))).toEqual({
        status: "error",
        message: en["expressAction.choiceNotFound"],
        errors: {},
      });
    }
    // Planning : un écran de B dans l'adresse est ignoré.
    const forgedPlanning = await planningPage({ ecran: ids.fourB });
    expectEnglish({ express: await expressPage(), planning: await planningPage(), forged: forgedPlanning });
    const [b] = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, ids.expressB));
    expect(b!.status).toBe("active");

    await setLocale(f.ids.userB, "en");
    await as("b");
    const expressB = visible(await expressPage());
    expect(expressB).toContain("Pain secret B");
    expect(expressB).not.toContain("Promo midi");
    const planningB = visible(await planningPage());
    expect(planningB).toContain("Express broadcast: Pain secret B");
    expect(planningB).toContain("Galette secrete B");
    expect(planningB).not.toContain("Happy hour");
    expect(planningB).not.toContain("Vitrine");
  });
});

describe("T16b3 : gérant (compte limité à un restaurant) réglé en anglais", () => {
  it("diffusion qui passe aussi ailleurs : écrans comptés, note et refus de la garde en anglais", async () => {
    await limitToBastille();
    await setLocale(f.ids.userA, "en");
    await as("a");
    const pages = { express: await expressPage(), planning: await planningPage() };
    expectEnglish(pages);
    const express = visible(pages.express);
    expect(express).toContain("Vitrine + 1 screen at another restaurant");
    expect(express).toContain(en["express.sharedNote"]);
    expect(pages.express).not.toContain("Terrasse");
    const planning = visible(pages.planning);
    expect(planning).toContain("Screens: Vitrine + 1 screen at another restaurant");
    const { annulerDiffusion } = await import("./(client)/diffusion-express/actions");
    expect(await annulerDiffusion(idle, form({ id: ids.shared, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: en["expressError.sharedDenied"],
    });
    // Écran d'un autre restaurant du même client : introuvable pour le gérant.
    const { lancerDiffusion } = await import("./(client)/diffusion-express/actions");
    expect(
      await lancerDiffusion(
        idleForm,
        form({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.terrasse], fin: "duree", dureeMinutes: "60" }),
      ),
    ).toEqual({ status: "error", message: en["expressAction.choiceNotFound"], errors: {} });
  });
});

describe("T16b3 : admin dans l'espace d'un client — sa propre langue", () => {
  it("admin anglophone dans l'espace d'un client francophone : pages en anglais", async () => {
    await setLocale(f.ids.admin, "en");
    await asAdminIn(f.ids.A);
    const pages = { express: await expressPage(), planning: await planningPage() };
    expectEnglish(pages);
    expect(pages.express).toContain("Express broadcast</h1>");
    expect(pages.planning).toContain("Schedule</h1>");
  });

  it("admin francophone dans l'espace d'un client anglophone : pages en français", async () => {
    await setLocale(f.ids.userA, "en");
    await asAdminIn(f.ids.A);
    expect(await expressPage()).toContain("Diffusion express</h1>");
    expect(visible(await planningPage())).toContain("Semaine du 23 novembre 2026");
  });
});

/** Texte visible en français : espaces regroupés, mais l'espace insécable gardée telle quelle (T100b). */
const visibleFr = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ");

describe("T16b3 : compte en français inchangé", () => {
  it("pages et actions : textes d'avant", async () => {
    await as("a");
    const express = visibleFr(await expressPage());
    expect(express).toContain("Diffusion express");
    expect(express).toContain("2 écrans dans 2 restaurants");
    expect(express).toContain("pendant 1 heure");
    expect(express).toContain("Remplacera la diffusion en cours sur\u00a0: Terrasse, Vitrine (« Promo midi ») Ensuite");
    expect(express).toContain("jusqu'à 13:00");
    expect(express).toContain("jusqu'à demain 02:00");
    expect(express).toContain("N'a pas pu être lancée");
    expect(express).toContain(EXPRESS_MESSAGES.mediaNotReady);
    expect(express).toContain("Jusqu'à la fermeture");
    const planning = visibleFr(await planningPage());
    expect(planning).toContain("Semaine du 23 novembre 2026");
    expect(planning).toContain("18:00 – 20:00");
    expect(planning).toContain("10:30 – minuit");
    expect(planning).toContain("Diffusion express\u00a0: Promo midi");
    expect(planning).toContain("Diffusion express — passe devant tout");
    expect(planning).toContain("Maintenant\u00a0: 11:30");
    const { lancerDiffusion, annulerDiffusion } = await import("./(client)/diffusion-express/actions");
    const refused = await lancerDiffusion(
      idleForm,
      form({ espaceClientId: f.ids.A, mediaId: ids.brouillon, screenIds: [ids.cuisine], fin: "fermeture" }),
    );
    expect(refused.message).toBe("Vérifiez les champs signalés dans le formulaire.");
    const closing = await lancerDiffusion(
      idleForm,
      form({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.vitrine, ids.terrasse], fin: "fermeture" }),
    );
    expect(closing.errors.fin).toBe("Montmartre n'a pas d'heure de fermeture.");
    const draft = await lancerDiffusion(
      idleForm,
      form({ espaceClientId: f.ids.A, mediaId: ids.brouillon, screenIds: [ids.vitrine], fin: "duree", dureeMinutes: "60" }),
    );
    expect(draft.errors.mediaId).toBe(
      "« Brouillon » n'est pas encore prêt (envoi en cours ou en échec)\u00a0: attendez la fin de l'envoi ou choisissez un autre visuel.",
    );
    expect(await annulerDiffusion(idle, form({ id: ids.ended, espaceClientId: f.ids.A }))).toEqual({
      status: "error",
      message: "Cette diffusion est déjà terminée\u00a0: il n'y a plus rien à arrêter.",
    });
  });
});
