// T16c1 — tests QA (cas limites) : pages et actions de l'équipe Tevee en
// anglais dans TOUS les états d'une fixture riche (préparations en cours, en
// attente, nouvel essai, remplacée, retrait ; chaque type d'alerte et d'écart ;
// revérifications de chaque issue ; client inactif, client vide ; journal de
// 1 234 lignes autour des changements d'heure) ; noms saisis avec caractères
// spéciaux jamais traduits ni réinterprétés ; pluriels 0/1/2/1 234 ; heures
// de Paris aux changements d'heure du 29 mars et du 25 octobre 2026 ; admin
// en anglais qui ouvre l'espace d'un client francophone puis revient ;
// isolation : un client (fr ou en) n'utilise aucune action admin.
// Aucun appel au serveur des écrans : les actions écrivent en base.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, notInArray } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageKey } from "@/i18n";
import type { AdminKey } from "@/i18n/admin";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
  campaignScreens,
  campaigns,
  clients,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  userRestaurants,
  users,
} from "@/server/db/schema";
// --- Fixture -------------------------------------------------------------------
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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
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

/** Jeudi 26 novembre 2026, 11:30 à Paris. */
const NOW = new Date("2026-11-26T10:30:00Z");
const HOUR = 3_600_000;
/** Nom saisi avec des caractères spéciaux (jamais traduit, jamais réinterprété). */
const ODD = "Café « L'Été » & $& {name} <b>x</b>";

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids: Record<string, string> = {};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16c1-qa-"));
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
  await db.delete(campaigns);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(media);
  await db.delete(screens);
  await db.delete(userRestaurants);
  await db.delete(restaurants);
  await db.delete(users).where(notInArray(users.id, [f.ids.admin, f.ids.userA, f.ids.userB]));
  await db.delete(clients).where(notInArray(clients.id, [f.ids.A, f.ids.B]));
  await db.update(clients).set({ active: true });
  await db.update(users).set({ limitedToRestaurants: false, locale: "fr", active: true });
  // Client inactif au nom spécial, sans ville, sans compte ni restaurant.
  ids.C = (await db.insert(clients).values({ name: ODD, city: null, active: false }).returning())[0]!.id;
  // Client actif sans rien (listes vides).
  ids.D = (await db.insert(clients).values({ name: "Vide", city: "Nantes" }).returning())[0]!.id;
  const resto = async (clientId: string, name: string, closingTime: string | null, openAllDay = false) =>
    (await db.insert(restaurants).values({ clientId, name, closingTime, openAllDay }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille", "01:30");
  ids.montmartre = await resto(f.ids.A, "Montmartre", "06:00");
  ids.minuit = await resto(f.ids.A, "Minuit", "00:00");
  ids.nuit = await resto(f.ids.A, "Nuit", null, true);
  ids.odd = await resto(f.ids.A, ODD, "23:59");
  ids.nation = await resto(f.ids.B, "Nation", null);
  // Compte limité d'un client à plusieurs restaurants.
  ids.limited = (
    await db
      .insert(users)
      .values({ email: "limite@comptoir.example.com", name: ODD, role: "client", clientId: f.ids.A, limitedToRestaurants: true })
      .returning()
  )[0]!.id;
  await db.insert(userRestaurants).values({ userId: ids.limited, restaurantId: ids.odd, clientId: f.ids.A });
  let n = 0;
  const screen = async (
    clientId: string | null,
    restaurantId: string | null,
    name: string,
    lastSeenAt: Date | null,
    extra: Partial<typeof screens.$inferInsert> = {},
  ) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId, name, xiboDisplayId: ++n, lastSeenAt, online: lastSeenAt !== null, mediaStatus: "up_to_date", ...extra })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", NOW);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", new Date(NOW.getTime() - 3 * HOUR));
  ids.oddScreen = await screen(f.ids.A, ids.odd, ODD, new Date(NOW.getTime() - 26 * HOUR), { mediaStatus: "downloading" });
  ids.never = await screen(f.ids.A, ids.bastille, "Jamais vu", null, { mediaStatus: null });
  ids.waitingScreen = await screen(f.ids.A, ids.bastille, "Attente", NOW, { mediaStatus: "out_of_date" });
  ids.retryScreen = await screen(f.ids.A, ids.bastille, "Nouvel essai", NOW);
  ids.pendingScreen = await screen(f.ids.A, ids.minuit, "Bientôt", NOW);
  ids.hall = await screen(null, null, "Hall 7", new Date(NOW.getTime() - 5 * 60_000));
  ids.released = await screen(null, null, "Rendu", new Date(NOW.getTime() - 40 * 24 * HOUR));
  ids.replaced = await screen(null, null, "Remplacé", new Date(NOW.getTime() + 10 * 60_000));
  ids.fourB = await screen(f.ids.B, ids.nation, "Four B", NOW);
  const job = async (values: Partial<typeof jobs.$inferInsert> & { clientId: string | null; screenId: string }) => {
    const { screenId, ...rest } = values;
    return (
      await db
        .insert(jobs)
        .values({ type: "prepare_screen", status: "succeeded", payload: { screenId }, createdByRole: "admin", ...rest })
        .returning()
    )[0]!.id;
  };
  const STEPS = [
    { key: "folder", label: "Dossier du client dans Xibo", status: "succeeded" as const },
    { key: "displayGroup", label: "Groupe d'écrans dédié", status: "succeeded" as const },
    { key: "playlist", label: "Playlist dédiée", status: "running" as const },
    { key: "layout", label: "Mise en page plein écran publiée", status: "pending" as const },
    { key: "mystere", label: "Étape inconnue écrite par le worker", status: "waiting" as const },
  ];
  await job({ clientId: f.ids.A, screenId: ids.vitrine, createdAt: new Date("2026-03-29T00:59:00Z"), finishedAt: new Date("2026-03-29T01:00:00Z") });
  await job({
    clientId: f.ids.A,
    screenId: ids.terrasse,
    status: "failed",
    attempts: 3,
    error: "Xibo a répondu 500 pendant la création de la playlist.",
    currentStep: "playlist",
    steps: STEPS.map((s) => (s.key === "playlist" ? { ...s, status: "failed" as const } : s)),
    createdAt: new Date("2026-10-25T00:30:00Z"),
    finishedAt: new Date("2026-10-25T01:30:00Z"),
  });
  await job({ clientId: f.ids.A, screenId: ids.oddScreen, status: "running", currentStep: "playlist", steps: STEPS, createdAt: new Date("2026-11-25T23:00:00Z") });
  await job({ clientId: f.ids.A, screenId: ids.waitingScreen, status: "waiting", error: "L'écran doit se connecter à Xibo.", steps: STEPS, createdAt: NOW });
  await job({ clientId: f.ids.A, screenId: ids.retryScreen, status: "pending", attempts: 1, error: "Délai dépassé", runAfter: new Date("2026-11-26T23:00:00Z"), createdAt: NOW });
  await job({ clientId: f.ids.A, screenId: ids.pendingScreen, status: "pending", createdAt: NOW });
  await job({ clientId: null, screenId: ids.released, status: "succeeded", createdAt: NOW, finishedAt: NOW });
  await job({
    clientId: null,
    screenId: ids.replaced,
    status: "failed",
    error: "Remplacée par une nouvelle attribution de l'écran.",
    steps: [{ key: "events", label: "Événements du client retirés", status: "skipped" as const }],
    createdAt: NOW,
  });
  // Alertes : chaque type (dont un inconnu), chaque cible, dates autour des changements d'heure et de minuit.
  let tick = 0;
  /** Instants tous différents à la milliseconde près (ordre d'affichage stable). */
  const at = (date: Date) => new Date(date.getTime() + ++tick);
  const alert = (values: Partial<typeof alerts.$inferInsert> & { type: string; message: string }) =>
    db.insert(alerts).values({ level: "warning", details: {}, ...values, createdAt: at(values.createdAt ?? NOW) });
  await alert({ clientId: f.ids.A, type: "screen_offline", level: "critical", message: "Display 2 offline", targetType: "screen", targetId: ids.terrasse, details: { screenId: ids.terrasse }, createdAt: new Date("2026-03-29T00:59:59Z"), notifiedAt: NOW });
  await alert({ clientId: f.ids.A, type: "job_failed", level: "critical", message: "Job publish failed: HTTP 500", targetType: "job", targetId: "job-1", details: { jobType: "publish", screenId: ids.oddScreen }, createdAt: new Date("2026-03-29T01:00:00Z") });
  await alert({ clientId: f.ids.A, type: "job_failed", message: "Job media failed", targetType: "job", targetId: "job-2", details: { jobType: "upload_media", mediaId: "m-1" }, createdAt: new Date("2026-10-25T00:30:00Z") });
  await alert({ clientId: f.ids.B, type: "screen_missing", message: "Display 4 deleted in Xibo", targetType: "screen", targetId: ids.fourB, createdAt: new Date("2026-10-25T01:30:00Z") });
  await alert({ clientId: null, type: "xibo_unreachable", level: "critical", message: "ECONNREFUSED", createdAt: new Date("2026-11-25T23:00:00Z") });
  await alert({ clientId: f.ids.A, type: "job_internal_error", message: "TypeError", targetType: "weird", targetId: "w-1", createdAt: new Date("2026-11-25T22:59:59Z") });
  await alert({ clientId: f.ids.A, type: "type_inconnu", level: "info", message: "???", createdAt: NOW });
  const drift = (screenId: string, details: Record<string, unknown>, createdAt: Date, level: "warning" | "critical" = "warning") =>
    alert({ clientId: f.ids.A, type: "reconcile_drift", level, adminOnly: true, message: `drift ${String(details.kind)}`, targetType: "reconcile", targetId: `${screenId}:${String(details.kind)}`, details: { screenId, ...details }, createdAt });
  await drift(ids.vitrine, { kind: "display_group_missing" }, new Date("2026-03-29T01:30:00Z"), "critical");
  await drift(ids.vitrine, { kind: "widget_missing", mediaName: ODD, missing: 1, expectedCount: 2 }, new Date("2026-10-25T00:30:00Z"));
  await drift(ids.terrasse, { kind: "widget_missing", mediaName: "Seul", missing: 1, expectedCount: 1 }, new Date("2026-10-25T00:31:00Z"));
  await drift(ids.terrasse, { kind: "campaign_event_missing", campaignName: "Soldes {when}" }, new Date("2026-10-25T01:30:00Z"));
  await drift(ids.terrasse, { kind: "express_event_missing" }, new Date("2026-11-25T23:00:00Z"));
  await drift(ids.terrasse, { kind: "orphan_event" }, NOW);
  await drift(ids.terrasse, { kind: "inconnu" }, NOW);
  await drift(ids.oddScreen, { kind: "playlist_missing" }, NOW);
  await drift(ids.oddScreen, { kind: "layout_missing" }, NOW);
  await drift(ids.oddScreen, { kind: "always_event_missing" }, NOW);
  await drift(ids.oddScreen, { kind: "display_not_in_group" }, NOW);
  await drift(ids.oddScreen, { kind: "widget_extra" }, NOW);
  // Revérifications : chaque issue.
  const check = (
    screenId: string,
    status: "pending" | "running" | "succeeded" | "failed" | "waiting",
    { payload = {}, ...extra }: Partial<typeof jobs.$inferInsert> = {},
  ) =>
    db.insert(jobs).values({ type: "reconcile", clientId: f.ids.A, status, createdByRole: "admin", ...extra, payload: { screenId, ...(payload as object) } });
  await check(ids.vitrine, "succeeded", { payload: { result: { outcome: "checked", drifts: 3, partial: true } }, finishedAt: new Date("2026-11-25T22:59:00Z") });
  await check(ids.terrasse, "failed", { error: "Vérification impossible : délai dépassé", finishedAt: NOW });
  await check(ids.oddScreen, "succeeded", { payload: { result: { outcome: "checked", drifts: 1234 } }, finishedAt: new Date("2026-11-18T13:32:00Z") });
  await check(ids.waitingScreen, "succeeded", { payload: { result: { outcome: "checked", drifts: 0 } }, finishedAt: new Date(NOW.getTime() - 60_000) });
  await check(ids.retryScreen, "succeeded", { payload: { result: { outcome: "busy" } }, finishedAt: NOW });
  await check(ids.pendingScreen, "succeeded", { payload: { result: { outcome: "not_ready" } }, finishedAt: NOW });
  await check(ids.never, "running");
  await check(ids.fourB, "succeeded", { payload: { result: { outcome: "checked", drifts: 0, partial: true } }, finishedAt: NOW });
  // Média bloqué en suppression.
  ids.blocked = (
    await db
      .insert(media)
      .values({ clientId: f.ids.A, name: ODD, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 77, deletingAt: new Date("2026-11-25T10:00:00Z") })
      .returning()
  )[0]!.id;
  // Journal : 1 234 lignes (pluriel, pagination), dates autour des changements d'heure.
  const base = new Date("2026-10-25T00:00:00Z").getTime();
  const rows = Array.from({ length: 1234 }, (_, i) => ({
    actorUserId: i % 3 === 0 ? f.ids.admin : f.ids.userA,
    actingAsClientId: i % 3 === 0 && i % 2 === 0 ? f.ids.A : null,
    clientId: i % 5 === 0 ? null : f.ids.A,
    action: ["space.open", "screen.assign", "restaurant.closing_time", "restaurant.open_all_day", "media.delete_cancelled", "action.inconnue"][i % 6]!,
    targetType: "screen",
    targetId: `cible-${i}`,
    createdAt: new Date(base + i * 7 * 60_000),
  }));
  for (let i = 0; i < rows.length; i += 200) await db.insert(auditLog).values(rows.slice(i, i + 200));
});

async function as(who: "admin" | "a" | "b") {
  ipCounter += 1;
  state.headers = await f.login(who, `203.0.113.${ipCounter % 250}`);
}
async function setLocale(userId: string, locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
}
async function adminIn(locale: "fr" | "en") {
  await setLocale(f.ids.admin, locale);
  await as("admin");
}

const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
async function renderRaw(load: () => Promise<ReactElement> | ReactElement): Promise<string> {
  try {
    return renderToStaticMarkup(await load());
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/** Texte visible + attributs lus, identifiants remplacés par leur nom de fixture. */
function visible(html: string): string {
  const attrs = [...html.matchAll(/ (?:aria-label|placeholder|title|alt)="([^"]*)"/g)].map((m) => `[${m[1]}]`);
  let text = [
    html
      .replace(/<\/?(time|a|strong|span|code)\b[^>]*>/g, "")
      .replace(/<[^>]+>/g, " "),
    ...attrs,
  ]
    .join(" ")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ");
  text = decode(text);
  for (const [name, id] of Object.entries(ids)) if (id) text = text.split(id).join(`<${name}>`);
  for (const [name, id] of Object.entries(f.ids)) text = text.split(id).join(`<${name}>`);
  return text.trim();
}

type Search = Record<string, string>;
const page = (load: () => Promise<{ default: (props: never) => Promise<ReactElement> }>, params: Search = {}, searchParams: Search = {}) =>
  renderRaw(async () =>
    (await load()).default({ params: Promise.resolve(params), searchParams: Promise.resolve(searchParams) } as never),
  );
const overviewPage = (sp: Search = {}) => page(() => import("@/app/admin/page"), {}, sp);
const clientsPage = (sp: Search = {}) => page(() => import("@/app/admin/clients/page"), {}, sp);
const clientPage = (id: string, sp: Search = {}) => page(() => import("@/app/admin/clients/[id]/page"), { id }, sp);
const screenPage = (id: string, sp: Search = {}) => page(() => import("@/app/admin/ecrans/[id]/page"), { id }, sp);
const driftsPage = () => page(() => import("@/app/admin/ecarts/page"));
const journalPage = (sp: Search = {}) => page(() => import("@/app/admin/journal/page"), {}, sp);

function form(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}
const idle = { status: "idle" as const };
const idleRestaurant = { status: "idle" as const, message: null };

/** Toutes les pages admin, dans tous les états de la fixture. */
async function allPages(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  out.overview = await overviewPage();
  for (const type of ["screen_offline", "job_failed", "screen_missing", "xibo_unreachable", "reconcile_drift"]) {
    out[`overview?type=${type}`] = await overviewPage({ type });
  }
  for (const erreur of ["client-introuvable", "autre-onglet", "media-introuvable", "suppression-active", "alerte-introuvable", "zzz"]) {
    out[`overview?erreur=${erreur}`] = await overviewPage({ erreur });
  }
  out["overview?alerte"] = await overviewPage({ alerte: "traitee" });
  out["overview?media"] = await overviewPage({ media: "debloque" });
  out["overview?q=odd"] = await overviewPage({ q: ODD });
  out["overview?q=ete"] = await overviewPage({ q: "ete" });
  out["overview?q=none"] = await overviewPage({ q: "{name} $&" });
  out.clients = await clientsPage();
  out["clients?erreur"] = await clientsPage({ erreur: "refuse" });
  for (const c of ["A", "B"] as const) out[`client ${c}`] = await clientPage(f.ids[c]);
  out["client C"] = await clientPage(ids.C!);
  out["client D"] = await clientPage(ids.D!);
  for (const q of ["client=cree", "client=desactive", "client=reactive", "utilisateur=desactive", "utilisateur=reactive", "erreur=utilisateur-introuvable", "erreur=refuse"]) {
    const [k, v] = q.split("=") as [string, string];
    out[`client A?${q}`] = await clientPage(f.ids.A, { [k]: v });
  }
  out["client inconnu"] = await clientPage("inconnu");
  for (const s of ["vitrine", "terrasse", "oddScreen", "never", "waitingScreen", "retryScreen", "pendingScreen", "hall", "released", "replaced", "fourB"]) {
    out[`screen ${s}`] = await screenPage(ids[s]!);
  }
  for (const demande of ["attribution", "retrait", "relance"]) out[`screen odd?${demande}`] = await screenPage(ids.oddScreen!, { demande });
  out["screen inconnu"] = await screenPage("inconnu");
  out.drifts = await driftsPage();
  out.journal = await journalPage();
  out["journal p25"] = await journalPage({ page: "25" });
  out["journal p999"] = await journalPage({ page: "999" });
  out["journal action"] = await journalPage({ action: "restaurant.open_all_day" });
  out["journal inconnue"] = await journalPage({ action: "action.inconnue" });
  out["journal vide"] = await journalPage({ action: "client.delete" });
  out["journal client D"] = await journalPage({ client: ids.D! });
  out["journal client bad"] = await journalPage({ client: "%%%" });
  return out;
}


// --- Outils d'assertion ------------------------------------------------------------

/**
 * Données brutes jamais traduites : noms saisis, comptes de la fixture, et
 * erreurs écrites par le worker affichées dans le « Détail technique ».
 */
const RAW = [
  ODD,
  "Gérant A",
  "Gérant B",
  "Bientôt",
  "Remplacé",
  "Jamais vu",
  "Français",
  "Xibo a répondu 500 pendant la création de la playlist.",
  "L'écran doit se connecter à Xibo.",
  "Délai dépassé",
  "Remplacée par une nouvelle attribution de l'écran.",
].sort((x, y) => y.length - x.length); // les plus longs d'abord (« Remplacée par… » avant « Remplacé »)

/** Aucun morceau (≥ 4 caractères) d'un texte français des dictionnaires montrés à l'équipe Tevee. */
function expectNoFrenchPieces(name: string, page: string) {
  let rest = page;
  for (const raw of RAW) rest = rest.split(raw).join(" ");
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const text = normalizeSpaces(rest);
  const pairs: [string, string, string][] = [
    ...(Object.keys(adminFr) as AdminKey[]).map((k): [string, string, string] => [k, adminFr[k], adminEn[k]]),
    ...(Object.keys(fr) as MessageKey[])
      .filter((k) => /^(nav|shell|language|restaurantForm|duration|lastContact|captureTime|error)\./.test(k))
      .map((k): [string, string, string] => [k, fr[k], en[k]]),
  ];
  for (const [key, french, english] of pairs) {
    if (french === english) continue;
    for (const piece of french.split(/\{\w+\}/)) {
      const trimmed = piece.trim();
      if (trimmed.length < 4 || english.includes(trimmed)) continue;
      const p = normalizeSpaces(trimmed);
      expect(text, `${name} : texte français « ${p} » (${key})`).not.toContain(p);
    }
  }
}
function frenchLetters(text: string): string[] {
  let rest = text;
  for (const raw of RAW) rest = rest.split(raw).join("");
  return rest.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}

// --- Pages ------------------------------------------------------------------------

describe("T16c1 QA : admin en anglais, toutes les pages dans tous les états", () => {
  it("aucun texte français (hors noms saisis et erreurs brutes du worker dans le détail technique)", async () => {
    await adminIn("en");
    const pages = await allPages();
    expect(Object.keys(pages).length).toBeGreaterThan(50);
    for (const [name, html] of Object.entries(pages)) {
      if (name.endsWith("inconnu")) {
        expect(html, name).toBe("404");
        continue;
      }
      expect(html.startsWith("→"), `${name} : rendue`).toBe(false);
      const text = visible(html);
      expectNoFrenchPieces(name, text);
      expect(frenchLetters(text), `${name} : lettres françaises`).toEqual([]);
      expect(text, name).not.toMatch(/\b(Écran|Aucun|Aucune|heure de Paris|Gérer|Ouvrir|Retirer|Désactiver|Réessayer|Vérification|Tâche|Revérifié)\b/);
    }
  }, 120_000);

  it("listes vides : client sans compte, sans restaurant, sans écran ; journal vide ; filtre sans alerte", async () => {
    await adminIn("en");
    const empty = visible(await clientPage(ids.D!));
    expect(empty).toContain("Users (0)");
    expect(empty).toContain("No users for this client.");
    expect(empty).toContain("Restaurants (0)");
    expect(empty).toContain("Screens (0)");
    expect(empty).toContain("No screens.");
    expect(visible(await journalPage({ action: "client.delete" }))).toContain("No entries.");
    // Client inactif au nom spécial : nom affiché tel quel, état en anglais.
    const inactive = visible(await clientPage(ids.C!));
    expect(inactive).toContain(ODD);
    expect(inactive).toContain("Deactivated client");
    expect(inactive).toContain("Reactivate client");
  });

  it("pluriels et nombres 0 / 1 / 2 / 1 234 : anglais formaté, français au nombre brut (comme avant)", async () => {
    await adminIn("en");
    const clientsEn = visible(await clientsPage());
    expect(clientsEn).toContain("Lyon · 1 active user · 1 screen");
    expect(clientsEn).toContain("Paris · 2 active users · 7 screens");
    expect(clientsEn).toContain("Nantes · 0 active users · 0 screens");
    expect(visible(await journalPage())).toContain("1,234 entries · page 1 of 25");
    expect(visible(await journalPage({ page: "25" }))).toContain("1,234 entries · page 25 of 25");
    const driftsEn = visible(await driftsPage());
    expect(driftsEn).toContain("Checked again on Nov 18 at 2:32 PM: 1,234 differences still there.");
    expect(driftsEn).toContain("3 differences still there.");

    await adminIn("fr");
    const clientsFr = visible(await clientsPage());
    expect(clientsFr).toContain("Lyon · 1 utilisateur actif · 1 écran");
    expect(clientsFr).toContain("Paris · 2 utilisateurs actifs · 7 écrans");
    expect(clientsFr).toContain("Nantes · 0 utilisateur actif · 0 écran");
    expect(visible(await journalPage())).toContain("1234 lignes · page 1 sur 25");
    expect(visible(await driftsPage())).toContain("Revérifié le 18 nov. à 14:32 : 1234 écarts toujours présents.");
  });

  it("heures de Paris aux changements d'heure (29 mars, 25 octobre 2026) et autour de minuit, dans chaque langue", async () => {
    await adminIn("en");
    const en = await overviewPage();
    const enText = visible(en);
    // 29 mars : 01:59 (hiver) puis 03:00 (été), l'heure 02:xx n'existe pas.
    expect(enText).toContain("Opened Mar 29, 2026, 1:59 AM (Paris time)");
    expect(enText).toContain("Opened Mar 29, 2026, 3:00 AM (Paris time)");
    expect(enText).not.toMatch(/Mar 29, 2026, 2:\d\d AM/);
    // 25 octobre : 02:30 deux fois (été puis hiver : deux alertes de chaque côté), instants exacts distincts.
    // T44 : été ou hiver précisé pendant l'heure qui existe deux fois.
    expect(enText.match(/Opened Oct 25, 2026, 2:30 AM \(summer time, Paris time\)/g)).toHaveLength(2);
    expect(enText.match(/Opened Oct 25, 2026, 2:30 AM \(winter time, Paris time\)/g)).toHaveLength(2);
    expect(enText.match(/Opened Oct 25, 2026, 2:30 AM/g)).toHaveLength(4);
    expect(en.match(/dateTime="2026-10-25T00:30:00\.\d{3}Z"/g)).toHaveLength(2);
    expect(en.match(/dateTime="2026-10-25T01:30:00\.\d{3}Z"/g)).toHaveLength(2);
    // Minuit : 12:00 AM le 26, 11:59 PM la veille.
    expect(enText).toContain("Opened Nov 26, 2026, 12:00 AM (Paris time)");
    expect(enText).toContain("Opened Nov 25, 2026, 11:59 PM (Paris time)");
    // Préparation créée/terminée de part et d'autre du changement d'heure d'octobre.
    const terrasse = visible(await screenPage(ids.terrasse!));
    expect(terrasse).toContain("Created Oct 25, 2026, 2:30 AM (summer time, Paris time)");
    expect(terrasse).toContain("Finished Oct 25, 2026, 2:30 AM (winter time, Paris time)");
    // Nouvel essai prévu à minuit.
    expect(visible(await screenPage(ids.retryScreen!))).toContain("next attempt planned for Nov 27, 2026, 12:00 AM (Paris time)");
    // Journal (secondes, plus récent d'abord) : la nuit du 25 octobre, 02:03 (heure d'hiver, 01:03 UTC)
    // est APRÈS 02:56 (heure d'été, 00:56 UTC) : listé avant ; 18 lignes entre 02:00 et 02:59.
    const journal = visible(await journalPage({ page: "25" }));
    expect(journal.match(/Oct 25, 2026, 2:\d\d:00 AM/g)).toHaveLength(18);
    expect(journal.indexOf("Oct 25, 2026, 2:03:00 AM")).toBeGreaterThan(-1);
    expect(journal.indexOf("Oct 25, 2026, 2:03:00 AM")).toBeLessThan(journal.indexOf("Oct 25, 2026, 2:56:00 AM"));

    await adminIn("fr");
    const frText = visible(await overviewPage());
    expect(frText).toContain("Ouverte le 29/03/2026 01:59 (heure de Paris)");
    expect(frText).toContain("Ouverte le 29/03/2026 03:00 (heure de Paris)");
    expect(frText.match(/Ouverte le 25\/10\/2026 02:30 \(heure d'été, heure de Paris\)/g)).toHaveLength(2);
    expect(frText.match(/Ouverte le 25\/10\/2026 02:30 \(heure d'hiver, heure de Paris\)/g)).toHaveLength(2);
    expect(frText.match(/Ouverte le 25\/10\/2026 02:30/g)).toHaveLength(4);
    expect(frText).toContain("Ouverte le 26/11/2026 00:00 (heure de Paris)");
    expect(frText).toContain("Ouverte le 25/11/2026 23:59 (heure de Paris)");
    const journalFr = visible(await journalPage({ page: "25" }));
    expect(journalFr.match(/25\/10\/2026 02:\d\d:00/g)).toHaveLength(18);
    expect(journalFr.indexOf("25/10/2026 02:03:00")).toBeGreaterThan(-1);
    expect(journalFr.indexOf("25/10/2026 02:03:00")).toBeLessThan(journalFr.indexOf("25/10/2026 02:56:00"));
  });
});

// --- Noms saisis -----------------------------------------------------------------------

describe("T16c1 QA : noms saisis avec caractères spéciaux (jamais traduits, jamais réinterprétés)", () => {
  it("réponses des actions en anglais et en français : nom tel quel, sans `$&` ni `{name}` remplacés", async () => {
    const a = await import("./gestion-actions");
    await adminIn("en");
    expect(await a.creerRestaurant(idleRestaurant, form({ clientId: f.ids.B, nom: ODD }))).toEqual({
      status: "ok",
      message: `Restaurant “${ODD}” added.`,
    });
    expect(
      await a.reglerRestaurantsUtilisateur(
        idleRestaurant,
        form({ clientId: f.ids.A, userId: ids.limited!, acces: "limite", restaurantIds: [ids.odd!] }),
      ),
    ).toEqual({ status: "ok", message: `Access for ${ODD} saved: limited to ${ODD}.` });
    expect(await a.changerRestaurantEcran(idleRestaurant, form({ screenId: ids.oddScreen!, restaurantId: ids.odd! }))).toEqual({
      status: "ok",
      message: `Screen “${ODD}” moved to “${ODD}”.`,
    });
    const created = await a.creerUtilisateur(
      idle,
      form({ clientId: f.ids.A, nom: ODD, email: "odd@example.com", acces: "limite", restaurantIds: [ids.odd!, ids.bastille!] }),
    );
    expect(created).toMatchObject({ status: "created", name: ODD, access: `Limited to: Bastille, ${ODD}` });

    await adminIn("fr");
    expect(await a.modifierRestaurant(idleRestaurant, form({ restaurantId: ids.odd!, nom: ODD, fermeture: "23:59" }))).toEqual({
      status: "ok",
      message: `Restaurant « ${ODD} » enregistré.`,
    });
    expect(
      await a.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.A, userId: ids.limited!, acces: "tous" })),
    ).toEqual({ status: "ok", message: `Accès de ${ODD} enregistré\u00a0: tous les restaurants.` });
  });

  it("pages : nom dans les écarts, les alertes et la fiche, échappé dans le HTML", async () => {
    await adminIn("en");
    const drifts = await driftsPage();
    const text = visible(drifts);
    expect(text).toContain(`The published file “${ODD}” is missing from the playlist (1 of 2).`);
    expect(text).toContain("The published file “Seul” is missing from the playlist.");
    expect(text).toContain("The campaign “Soldes {when}” is active but its slot on the screen is missing from the schedule.");
    const overview = await overviewPage();
    expect(visible(overview)).toContain(`Task “Publishing to a screen” job-1 · screen “${ODD}”`);
    expect(visible(overview)).toContain("Task “Sending a file” job-2 · file m-1");
    for (const html of [drifts, overview, await clientPage(f.ids.A), await screenPage(ids.oddScreen!)]) {
      expect(html).not.toContain("<b>x</b>");
      expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    }
  });
});

// --- Refus de chaque action -----------------------------------------------------------------

describe("T16c1 QA : refus des actions admin en anglais (cas en plus de ceux du développeur), français d'avant", () => {
  const err = (message: string) => ({ status: "error", message });
  /** [nom, action, message anglais attendu, message français d'avant T16c1 (relevé sur d7dd8c2)]. */
  type Case = [string, (a: typeof import("./gestion-actions")) => Promise<unknown>, string, string];
  const assign = (a: typeof import("./gestion-actions"), values: Record<string, string>) =>
    a.attribuerEcran(idle, form({ screenId: ids.hall!, attenduClientId: "", attenduTacheId: "", nom: "Hall", ...values }));
  const cases: Case[] = [
    ["ville : caractère de contrôle", (a) => a.creerClient(idle, form({ nom: "ok", ville: "v\u0001" })), adminEn["admin.error.cityInvalid"], "La ville contient un caractère invisible non accepté\u00a0: effacez la ville, puis tapez-la à nouveau."],
    ["compte : nom vide", (a) => a.creerUtilisateur(idle, form({ clientId: f.ids.A, nom: "", email: "n1@example.com" })), "The name must be between 1 and 100 characters long.", "Le nom doit faire entre 1 et 100 caractères."],
    ["compte : nom avec caractère de contrôle", (a) => a.creerUtilisateur(idle, form({ clientId: f.ids.A, nom: "a\u0007", email: "n2@example.com" })), adminEn["admin.error.userNameInvalid"], "Le nom contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
    ["compte : client inconnu", (a) => a.creerUtilisateur(idle, form({ clientId: "inconnu", nom: "N", email: "n6@example.com" })), adminEn["admin.action.clientNotFound"], "Ce client est introuvable ou désactivé. Rechargez la page."],
    ["compte : restaurant d'un autre client", (a) => a.creerUtilisateur(idle, form({ clientId: f.ids.A, nom: "N", email: "n7@example.com", acces: "limite", restaurantIds: [ids.nation!] })), adminEn["admin.action.restaurantNotFound"], "Ce restaurant est introuvable. Rechargez la page."],
    ["attribuer : client inconnu", (a) => assign(a, { clientId: "inconnu" }), adminEn["admin.action.clientNotFound"], "Ce client est introuvable ou désactivé. Rechargez la page."],
    ["attribuer : restaurant à choisir", (a) => assign(a, { clientId: f.ids.A }), adminEn["admin.error.chooseRestaurant"], "Choisissez un restaurant."],
    ["attribuer : client sans restaurant", (a) => assign(a, { clientId: ids.D! }), adminEn["admin.error.noRestaurantYet"], "Ce client n'a pas encore de restaurant\u00a0: créez-en un d'abord."],
    ["attribuer : nom vide", (a) => assign(a, { clientId: `${f.ids.A}:${ids.bastille}`, nom: "  " }), "The screen name must be between 1 and 100 characters long.", "Le nom de l'écran doit faire entre 1 et 100 caractères."],
    ["attribuer : nom avec caractère de contrôle", (a) => assign(a, { clientId: `${f.ids.A}:${ids.bastille}`, nom: "a\u0007" }), adminEn["admin.error.screenNameInvalid"], "Le nom de l'écran contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
    ["attribuer : restaurant d'un autre client", (a) => assign(a, { clientId: `${f.ids.A}:${ids.nation}` }), adminEn["admin.action.restaurantNotFound"], "Ce restaurant est introuvable. Rechargez la page."],
    ["retirer : écran déjà retiré (formulaire périmé)", (a) => a.retirerEcran(idle, form({ screenId: ids.released!, attenduClientId: "", attenduTacheId: "" })), adminEn["admin.error.screenChanged"], "Cet écran a changé entre-temps (attribué, retiré ou relancé par ailleurs)\u00a0: rechargez la page."],
    ["retirer : écran inconnu", (a) => a.retirerEcran(idle, form({ screenId: "inconnu" })), adminEn["admin.action.screenNotFound"], "Cet écran est introuvable. Rechargez la page."],
    ["restaurant : nom vide", (a) => a.creerRestaurant(idleRestaurant, form({ clientId: f.ids.A, nom: "" })), en["error.restaurant.nameLength"].replace("{max}", "100"), "Le nom du restaurant doit faire entre 1 et 100 caractères."],
    ["restaurant : client inconnu", (a) => a.creerRestaurant(idleRestaurant, form({ clientId: "inconnu", nom: "Y" })), adminEn["admin.action.clientNotFound"], "Ce client est introuvable ou désactivé. Rechargez la page."],
    ["restaurant : heure invalide", (a) => a.modifierRestaurant(idleRestaurant, form({ restaurantId: ids.bastille!, nom: "Bastille", fermeture: "25:00" })), en["error.restaurant.closingTimeInvalid"], "Indiquez une heure au format HH:MM (ex. 22:30)."],
    ["changer de restaurant : restaurant d'un autre client", (a) => a.changerRestaurantEcran(idleRestaurant, form({ screenId: ids.vitrine!, restaurantId: ids.nation! })), adminEn["admin.action.restaurantNotFound"], "Ce restaurant est introuvable. Rechargez la page."],
    ["changer de restaurant : écran inconnu", (a) => a.changerRestaurantEcran(idleRestaurant, form({ screenId: "inconnu", restaurantId: ids.bastille! })), adminEn["admin.action.screenNotFound"], "Cet écran est introuvable. Rechargez la page."],
    ["accès : choix invalide", (a) => a.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.A, userId: ids.limited!, acces: "x" })), adminEn["admin.action.chooseAccess"], "Choisissez l'accès du compte."],
    ["accès : limité sans restaurant", (a) => a.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.A, userId: ids.limited!, acces: "limite" })), adminEn["admin.error.checkRestaurant"], "Cochez au moins un restaurant."],
  ];

  it("retirer un écran encore utilisé par une campagne de son client : refus en anglais, français d'avant", async () => {
    const { db } = f.handle;
    const [campaign] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Soldes", frequency: "once", allDay: true, startDate: "2026-11-26", mode: "rotation" })
      .returning();
    await db.insert(campaignScreens).values({ campaignId: campaign!.id, screenId: ids.vitrine! });
    const [latest] = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.type, "prepare_screen")).orderBy(jobs.createdAt);
    const a = await import("./gestion-actions");
    const remove = () =>
      a.retirerEcran(idle, form({ screenId: ids.vitrine!, attenduClientId: f.ids.A, attenduTacheId: latest!.id }));
    // T108a : le refus nomme la campagne, avec un lien vers la fiche de son client.
    const href = `/admin/clients/${encodeURIComponent(f.ids.A)}`;
    await adminIn("en");
    expect(await remove()).toEqual({
      ...err(adminEn["admin.error.screenInCampaigns"].replace("{names}", "Soldes")),
      links: [{ id: campaign!.id, href, label: "Client page for the campaign “Soldes”" }],
    });
    await adminIn("fr");
    expect(await remove()).toEqual({
      ...err(
        "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Soldes. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.",
      ),
      links: [{ id: campaign!.id, href, label: "Fiche du client de la campagne «\u00a0Soldes\u00a0»" }],
    });
  });

  it("chaque refus : anglais sans français ; même scénario en français = texte d'avant T16c1", async () => {
    const a = await import("./gestion-actions");
    for (const [name, run, english, french] of cases) {
      await adminIn("en");
      const r = (await run(a)) as { status: string; message: string };
      expect({ status: r.status, message: r.message }, `${name} (en)`).toEqual(err(english));
      expect(frenchLetters(r.message), `${name} (en)`).toEqual([]);
      await adminIn("fr");
      const rf = (await run(a)) as { status: string; message: string };
      expect({ status: rf.status, message: rf.message }, `${name} (fr)`).toEqual(err(french));
    }
  }, 60_000);
});

// --- Parcours ---------------------------------------------------------------------

describe("T16c1 QA : parcours admin en anglais ↔ espace d'un client francophone", () => {
  async function localeOf(userId: string) {
    return (await f.handle.db.select({ locale: users.locale }).from(users).where(eq(users.id, userId)))[0]!.locale;
  }

  it("ouvre l'espace (dans SA langue), revient : pages admin en anglais, client toujours en français, journal en anglais", async () => {
    await adminIn("en");
    await setLocale(f.ids.userA, "fr");
    const { ouvrirEspace } = await import("./actions");
    await expect(ouvrirEspace(form({ clientId: f.ids.A }))).rejects.toMatchObject({ url: "/ecrans" });
    // Dans l'espace : bandeau dans la langue de l'admin ; pages admin fermées.
    const space = await page(() => import("@/app/(client)/ecrans/page"));
    expect(visible(space)).toContain("You are in the space of Le Comptoir");
    expect(visible(space)).toContain("Leave");
    expect(await overviewPage()).toBe("→ /ecrans");
    expect(await clientPage(f.ids.A)).toBe("→ /ecrans");
    // Retour.
    const { quitterEspace } = await import("@/app/actions");
    await expect(quitterEspace(form({ espaceClientId: f.ids.A }))).rejects.toMatchObject({ url: "/admin" });
    const back = visible(await overviewPage());
    expect(back).toContain("Overview");
    expect(back).not.toContain("Vue d'ensemble");
    expect(await localeOf(f.ids.admin)).toBe("en");
    expect(await localeOf(f.ids.userA)).toBe("fr");
    const journal = visible(await journalPage({ client: f.ids.A, action: "space.close" }));
    expect(journal).toContain("Left a client's space");
    expect(visible(await journalPage({ client: f.ids.A, action: "space.open" }))).toContain("Opened a client's space");
  });

  it("change sa langue depuis l'espace d'un client : seule la langue de l'admin change, retour à l'admin en français", async () => {
    await adminIn("en");
    await setLocale(f.ids.userA, "en");
    const { ouvrirEspace } = await import("./actions");
    await expect(ouvrirEspace(form({ clientId: f.ids.A }))).rejects.toMatchObject({ url: "/ecrans" });
    const { changerLangue } = await import("@/app/(client)/reglages/actions");
    await changerLangue(form({ langue: "fr", userId: f.ids.userA, clientId: f.ids.A }));
    expect(await localeOf(f.ids.admin)).toBe("fr");
    expect(await localeOf(f.ids.userA)).toBe("en");
    const { quitterEspace } = await import("@/app/actions");
    await expect(quitterEspace(form({ espaceClientId: f.ids.A }))).rejects.toMatchObject({ url: "/admin" });
    expect(visible(await overviewPage())).toContain("Vue d'ensemble");
  });

  it("choix de la langue : valeur inconnue ou mal écrite ignorée ; un client ne change que SA langue, même avec un identifiant forgé", async () => {
    await adminIn("en");
    const { changerLangue } = await import("@/app/(client)/reglages/actions");
    for (const langue of ["EN", "de", "", "fr-FR", "en "]) await changerLangue(form({ langue }));
    expect(await localeOf(f.ids.admin)).toBe("en");
    await setLocale(f.ids.userA, "fr");
    await as("a");
    await changerLangue(form({ langue: "en", userId: f.ids.admin, clientId: f.ids.B }));
    expect(await localeOf(f.ids.userA)).toBe("en");
    expect(await localeOf(f.ids.admin)).toBe("en");
    expect(await localeOf(f.ids.userB)).toBe("fr");
    await as("b");
    await changerLangue(form({ langue: "en", userId: f.ids.admin }));
    await adminIn("fr");
    expect(await localeOf(f.ids.userB)).toBe("en");
    expect(visible(await overviewPage())).toContain("Vue d'ensemble");
  });
});

// --- Isolation --------------------------------------------------------------------

describe("T16c1 QA : un client (fr ou en) et un admin dans un espace n'utilisent aucune action admin", () => {
  async function snapshot() {
    const { db } = f.handle;
    return {
      clients: await db.select().from(clients).orderBy(clients.id),
      restaurants: await db.select().from(restaurants).orderBy(restaurants.id),
      users: (await db.select().from(users).orderBy(users.id)).map((u) => ({ ...u, updatedAt: null })),
      access: await db.select().from(userRestaurants).orderBy(userRestaurants.userId),
      screens: await db.select().from(screens).orderBy(screens.id),
      jobs: (await db.select({ id: jobs.id }).from(jobs)).length,
      alerts: await db.select({ id: alerts.id, resolved: alerts.resolved }).from(alerts).orderBy(alerts.id),
      media: await db.select({ id: media.id, deletingAt: media.deletingAt }).from(media),
    };
  }
  async function everyAdminAction(): Promise<string[]> {
    const g = await import("./gestion-actions");
    const x = await import("./actions");
    const exp = { attenduClientId: "", attenduTacheId: "" };
    const calls: [string, () => Promise<unknown>][] = [
      ["attribuerEcran", () => g.attribuerEcran(idle, form({ screenId: ids.hall!, ...exp, clientId: f.ids.B, nom: "Pirate" }))],
      ["retirerEcran", () => g.retirerEcran(idle, form({ screenId: ids.fourB!, attenduClientId: f.ids.B, attenduTacheId: "" }))],
      ["relancerPreparation", () => g.relancerPreparation(idle, form({ screenId: ids.terrasse! }))],
      ["reverifierEcran", () => g.reverifierEcran(idle, form({ screenId: ids.fourB! }))],
      ["creerClient", () => g.creerClient(idle, form({ nom: "Pirate" }))],
      ["desactiverClient", () => g.desactiverClient(form({ clientId: f.ids.B }))],
      ["reactiverClient", () => g.reactiverClient(form({ clientId: ids.C! }))],
      ["creerUtilisateur", () => g.creerUtilisateur(idle, form({ clientId: f.ids.B, nom: "Pirate", email: "pirate@example.com" }))],
      ["reglerRestaurantsUtilisateur", () => g.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.B, userId: f.ids.userB, acces: "limite", restaurantIds: [ids.nation!] }))],
      ["desactiverUtilisateur", () => g.desactiverUtilisateur(form({ clientId: f.ids.B, userId: f.ids.userB }))],
      ["reactiverUtilisateur", () => g.reactiverUtilisateur(form({ clientId: f.ids.B, userId: f.ids.userB }))],
      ["creerRestaurant", () => g.creerRestaurant(idleRestaurant, form({ clientId: f.ids.B, nom: "Pirate" }))],
      ["modifierRestaurant", () => g.modifierRestaurant(idleRestaurant, form({ restaurantId: ids.nation!, nom: "Pirate", fermeture: "" }))],
      ["changerRestaurantEcran", () => g.changerRestaurantEcran(idleRestaurant, form({ screenId: ids.vitrine!, restaurantId: ids.montmartre! }))],
      ["ouvrirEspace", () => x.ouvrirEspace(form({ clientId: f.ids.B }))],
      ["debloquerMedia", () => x.debloquerMedia(form({ mediaId: ids.blocked! }))],
      ["marquerAlerteTraitee", () => x.marquerAlerteTraitee(form({ alertId: "x" }))],
    ];
    const outcomes: string[] = [];
    for (const [name, call] of calls) {
      try {
        const r = await call();
        outcomes.push(`${name}: ${JSON.stringify(r)}`);
      } catch (e) {
        outcomes.push(`${name}: ${e instanceof NotFound ? "404" : e instanceof Redirected ? `→ ${e.url}` : `erreur ${String(e)}`}`);
      }
    }
    return outcomes;
  }

  for (const locale of ["fr", "en"] as const) {
    it(`client réglé en ${locale} : 404 partout, rien ne change en base`, async () => {
      await setLocale(f.ids.userA, locale);
      await as("a");
      const before = await snapshot();
      const outcomes = await everyAdminAction();
      for (const o of outcomes) expect(o).toMatch(/: 404$/);
      expect(await snapshot()).toEqual(before);
    });
  }

  it("admin (en) dans l'espace d'un client : 404 ou renvoi vers /ecrans, rien ne change en base", async () => {
    await adminIn("en");
    const { getAuthService } = await import("@/server/auth/next");
    await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
    const before = await snapshot();
    const outcomes = await everyAdminAction();
    for (const o of outcomes) {
      // « Ouvrir l'espace » d'un autre client depuis un espace : changement d'espace (comportement d'avant T16c1).
      if (o.startsWith("ouvrirEspace")) continue;
      expect(o).toMatch(/: (404|→ \/ecrans)$/);
    }
    expect(await snapshot()).toEqual(before);
  });
});

// --- Fonctions pures ----------------------------------------------------------------

describe("T16c1 QA : textes de l'équipe Tevee hors pages", () => {
  it("e-mails d'alerte et libellés par défaut : français d'avant T16c1, identiques", async () => {
    const { ALERT_TYPE_LABELS, alertTypeLabel } = await import("@/server/alerts/types");
    expect(ALERT_TYPE_LABELS).toEqual({
      screen_offline: "Écran hors ligne",
      job_failed: "Tâche en échec",
      screen_missing: "Écran introuvable dans Xibo",
      xibo_unreachable: "Xibo injoignable",
      reconcile_drift: "Écart avec Xibo",
      // T14j : nouveau type, réservé à l'équipe Tevee.
      screen_write_failed: "Écran non mis à jour par la synchro",
      // T66 : nouveau type, réservé à l'équipe Tevee.
      storage_low: "Place faible sur le disque",
      // T71 : nouveau type, réservé à l'équipe Tevee.
      backup_late: "Pas de sauvegarde récente",
      job_internal_error: "Erreur interne d'une tâche",
    });
    expect(alertTypeLabel("type_inconnu")).toBe("Autre alerte");
    for (const odd of ["constructor", "__proto__", "toString", "unknown"]) {
      expect(alertTypeLabel(odd)).toBe("Autre alerte");
      expect(alertTypeLabel(odd, "en")).toBe(adminEn["admin.alertType.unknown"]);
    }
    const { auditActionLabel } = await import("./journal/labels");
    expect(auditActionLabel("restaurant.open_all_day")).toBe("« Ouvert 24 h/24 » d'un restaurant modifié");
    for (const odd of ["constructor", "__proto__", "x.y"]) {
      expect(auditActionLabel(odd)).toBe(odd);
      expect(auditActionLabel(odd, "en")).toBe(odd);
    }
  });

  it("revérification la nuit du changement d'heure de mars : « yesterday » / « hier » au bon jour", async () => {
    const { reconcileCheckView: view } = await import("@/server/admin/reconcile-check");
    /** Espaces insécables (fines) d'ICU avant AM/PM → espaces simples. */
    const reconcileCheckView = (...args: Parameters<typeof view>) => {
      const v = view(...args);
      return { ...v, text: v.text.replace(/\u202f/g, " ") };
    };
    // Dimanche 29 mars 2026, 10:00 à Paris (heure d'été) ; vérifié samedi 28 à 23:30 (heure d'hiver).
    const now = new Date("2026-03-29T08:00:00Z");
    const job = {
      id: "j",
      status: "succeeded" as const,
      payload: { result: { outcome: "checked", drifts: 1 } },
      error: null,
      finishedAt: new Date("2026-03-28T22:30:00Z"),
      updatedAt: now,
    };
    expect(reconcileCheckView(job, now, "en", { showCampaigns: true }).text).toBe("Checked again yesterday at 11:30\u00a0PM: 1 difference still there.");
    expect(reconcileCheckView(job, now, "fr", { showCampaigns: true }).text).toBe("Revérifié hier à 23:30\u00a0: 1 écart toujours présent.");
    // Juste après le saut (03:00 d'été) : même jour.
    const same = { ...job, finishedAt: new Date("2026-03-29T01:00:00Z") };
    expect(reconcileCheckView(same, now, "en", { showCampaigns: true }).text).toBe("Checked again at 3:00\u00a0AM: 1 difference still there.");
    expect(reconcileCheckView(same, now, "fr", { showCampaigns: true }).text).toBe("Revérifié à 03:00\u00a0: 1 écart toujours présent.");
    // Échec sans raison (espaces) : message Xibo, dans chaque langue.
    const failed = { ...job, status: "failed" as const, error: "   " };
    expect(reconcileCheckView(failed, now, "en", { showCampaigns: true }).text).toBe(adminEn["admin.check.xiboFailed"]);
    expect(reconcileCheckView(failed, now, "fr", { showCampaigns: true }).text).toBe(
      "Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.",
    );
  });

  it("suivi d'une préparation en anglais : « remplacée » traduite, étape inconnue → sa clé, jamais le libellé français du worker", async () => {
    const { prepareJobView } = await import("@/server/admin/prepare-status");
    const base = {
      id: "j",
      type: "prepare_screen",
      clientId: null,
      payload: {},
      status: "failed",
      currentStep: null,
      steps: [{ key: "inventee", label: "Étape inventée par le worker", status: "failed" }],
      attempts: 1,
      error: "Remplacée par une nouvelle attribution de l'écran.",
      createdByRole: "admin",
      runAfter: null,
      resultUncertain: false,
      createdAt: NOW,
      updatedAt: NOW,
      startedAt: null,
      finishedAt: null,
    } as unknown as Parameters<typeof prepareJobView>[0];
    const en = prepareJobView(base, "en");
    expect(en.message).toBe(adminEn["admin.prepare.replaced"]);
    expect(en.steps[0]!.label).toBe("inventee");
    expect(JSON.stringify({ ...en, technical: null })).not.toMatch(/[àâçéèêëîïôûùüœ«»]/);
    const frView = prepareJobView(base);
    expect(frView.message).toBe("Cette demande a été remplacée par une plus récente.");
    expect(frView.steps[0]!.label).toBe("Étape inventée par le worker");
    // Remplacée pendant une attente : texte du worker renvoyé au détail technique en anglais.
    const waiting = prepareJobView({ ...base, status: "waiting" } as typeof base, "en");
    expect(waiting.message).toBe(adminEn["admin.prepare.seeTechnical"]);
  });
});
