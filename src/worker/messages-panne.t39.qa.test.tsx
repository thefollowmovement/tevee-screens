// QA T39 : pannes RÉELLES de Xibo (simulé) pendant chaque sorte de tâche du
// commerçant (envoi, publication, campagne, diffusion express, capture,
// suppression), puis lecture de toutes ses pages en français et en anglais :
// aucun terme technique, aucune erreur brute du worker, aucune phrase
// française dans la page anglaise. Même contrôle avec, en base, des erreurs
// brutes et d'anciens textes (tâches et alertes d'avant T39).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, inArray, ne } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockControlCommand, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign } from "@/server/campaigns/service";
import { alerts, campaigns, campaignXiboEvents, expressBroadcasts, jobs, media, screenItems, screens, sessions, users } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath } from "@/server/media/paths";
import { requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { resolveInStorage } from "@/server/storage";
import { createXiboClient } from "@/server/xibo";
import { findClientJargon } from "@/test-utils/jargon";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
let ctx: AccessContext;
let screenId: string;
let readyMediaId: string;
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

async function addXiboMedia(name: string) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${xiboMediaId}.bin`,
    fileName: name, fileSize: 10, duration: 10, retired: 0, folderId: 1, tags: null,
    contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const [m] = await f.handle.db
    .insert(media)
    .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!.id;
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-messages-t39-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 150 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 100, screenshotPollMs: 10 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
  ctx = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  const [s] = await db.insert(screens).values({ clientId: null, name: "Screen 1", xiboDisplayId: 1 }).returning();
  screenId = s!.id;
  await assignScreen(admin, screenId, f.ids.A, "Screen 1", { data: createDataAccess(db), storageDir });
  await runAll();
  // Client d'à côté : son écran et son média ne doivent apparaître dans aucun texte.
  await db.insert(screens).values({ clientId: f.ids.B, name: "SECRET-ECRAN", xiboDisplayId: 2 });
  await db.insert(media).values({ clientId: f.ids.B, name: "SECRET-MEDIA", type: "image", sizeBytes: 1, mimeType: "image/png" });
});

afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  mock.clearFaults();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(alerts);
  await db.delete(expressBroadcasts);
  await db.delete(campaignXiboEvents);
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(jobs).where(ne(jobs.type, "prepare_screen"));
  await db.delete(media).where(eq(media.clientId, f.ids.A));
  readyMediaId = await addXiboMedia("Picture 1");
});

/** Une tâche de chaque sorte, demandée comme le font les pages. */
async function askEverything() {
  const { db } = f.handle;
  const data = createDataAccess(db);
  // Envoi : média avec un vrai fichier sur le disque.
  const [fresh] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Picture 2", type: "image", sizeBytes: 4, mimeType: "image/png" })
    .returning();
  const file = resolveInStorage(storageDir, mediaFilePath(fresh!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await data.jobs.create(ctx, { type: "upload_media", clientId: f.ids.A, payload: { mediaId: fresh!.id } });
  // Suppression.
  const doomed = await addXiboMedia("Picture 3");
  await db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, doomed));
  await data.jobs.create(ctx, { type: "delete_media", clientId: f.ids.A, payload: { mediaId: doomed } });
  // Publication, campagne, diffusion express, capture.
  await db.insert(screenItems).values({ screenId, mediaId: readyMediaId, position: 0 });
  await requestPublish(ctx, screenId, data);
  await createCampaign(
    ctx,
    { name: "Promo 1", frequency: "daily", allDay: true, startDate: "2026-01-01", endDate: null, mode: "replace", mediaIds: [readyMediaId], screenIds: [screenId] },
    { data },
  );
  await createExpressBroadcast(
    ctx,
    { mediaId: readyMediaId, screenIds: [screenId], endsAt: new Date(Date.now() + 2 * 3_600_000) },
    { data },
  );
  await requestScreenshotOnce(ctx, screenId, data);
}

/** Textes montrés (contenu et attributs lus à voix haute), un par morceau. */
function shownTexts(html: string): string[] {
  const decode = (s: string) =>
    s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const attributes = [...html.matchAll(/\b(?:aria-label|alt|title|placeholder)="([^"]*)"/g)].map((m) => m[1]!);
  return [...html.replace(/<script[\s\S]*?<\/script>/g, "").split(/<[^>]*>/), ...attributes].map((t) => decode(t).trim()).filter(Boolean);
}

async function pages(locale: "fr" | "en"): Promise<Record<string, string[]>> {
  await f.handle.db.update(users).set({ locale, name: "Owner A" }).where(eq(users.id, f.ids.userA));
  state.headers = await f.login("a");
  const props = (params: Record<string, string> = {}) =>
    ({ params: Promise.resolve(params), searchParams: Promise.resolve({}) }) as never;
  const list: [string, (p: never) => unknown, Record<string, string>?][] = [
    ["ecrans", (await import("@/app/(client)/ecrans/page")).default as never],
    ["ecran", (await import("@/app/(client)/ecrans/[id]/page")).default as never, { id: screenId }],
    ["mediatheque", (await import("@/app/(client)/mediatheque/page")).default as never],
    ["campagnes", (await import("@/app/(client)/campagnes/page")).default as never],
    ["express", (await import("@/app/(client)/diffusion-express/page")).default as never],
    ["alertes", (await import("@/app/(client)/alertes/page")).default as never],
  ];
  const result: Record<string, string[]> = {};
  for (const [name, Page, params] of list) result[name] = shownTexts(renderToStaticMarkup((await Page(props(params))) as ReactElement));
  return result;
}

/** Contrôle des six pages dans les deux langues. Renvoie tous les textes, par langue. */
async function checkPages() {
  const all = { fr: "", en: "" };
  for (const locale of ["fr", "en"] as const) {
    const problems: string[] = [];
    for (const [page, texts] of Object.entries(await pages(locale))) {
      all[locale] += `\n${texts.join(" ")}`;
      for (const text of texts) {
        const jargon = findClientJargon(text);
        if (jargon) problems.push(`${locale} ${page} : « ${jargon} » dans « ${text} »`);
        if (/SECRET/.test(text)) problems.push(`${locale} ${page} : élément d'un autre client « ${text} »`);
        if (locale === "en" && /[àâçéèêëîïôûùœ«»]|\b(?:vous|réessayez|écran|erreur|tâche|média)\b/i.test(text)) {
          problems.push(`en ${page} : français « ${text} »`);
        }
      }
    }
    expect(problems).toEqual([]);
  }
  return all;
}

const LEAK = "SQLSTATE[42S02] layoutId 12 displayGroupId";
const PANNES: [string, MockControlCommand][] = [
  ["erreur 500, page HTML", { type: "http", path: "/api/*", status: 500, body: `<html>${LEAK}</html>` }],
  ["erreur 500, message technique", { type: "http", path: "/api/*", status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: LEAK } }) }],
  ["refus 422, message technique", { type: "http", path: "/api/*", status: 422, contentType: "application/json", body: JSON.stringify({ error: { message: LEAK } }) }],
  ["jeton refusé 401", { type: "http", path: "/api/*", status: 401, contentType: "application/json", body: JSON.stringify({ message: "invalid_token" }) }],
  ["connexion coupée", { type: "http", path: "/api/*", network: true }],
  ["réponse trop lente", { type: "http", path: "/api/*", delayMs: 400 }],
  ["réponse 200 illisible", { type: "http", path: "/api/*", status: 200, body: `<b>${LEAK}</b>` }],
];

describe("QA T39 — panne de Xibo : textes montrés au commerçant", () => {
  it.each(PANNES)("%s : six pages sans terme technique, en français et en anglais", async (_name, fault) => {
    await askEverything();
    mock.control(fault);
    await runAll();
    mock.clearFaults();
    const rows = await f.handle.db.select().from(jobs).where(ne(jobs.type, "prepare_screen"));
    expect([...new Set(rows.map((r) => r.type))].sort()).toEqual(
      ["delete_media", "publish", "screenshot", "sync_campaign", "sync_express", "upload_media"],
    );
    // La panne a vraiment touché les tâches (sinon le test ne prouverait rien).
    expect(rows.filter((r) => r.status === "failed").map((r) => r.type)).toEqual(
      expect.arrayContaining(["publish", "sync_campaign", "sync_express", "upload_media"]),
    );
    const all = await checkPages();
    expect(all.fr + all.en).not.toContain("SQLSTATE");
    // L'alerte dit où agir, dans les deux langues.
    expect(all.fr).toContain("Ouvrez la page « Campagnes » pour voir son état.");
    expect(all.en).toContain("Open the “Campaigns” page to see its status.");
    expect(all.fr).toContain("Ouvrez la page « Diffusion express » pour voir son état.");
    // … et le bouton annoncé existe sur la page « Campagnes ».
    expect(all.fr).toContain("Réessayer la mise à jour");
    expect(all.en).toContain("Retry the update");
  }, 60_000);

  it("jeton expiré pendant les tâches : renouvelé tout seul, aucun échec montré", async () => {
    await askEverything();
    mock.control({ type: "expireTokens" });
    await runAll();
    const rows = await f.handle.db.select().from(jobs).where(inArray(jobs.type, ["publish", "sync_campaign", "sync_express"]));
    expect(rows.filter((r) => r.status === "failed")).toEqual([]);
    const all = await checkPages();
    expect(all.fr).not.toContain("n'a pas pu être mise à jour");
  }, 60_000);

  it("erreurs brutes et anciens textes en base (tâches et alertes) : jamais montrés, texte lisible à la place", async () => {
    const { db } = f.handle;
    const raws = [
      "POST /api/library → 500 : SQLSTATE[42S02]",
      "TypeError: Cannot read properties of undefined (reading 'layoutId')",
      "Erreur interne : l'équipe Tevee a été alertée.",
      "La tâche a été interrompue plusieurs fois ; vérifier dans Xibo avant de la relancer.",
      // T102a : les mêmes textes écrits aujourd'hui par le worker (espace insécable).
      "Erreur interne\u00a0: l'équipe Tevee a été alertée.",
      "La tâche a été interrompue plusieurs fois\u00a0; vérifier dans Xibo avant de la relancer.",
      "Un média de cet écran appartient à un autre client.",
      "Fichier invalide.",
      "Aucun fichier reçu.",
      "",
      null,
    ];
    await askEverything();
    mock.control({ type: "http", path: "/api/*", status: 500 });
    await runAll();
    mock.clearFaults();
    for (const raw of raws) {
      await db.update(jobs).set({ status: "failed", error: raw, runAfter: null }).where(ne(jobs.type, "prepare_screen"));
      await db.update(alerts).set({ message: `L'écran « X » (Xibo) ne répond plus depuis 2026-10-25T00:30:00.000Z. ${raw}` });
      const all = await checkPages();
      if (raw) expect(all.fr + all.en, raw).not.toContain(raw);
    }
  }, 120_000);

  it("envoi en échec avec l'ancien texte MOV : texte actuel dans chaque langue, avec « Réessayer »", async () => {
    await askEverything();
    mock.control({ type: "http", path: "/api/*", status: 500 });
    await runAll();
    mock.clearFaults();
    await f.handle.db
      .update(jobs)
      .set({ error: "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez." })
      .where(eq(jobs.type, "upload_media"));
    const all = await checkPages();
    expect(all.fr).toContain("exportez votre vidéo en MP4, puis importez-la de nouveau.");
    expect(all.fr).not.toContain("exportez-la en MP4");
    expect(all.en).toContain("export your video as MP4, then upload it again.");
  }, 60_000);
});

describe("QA T39 — refus des formulaires : saisies vides, abîmées ou d'un autre client", () => {
  /** Toutes les phrases d'une réponse d'action (message, messages par champ, endroits). */
  const phrases = (value: unknown): string[] =>
    typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(phrases) : [];

  it("chaque action, avec des champs piégés : refus lisible dans les deux langues, jamais « invalide. » tout court ni le nom d'un autre client", async () => {
    const { db } = f.handle;
    const [otherScreen] = await db.select().from(screens).where(eq(screens.clientId, f.ids.B));
    const [otherMedia] = await db.select().from(media).where(eq(media.clientId, f.ids.B));
    const [item] = await db.insert(screenItems).values({ screenId, mediaId: readyMediaId, position: 0 }).returning();
    const campaignActions = await import("@/app/(client)/campagnes/actions");
    const express = await import("@/app/(client)/diffusion-express/actions");
    const library = await import("@/app/(client)/mediatheque/actions");
    const editor = await import("@/app/(client)/ecrans/[id]/actions");
    const capture = await import("@/app/(client)/ecrans/actions");
    const settings = await import("@/app/(client)/reglages/actions");
    const actions: Record<string, (p: never, d: FormData) => Promise<unknown>> = {
      enregistrerCampagne: campaignActions.enregistrerCampagne,
      mettreEnPause: campaignActions.mettreEnPause,
      reprendre: campaignActions.reprendre,
      dupliquer: campaignActions.dupliquer,
      supprimer: campaignActions.supprimer,
      lancerDiffusion: express.lancerDiffusion,
      annulerDiffusion: express.annulerDiffusion,
      supprimerMedia: library.supprimerMedia,
      reessayerEnvoi: library.reessayerEnvoi,
      ajouterMedia: editor.ajouterMedia,
      ajouterMediaDepose: editor.ajouterMediaDepose,
      modifierElement: editor.modifierElement,
      retirerElement: editor.retirerElement,
      reordonnerElements: editor.reordonnerElements,
      publierEcran: editor.publierEcran,
      rafraichirCapture: capture.rafraichirCapture,
      enregistrerRestaurant: settings.enregistrerRestaurant,
    };
    type Values = Record<string, string | string[]>;
    const ids = (screen: string, m: string): Values => ({
      screenId: screen, screenIds: [screen], mediaId: m, mediaIds: [m], campaignId: "", id: m, itemId: m, itemIds: [m], restaurantId: m,
    });
    const campaign: Values = { name: "Promo", nom: "Promo", frequency: "daily", mode: "replace", startDate: "2036-01-01", startTime: "10:00", endTime: "12:00", fin: "duree", dureeMinutes: "60" };
    const cases: Record<string, Values> = {
      "tout vide": {},
      "élément d'un autre client": { ...campaign, ...ids(otherScreen!.id, otherMedia!.id) },
      "identifiants abîmés": { ...campaign, ...ids("\u0000", "'; DROP TABLE"), campaignId: "../x" },
      "nom avec un caractère invisible": { ...campaign, ...ids(screenId, readyMediaId), name: "Promo\u200bete", nom: "Promo\u0007" },
      "dates et heures abîmées": { ...campaign, ...ids(screenId, readyMediaId), itemId: item!.id, startDate: "2036-02-31", endDate: "abc", startTime: "25:00", endTime: "zz", debut: "2036-02-31T10:00", fin: "hier", fermeture: "99:99", duree: "-1" },
      "heure sautée de mars": { ...campaign, ...ids(screenId, readyMediaId), itemId: item!.id, frequency: "once", startDate: "2036-03-30", endDate: "2036-03-30", startTime: "02:30", endTime: "04:00", debut: "2036-03-30T02:30", dateFin: "2036-03-30T02:30" },
      "jours hors semaine, durée énorme": { ...campaign, ...ids(screenId, readyMediaId), itemId: item!.id, frequency: "weekdays", weekdays: ["9"], duree: "999999999", dureeMinutes: "999999999" },
      "plage qui passe minuit": { ...campaign, ...ids(screenId, readyMediaId), startTime: "22:00", endTime: "01:00" },
      "campagne déjà finie": { ...campaign, ...ids(screenId, readyMediaId), frequency: "once", startDate: "2020-01-01", endDate: "2020-01-01" },
      "choix en double": { ...campaign, mediaIds: [readyMediaId, readyMediaId], screenIds: [screenId, screenId], mediaId: readyMediaId, screenId, itemIds: [item!.id, item!.id] },
    };
    const seen = { fr: new Set<string>(), en: new Set<string>() };
    for (const locale of ["fr", "en"] as const) {
      await db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
      state.headers = await f.login("a");
      const problems: string[] = [];
      for (const [caseName, values] of Object.entries(cases)) {
        for (const [name, action] of Object.entries(actions)) {
          const data = new FormData();
          data.set("espaceClientId", f.ids.A);
          for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) data.append(k, x);
          let answer: unknown;
          try {
            answer = await action({} as never, data);
          } catch (cause) {
            // Formulaire accepté puis redirection : rien à lire. Toute autre erreur = page d'erreur pour le commerçant.
            if (!String(cause).includes("redirect ")) problems.push(`${locale} ${name} (${caseName}) : erreur non prévue ${String(cause).slice(0, 200)}`);
            continue;
          }
          const { status, message, errors, places } = answer as Record<string, unknown>;
          if (status !== "error") continue;
          const texts = phrases([message, errors, places]);
          if (texts.length === 0) problems.push(`${locale} ${name} (${caseName}) : refus sans message`);
          for (const text of texts) {
            seen[locale].add(text);
            const jargon = findClientJargon(text);
            const where = `${locale} ${name} (${caseName}) : « ${text} »`;
            if (jargon) problems.push(`${where} — jargon « ${jargon} »`);
            if (/SECRET/.test(text)) problems.push(`${where} — nom d'un autre client`);
            if (/\binvalides?\s*\.?$|^invalid\b/i.test(text)) problems.push(`${where} — ne dit pas quoi faire`);
            if (locale === "en" && /[àâçéèêëîïôûùœ«»]/i.test(text)) problems.push(`${where} — français`);
            if (/\{\w+\}/.test(text)) problems.push(`${where} — paramètre non remplacé`);
          }
        }
      }
      expect(problems).toEqual([]);
    }
    // Les formulaires ont vraiment refusé : autant de phrases différentes dans les deux langues.
    expect(seen.fr.size).toBeGreaterThan(15);
    expect(seen.en.size).toBeGreaterThan(15);
  }, 120_000);
});

describe("QA T39 tour 2 — supprimer un média encore utilisé : refus immédiat et tâche en échec", () => {
  const OLD_END = "Retirez-le d'abord de ces endroits.";
  type Place = "screen" | "campaign" | "express";
  /**
   * Place le média sur un écran, dans une campagne ou dans une diffusion express déjà terminée.
   * T112 : décision de Mehdi du 2026-12-25 — la diffusion terminée n'est pas encore retirée de Xibo
   * (événement encore enregistré) : elle seule bloque désormais.
   */
  async function use(place: Place) {
    const { db } = f.handle;
    if (place === "screen") await db.insert(screenItems).values({ screenId, mediaId: readyMediaId, position: 0 });
    else if (place === "campaign") {
      await createCampaign(
        ctx,
        { name: "Promo 1", frequency: "daily", allDay: true, startDate: "2036-01-01", endDate: null, mode: "replace", mediaIds: [readyMediaId], screenIds: [screenId] },
        { data: createDataAccess(db) },
      );
    } else {
      await db.insert(expressBroadcasts).values({
        clientId: f.ids.A, mediaId: readyMediaId, status: "ended", xiboEventId: 987_654,
        startsAt: new Date("2026-11-27T17:00:00Z"), endsAt: new Date("2026-11-27T18:00:00Z"),
      });
    }
  }
  const CASES: [string, Place, { fr: string; en: string }][] = [
    ["sur un écran", "screen", { fr: "L'écran « Screen 1 »", en: "Screen “Screen 1”" }],
    ["dans une campagne", "campaign", { fr: "La campagne « Promo 1 »", en: "Campaign “Promo 1”" }],
    ["dans une diffusion express terminée", "express", { fr: "La diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)", en: "Express broadcast of Nov 27, 2026, 6:00 PM (finished, not yet removed from screens)" }],
  ];

  it.each(CASES)("%s : même règle partout, endroit nommé, aucun conseil impossible, média intact", async (_name, place, expected) => {
    const { db } = f.handle;
    await use(place);
    const { supprimerMedia } = await import("@/app/(client)/mediatheque/actions");
    // T112 : décision de Mehdi du 2026-12-25 (attendre la fin et le retrait, au lieu de « ne peut pas être supprimé »).
    const rules = {
      fr: ["Retirez-le d'abord des écrans et des campagnes", "attendez qu'elle soit terminée et retirée des écrans"],
      // T161 : une seule forme en anglais, « removed from screens » (comme le libellé des endroits).
      en: ["Remove it from the screens and campaigns first", "wait until it has finished and been removed from screens"],
    };

    // Refus immédiat, dans les deux langues.
    for (const locale of ["fr", "en"] as const) {
      await db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
      state.headers = await f.login("a");
      const data = new FormData();
      data.set("espaceClientId", f.ids.A);
      data.set("mediaId", readyMediaId);
      const answer = await supprimerMedia({} as never, data);
      if (answer.status !== "error") throw new Error(`refus attendu, reçu : ${answer.status}`);
      for (const part of rules[locale]) expect(answer.message).toContain(part);
      expect(answer.places?.map((p) => p.replace(/[\u00a0\u202f]/g, " "))).toEqual([expected[locale]]);
    }
    expect(await db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);

    // Utilisé entre la demande et la tâche : le worker refuse à son tour.
    await createDataAccess(db).jobs.create(ctx, { type: "delete_media", clientId: f.ids.A, payload: { mediaId: readyMediaId } });
    await runAll();
    const [job] = await db.select().from(jobs).where(eq(jobs.type, "delete_media"));
    expect(job!.status).toBe("failed");
    const all = await checkPages();
    for (const part of rules.fr) expect(all.fr).toContain(part);
    for (const part of rules.en) expect(all.en).toContain(part);
    expect(all.fr.replace(/[\u00a0\u202f]/g, " ").toLowerCase()).toContain(expected.fr.toLowerCase());
    expect(all.fr).not.toContain(OLD_END);

    // Ligne d'avant T39 : toujours reconnue (jamais le message « réessayez dans quelques minutes »).
    const place0 = job!.error!.slice(0, job!.error!.indexOf(". Retirez-le"));
    await db.update(jobs).set({ error: `${place0}. ${OLD_END}` }).where(eq(jobs.id, job!.id));
    const old = await checkPages();
    expect(old.fr).toContain(`${place0}.`);
    expect(old.fr).not.toContain("La suppression n'a pas pu se faire pour le moment");
    for (const part of rules.en) expect(old.en).toContain(part);

    // Rien n'a été supprimé, ni en base ni dans Xibo.
    const [row] = await db.select().from(media).where(eq(media.id, readyMediaId));
    expect(row!.deletingAt).toBeNull();
    expect(mock.state.media.has(row!.xiboMediaId!)).toBe(true);
  }, 60_000);

  it("le conseil marche : retiré de l'écran, le média se supprime vraiment", async () => {
    const { db } = f.handle;
    await use("screen");
    const { supprimerMedia } = await import("@/app/(client)/mediatheque/actions");
    await db.update(users).set({ locale: "fr" }).where(eq(users.id, f.ids.userA));
    state.headers = await f.login("a");
    const data = new FormData();
    data.set("espaceClientId", f.ids.A);
    data.set("mediaId", readyMediaId);
    expect((await supprimerMedia({} as never, data)).status).toBe("error");
    await db.delete(screenItems);
    expect((await supprimerMedia({} as never, data)).status).toBe("ok");
    await runAll();
    expect(await db.select().from(media).where(eq(media.id, readyMediaId))).toEqual([]);
  }, 60_000);
});
