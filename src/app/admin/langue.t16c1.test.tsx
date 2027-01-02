// T16c1 : pages de l'équipe Tevee en anglais, de bout en bout (page →
// services → garde → session better-auth → base PGlite) : vue d'ensemble,
// alertes, clients, un client, un écran, écarts avec Xibo, journal, choix de
// la langue ; réponses des actions en anglais pour un admin en English et en
// français pour un admin en français ; un client n'entre toujours pas.
// Horloge figée au jeudi 26 novembre 2026, 11:30 à Paris. Aucun appel au
// serveur des écrans : les actions écrivent en base et créent des tâches.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, notInArray } from "drizzle-orm";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type MessageKey } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import type { AdminKey } from "@/i18n/admin";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
  clients,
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
/** Identifiant valide (UUID v4) qui ne peut exister en base : élément introuvable, à coup sûr. */
const MISSING_ID = "00000000-0000-4000-8000-000000000000";

let f: AuthFixture;
let storageDir: string;
let ipCounter = 0;
const ids = { bastille: "", montmartre: "", nation: "", vitrine: "", terrasse: "", hall: "", fourB: "", blocked: "" };
/** Erreur écrite en français par le worker : reste dans le détail technique (donnée brute). */
const WORKER_ERROR = "Xibo a répondu 500 pendant la création de la playlist.";

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t16c1-"));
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
  const resto = async (clientId: string, name: string, closingTime: string | null, openAllDay = false) =>
    (await db.insert(restaurants).values({ clientId, name, closingTime, openAllDay }).returning())[0]!.id;
  ids.bastille = await resto(f.ids.A, "Bastille", "01:30");
  ids.montmartre = await resto(f.ids.A, "Montmartre", "06:00");
  ids.nation = await resto(f.ids.B, "Nation secrete", null, true);
  const screen = async (
    clientId: string | null,
    restaurantId: string | null,
    name: string,
    n: number,
    lastSeenAt: Date,
  ) =>
    (
      await db
        .insert(screens)
        .values({ clientId, restaurantId, name, xiboDisplayId: n, lastSeenAt, online: true, mediaStatus: "up_to_date" })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, ids.bastille, "Vitrine", 1, NOW);
  ids.terrasse = await screen(f.ids.A, ids.montmartre, "Terrasse", 2, new Date(NOW.getTime() - 3 * HOUR));
  ids.hall = await screen(null, null, "Hall 7", 7, new Date(NOW.getTime() - 5 * 60_000));
  ids.fourB = await screen(f.ids.B, ids.nation, "Four secret B", 4, NOW);
  await db.insert(jobs).values({
    type: "prepare_screen",
    clientId: f.ids.A,
    status: "succeeded",
    payload: { screenId: ids.vitrine },
    createdByRole: "admin",
    createdAt: new Date(NOW.getTime() - 48 * HOUR),
    finishedAt: new Date(NOW.getTime() - 48 * HOUR),
  });
  // Préparation en échec : étapes écrites en français par le worker.
  await db.insert(jobs).values({
    type: "prepare_screen",
    clientId: f.ids.A,
    status: "failed",
    payload: { screenId: ids.terrasse },
    createdByRole: "admin",
    attempts: 3,
    error: WORKER_ERROR,
    currentStep: "playlist",
    steps: [
      { key: "folder", label: "Dossier du client dans Xibo", status: "succeeded" },
      { key: "displayGroup", label: "Groupe d'écrans dédié", status: "succeeded" },
      { key: "playlist", label: "Playlist dédiée", status: "failed" },
      { key: "layout", label: "Mise en page plein écran publiée", status: "pending" },
      {
        key: "collect",
        label: "Synchronisation de l'écran\u00a0: sautée, écran hors ligne (il récupérera son contenu à sa reconnexion)",
        status: "skipped",
      },
    ],
    createdAt: new Date("2026-11-26T09:00:00Z"),
    finishedAt: new Date("2026-11-26T09:05:00Z"),
  });
  // Écran hors ligne (alerte du commerçant) et écart avec Xibo (équipe Tevee seulement).
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "screen_offline",
    level: "critical",
    message: "Display 2 offline since 08:30",
    targetType: "screen",
    targetId: ids.terrasse,
    details: { screenId: ids.terrasse },
    createdAt: new Date("2026-11-26T08:30:00Z"),
    notifiedAt: new Date("2026-11-26T08:31:00Z"),
  });
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "reconcile_drift",
    level: "warning",
    adminOnly: true,
    message: "Widget 12 missing from playlist 31",
    targetType: "reconcile",
    targetId: `${ids.vitrine}:widget`,
    details: { screenId: ids.vitrine, kind: "widget_missing", mediaName: "Promo midi", missing: 1, expectedCount: 2 },
    createdAt: new Date("2026-11-26T09:30:00Z"),
  });
  await db.insert(jobs).values({
    type: "reconcile",
    clientId: f.ids.A,
    status: "succeeded",
    payload: { screenId: ids.vitrine, result: { outcome: "checked", drifts: 1 } },
    createdByRole: "admin",
    createdAt: new Date("2026-11-26T09:25:00Z"),
    finishedAt: new Date("2026-11-26T09:30:00Z"),
  });
  // Média bloqué en suppression (aucune tâche active).
  ids.blocked = (
    await db
      .insert(media)
      .values({
        clientId: f.ids.A,
        name: "Menu hiver",
        type: "image",
        sizeBytes: 1000,
        mimeType: "image/png",
        xiboMediaId: 77,
        deletingAt: new Date("2026-11-25T10:00:00Z"),
      })
      .returning()
  )[0]!.id;
});

// --- Outils -------------------------------------------------------------------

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
async function render(load: () => Promise<ReactElement> | ReactElement): Promise<string> {
  try {
    return decode(renderToStaticMarkup(await load()));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
/**
 * Texte visible (balises retirées, espaces regroupés, insécables → espaces) ;
 * balises de texte (`time`, `a`, `strong`, `span`, `code`) retirées sans espace.
 */
const visible = (html: string) =>
  html
    .replace(/<\/?(time|a|strong|span|code)\b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[  ]/g, " ")
    .replace(/\s+/g, " ");

/**
 * Texte visible SANS normaliser les espaces (contrôle des insécables) : balises
 * retirées comme `visible`, seuls les blancs ordinaires (espace, tabulation,
 * retour à la ligne) regroupés ; U+00A0 et U+202F restent tels que rendus.
 * Les scripts en ligne de React (pas du texte montré) sont retirés.
 */
const exactText = (html: string) =>
  html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, " ")
    .replace(/<\/?(time|a|strong|span|code)\b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t\r\n]+/g, " ");

type Search = Record<string, string>;
const page = (load: () => Promise<{ default: (props: never) => Promise<ReactElement> }>, params: Search = {}, searchParams: Search = {}) =>
  render(async () =>
    (await load()).default({ params: Promise.resolve(params), searchParams: Promise.resolve(searchParams) } as never),
  );
const overviewPage = (sp: Search = {}) => page(() => import("./page"), {}, sp);
const clientsPage = (sp: Search = {}) => page(() => import("./clients/page"), {}, sp);
const clientPage = (id: string, sp: Search = {}) => page(() => import("./clients/[id]/page"), { id }, sp);
const screenPage = (id: string, sp: Search = {}) => page(() => import("./ecrans/[id]/page"), { id }, sp);
const driftsPage = () => page(() => import("./ecarts/page"));
const journalPage = (sp: Search = {}) => page(() => import("./journal/page"), {}, sp);
const layout = async (children: ReactNode = "contenu") => {
  const { default: Layout } = await import("./layout");
  return render(() => Layout({ children }));
};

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

/**
 * Aucun morceau fixe (≥ 4 caractères) d'un texte français du dictionnaire de
 * l'équipe Tevee ni du menu / de la coquille (sauf ceux identiques en anglais).
 */
function expectNoFrench(page: string) {
  // Texte montré ou lu : texte visible + attributs lus (aria-label, placeholder, title). Les
  // identifiants (« kpi-Hors ligne », id="utilisateurs") ne sont pas du texte montré.
  const attributes = [...page.matchAll(/ (?:aria-label|placeholder|title|alt)="([^"]*)"/g)].map((m) => m[1]);
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const html = normalizeSpaces([visible(page), ...attributes].join(" \n "));
  let checked = 0;
  const pairs: [string, string, string][] = [
    ...(Object.keys(adminFr) as AdminKey[]).map((k): [string, string, string] => [k, adminFr[k], adminEn[k]]),
    ...(Object.keys(fr) as MessageKey[])
      .filter((k) => k.startsWith("nav.") || k.startsWith("shell.") || k.startsWith("language.") || k.startsWith("restaurantForm."))
      .map((k): [string, string, string] => [k, fr[k], en[k]]),
  ];
  for (const [key, french, english] of pairs) {
    if (french === english) continue;
    for (const piece of french.split(/\{\w+\}/)) {
      const raw = piece.trim();
      if (raw.length < 4 || english.includes(raw)) continue;
      const text = normalizeSpaces(raw);
      checked += 1;
      expect(html, `texte français « ${text} » (${key})`).not.toContain(text);
    }
  }
  expect(checked).toBeGreaterThan(400);
}

/** Noms saisis et données brutes (jamais traduits) : retirés avant de chercher des lettres françaises. */
const USER_CONTENT = ["Le Comptoir", "Boulangerie Martin", "Gérant A", "Gérant B", "Admin Tevee", "Français", WORKER_ERROR];
function frenchMarks(html: string): string[] {
  let text = visible(html);
  for (const name of USER_CONTENT) text = text.split(name).join("");
  return text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}
function expectEnglish(pages: Record<string, string>) {
  for (const [name, html] of Object.entries(pages)) {
    expect(html.startsWith("→") || html === "404", `${name} rendue`).toBe(false);
    expectNoFrench(html);
    expect(frenchMarks(html), `${name} : lettres françaises`).toEqual([]);
    expect(visible(html), name).not.toMatch(/\b(Écran|Écrans|Aucun|Aucune|heure de Paris|Gérer|Ouvrir|Retirer|Désactiver)\b/);
  }
}

// --- Pages ----------------------------------------------------------------------

describe("T16c1 : admin réglé en anglais — pages", () => {
  it("vue d'ensemble : chiffres, clients, nouveaux écrans, préparations, alertes, médias bloqués", async () => {
    await adminIn("en");
    const html = await overviewPage();
    expectEnglish({ overview: html });
    const text = visible(html);
    expect(html).toContain("Overview</h1>");
    expect(text).toContain("Screen statuses as read by the last sync with Xibo.");
    expect(text).toContain("+ New client");
    expect(html).toContain('aria-label="Key figures"');
    for (const kpi of ["Active clients", "Managed screens", "Online and up to date", "Offline", "Unassigned", "Open alerts"]) {
      expect(text).toContain(kpi);
    }
    // Identifiants de test stables (libellé français) : les tests existants restent valables.
    expect(html).toContain('data-testid="kpi-Clients actifs"');
    expect(html).toContain('placeholder="Search for a client"');
    expect(text).toContain("Search");
    for (const col of ["Client", "Screens", "Status", "Last published"]) expect(text).toContain(col);
    expect(text).toContain("Paris · 1 user");
    expect(text).toContain("2 open alerts");
    expect(text).toContain("No open alerts");
    expect(text).toContain("1 offline");
    expect(text).toContain("Never");
    expect(text).toContain("Open their space");
    expect(html).toContain('<span class="sr-only">: Le Comptoir</span>');
    expect(text).toContain("Manage");
    // Nouvel écran détecté : numéro Xibo, état, dernier contact, heure de Paris en anglais.
    expect(text).toContain("New screens detected (1)");
    expect(text).toContain("“Hall 7”");
    expect(text).toContain("Xibo display #7 · Online · up to date · last seen 5 minutes ago (Nov 26, 2026, 11:25 AM, Paris time)");
    expect(text).toContain("Assign and prepare the screen");
    expect(text).toContain("Automatically creates its display group, playlist and default content in Xibo.");
    expect(text).toContain("Choose a client and a restaurant…");
    expect(text).toContain("Name shown to the client");
    // Préparation en échec.
    expect(text).toContain("Setups in progress or failed");
    expect(text).toContain("Terrasse — Le Comptoir");
    expect(text).toContain("Setup failed");
    expect(text).toContain("View progress");
    // Alertes.
    expect(text).toContain("Open alerts (2)");
    expect(html).toContain('aria-label="Filter alerts by type"');
    for (const label of ["All", "Screen offline", "Failed task", "Screen not found in Xibo", "Xibo unreachable", "Difference with Xibo"]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("Screen offline · critical — Le Comptoir");
    expect(text).toContain("Screen “Terrasse”");
    expect(text).toContain("Opened Nov 26, 2026, 9:30 AM (Paris time) · email sent");
    expect(text).toContain("Difference with Xibo · Tevee team only — Le Comptoir");
    expect(text).toContain("Difference · screen “Vitrine”");
    expect(text).toContain("Technical details");
    expect(text).toContain("Mark as handled");
    expect(text).toContain("Open space");
    // Médias bloqués.
    expect(text).toContain("Files stuck while deleting");
    expect(text).toContain("Check in Xibo first");
    expect(text).toContain("“Unblock” makes it usable again");
    expect(text).toContain(`Le Comptoir · name in Xibo: tevee-media-${ids.blocked}`);
    expect(text).toContain("Unblock");
  });

  it("vue d'ensemble : messages annoncés par l'adresse, recherche sans résultat", async () => {
    await adminIn("en");
    const cases: [Search, string][] = [
      [{ erreur: "client-introuvable" }, "This client doesn't exist or has been deactivated."],
      [{ erreur: "autre-onglet" }, en["error.otherTab"]],
      [{ erreur: "media-introuvable" }, "This file no longer exists."],
      [{ erreur: "suppression-active" }, "This file is being deleted: wait until that's finished."],
      [{ erreur: "alerte-introuvable" }, "This alert no longer exists."],
      [{ alerte: "traitee" }, "Alert marked as handled."],
      [{ media: "debloque" }, "File unblocked: the client can use it again or try deleting it again."],
      [{ q: "Zzz" }, "No client matches “Zzz”."],
      [{ type: "xibo_unreachable" }, "No open alerts of this type."],
    ];
    for (const [sp, expected] of cases) {
      const html = await overviewPage(sp);
      expectEnglish({ [JSON.stringify(sp)]: html });
      expect(visible(html), JSON.stringify(sp)).toContain(expected);
    }
  });

  it("clients : liste, compteurs (pluriels), nouveau client", async () => {
    await adminIn("en");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    const html = await clientsPage();
    expectEnglish({ clients: html });
    const text = visible(html);
    expect(html).toContain("Clients</h1>");
    expect(text).toContain("All clients (2)");
    expect(text).toContain("Paris · 1 active user · 2 screens");
    expect(text).toContain("Lyon · 1 active user · 1 screen");
    expect(text).toContain("deactivated");
    expect(text).toContain("New client");
    expect(text).toContain("Business name");
    expect(text).toContain("City (optional)");
    expect(text).toContain("Create client");
    for (const [erreur, expected] of [
      ["client-introuvable", "This client can't be found."],
      ["refuse", "Action refused. Reload the page."],
    ]) {
      expect(visible(await clientsPage({ erreur: erreur! }))).toContain(expected);
    }
  });

  it("un client : utilisateurs et accès, restaurants (heures anglaises, formulaire partagé), écrans", async () => {
    await adminIn("en");
    const { db } = f.handle;
    await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
    const html = await clientPage(f.ids.A, { client: "cree" });
    expectEnglish({ client: html });
    const text = visible(html);
    expect(text).toContain("Client created. Add a user, then assign their screens from the overview.");
    expect(text).toContain("← All clients");
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(text).toContain("Paris · Active client");
    expect(text).toContain("Open their space");
    expect(text).toContain("Deactivate client");
    expect(text).toContain("Users (1)");
    expect(text).toContain("Limited to: Bastille");
    expect(text).toContain("Deactivate");
    expect(text).toContain("Restaurants for this account");
    expect(text).toContain("Access to all restaurants");
    expect(text).toContain("Only these restaurants:");
    expect(text).toContain("Save access");
    expect(text).toContain("New user");
    expect(html).toContain('aria-label="New user for Le Comptoir"');
    expect(text).toContain("Role: client (manages the screens of Le Comptoir).");
    expect(text).toContain("Account access");
    expect(text).toContain("Create user");
    // Restaurants : heure de fermeture anglaise (heure murale de Paris), formulaire partagé en anglais.
    expect(text).toContain("Restaurants (2)");
    expect(text).toContain("The closing time is used by the “Until closing” express broadcast (Paris time).");
    expect(text).toContain("1 screen · closes at 1:30 AM (during the night, after midnight)");
    expect(text).toContain("1 screen · closes at 6:00 AM (the next morning)");
    expect(html).toContain('aria-label="Settings for restaurant Bastille"');
    expect(text).toContain("Closing time");
    expect(text).toContain("Open 24/7");
    expect(text).toContain("Save");
    expect(text).toContain("New restaurant name");
    expect(text).toContain("Add a restaurant");
    // Écrans.
    expect(text).toContain("Screens (2)");
    expect(text).toContain("Restaurant: Bastille");
    expect(text).toContain("Xibo display #1 · Online · up to date · last seen just now");
    expect(text).toContain("Xibo display #2 · Offline · last seen 3 hr ago");
    expect(text).toContain("Setup failed");
    expect(text).toContain("Change restaurant");
    expect(text).toContain("Manage screen");
    expect(text).toContain("Remove from client");
    expect(text).toContain("Remove “Vitrine” from Le Comptoir?");
    expect(text).toContain("Yes, remove the screen");
    expect(text).toContain("Cancel");
    // Messages annoncés par l'adresse.
    for (const [sp, expected] of [
      [{ client: "desactive" }, "Client deactivated: their users can no longer sign in."],
      [{ client: "reactive" }, "Client reactivated."],
      [{ utilisateur: "desactive" }, "User deactivated: they can no longer sign in."],
      [{ utilisateur: "reactive" }, "User reactivated."],
      [{ erreur: "utilisateur-introuvable" }, "This user can't be found."],
      [{ erreur: "refuse" }, "Action refused. Reload the page."],
    ] as [Search, string][]) {
      expect(visible(await clientPage(f.ids.A, sp)), JSON.stringify(sp)).toContain(expected);
    }
    // Client sans écran : lien vers la vue d'ensemble en anglais.
    await db.delete(screens).where(eq(screens.id, ids.fourB));
    const empty = await clientPage(f.ids.B);
    expectEnglish({ clientB: empty });
    expect(visible(empty)).toContain("No screens. Assign one from “New screens detected” on the overview");
    expect(empty).toContain(">overview</a>.");
    expect(visible(empty)).toContain("0 screens · open 24/7");
  });

  it("un écran : suivi de la préparation en échec (étapes par clé, erreur du worker dans le détail), actions", async () => {
    await adminIn("en");
    const html = await screenPage(ids.terrasse);
    expectEnglish({ screen: html });
    const text = visible(html);
    expect(text).toContain("← Overview");
    expect(text).toContain("Xibo display #2 · Offline · last seen 3 hr ago (Nov 26, 2026, 8:30 AM, Paris time)");
    expect(text).toContain("Assigned to Le Comptoir · restaurant “Montmartre”");
    expect(text).toContain("Setup in Xibo");
    expect(text).toContain("Setup failed");
    // Phrase française du worker : pas en titre, seulement dans le détail technique.
    expect(text).toContain("See the technical details below.");
    expect(html).toContain('aria-label="Steps"');
    expect(text).toContain("Client folder in Xibo — done");
    expect(text).toContain("Dedicated display group — done");
    expect(text).toContain("Dedicated playlist — failed");
    expect(text).toContain("Full-screen layout published — to do");
    expect(text).toContain("Screen sync: skipped, screen offline (it will get its content when it reconnects) — skipped");
    expect(text).toContain("Try again");
    expect(text).toContain("Technical details");
    expect(text).toContain("Task");
    expect(text).toContain("Created Nov 26, 2026, 10:00 AM (Paris time)");
    expect(text).toContain("Finished Nov 26, 2026, 10:05 AM (Paris time)");
    expect(text).toContain("Attempts 3");
    expect(text).toContain("Uncertain result no");
    expect(text).toContain(`Error ${WORKER_ERROR}`);
    expect(text).toContain("Change restaurant or client, or remove");
    expect(text).toContain("The screen stays with Le Comptoir: nothing changes on the screen.");
    expect(text).toContain("Change client");
    expect(text).toContain("The content of Le Comptoir is removed from the screen");
    expect(text).toContain("Remove from client");
    // Écran non attribué.
    const hall = await screenPage(ids.hall);
    expectEnglish({ hall });
    const hallText = visible(hall);
    expect(hallText).toContain("Unassigned");
    expect(hallText).toContain("No setup started for this screen.");
    expect(hallText).toContain("Assign to a client");
    expect(hallText).toContain("Assign and prepare the screen");
    // Demande lancée (tâche active) : bandeau en anglais.
    await f.handle.db.update(jobs).set({ status: "running", currentStep: "playlist" }).where(eq(jobs.error, WORKER_ERROR));
    const running = visible(await screenPage(ids.terrasse, { demande: "relance" }));
    expect(running).toContain("New attempt started: follow the steps below.");
    expect(running).toContain("Setup in progress");
    expect(running).toContain("Current step: Dedicated playlist.");
  });

  it("écran retiré (nom neutre de l'application) : nom anglais au titre, dans la liste et pré-rempli ; base inchangée", async () => {
    await adminIn("en");
    const { unassignedScreenName } = await import("@/server/auth");
    await f.handle.db.update(screens).set({ name: unassignedScreenName(7) }).where(eq(screens.id, ids.hall));
    const overview = await overviewPage();
    expectEnglish({ overview });
    expect(overview).toContain("“Unassigned screen #7”");
    expect(overview).toContain('value="Unassigned screen #7"');
    expect(overview).toContain('aria-label="Assign and prepare the screen: Unassigned screen #7"');
    const screenHtml = await screenPage(ids.hall);
    expect(screenHtml).toContain(">Unassigned screen #7</h1>");
    const [row] = await f.handle.db.select({ name: screens.name }).from(screens).where(eq(screens.id, ids.hall));
    expect(row!.name).toBe("Écran non attribué n° 7");
    await adminIn("fr");
    expect(await overviewPage()).toContain('value="Écran non attribué n° 7"');
  });

  it("écarts avec Xibo : phrase de l'écart, niveau, depuis, revérification", async () => {
    await adminIn("en");
    const html = await driftsPage();
    expectEnglish({ drifts: html });
    const text = visible(html);
    expect(html).toContain("Differences with Xibo</h1>");
    expect(text).toContain("What Xibo shows and what Tevee published are compared automatically.");
    expect(html).toContain('aria-label="Differences by screen"');
    expect(text).toContain("Client: Le Comptoir · restaurant “Bastille”");
    expect(text).toContain("Warning");
    expect(text).toContain("The published file “Promo midi” is missing from the playlist (1 of 2).");
    expect(text).toContain("Since Nov 26, 2026, 10:30 AM (Paris time) · for 1 hr");
    expect(text).toContain("Widget 12 missing from playlist 31");
    expect(text).toContain("Check again");
    expect(text).toContain("Checked again at 10:30 AM: 1 difference still there.");
    // Plus aucun écart ouvert.
    await f.handle.db.delete(alerts);
    await f.handle.db.delete(jobs);
    expect(visible(await driftsPage())).toContain("No differences: Xibo matches what Tevee published.");
  });

  it("journal : filtres, lignes, auteur, espace, dates avec secondes en heure de Paris", async () => {
    await adminIn("en");
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    await getAuthService().openClientSpace(session, f.ids.A);
    await getAuthService().leaveClientSpace((await getAuthService().getSession(state.headers))!);
    const html = await journalPage();
    expectEnglish({ journal: html });
    const text = visible(html);
    expect(html).toContain("Activity log</h1>");
    expect(text).toContain("Who did what, and when (Paris time), newest first.");
    expect(text).toContain("All clients");
    expect(text).toContain("All actions");
    expect(text).toContain("Filter");
    expect(text).toContain("2 entries · page 1 of 1");
    for (const col of ["Date", "Author", "Action", "Target", "Client"]) expect(text).toContain(col);
    expect(text).toContain("Opened a client's space");
    expect(text).toContain("Left a client's space");
    expect(text).toContain("Tevee team");
    expect(text).toContain("in the space of Le Comptoir");
    expect(text).toContain("Nov 26, 2026, 11:30:00 AM");
    const filtered = visible(await journalPage({ action: "space.open" }));
    expect(filtered).toContain("1 entry · page 1 of 1");
    expect(filtered).toContain("Show all");
    expect(visible(await journalPage({ action: "client.delete" }))).toContain("No entries.");
  });

  it("choix de la langue sur les pages admin : vrais boutons, langue en cours marquée", async () => {
    await adminIn("en");
    const html = await layout(<p>page</p>);
    const text = visible(html);
    expect(html).toContain('data-testid="langue-admin"');
    expect(text).toContain("Language");
    expect(text).toContain("Interface language, for your account only.");
    const frButton = html.match(/<button[^>]*value="fr"[^>]*>Français<\/button>/)![0];
    const enButton = html.match(/<button[^>]*value="en"[^>]*>English<\/button>/)![0];
    expect(frButton).toContain('aria-pressed="false"');
    expect(enButton).toContain('aria-pressed="true"');
    for (const button of [frButton, enButton]) {
      expect(button).toContain('type="submit"');
      expect(button).toContain('name="langue"');
      expect(button).toContain("min-h-11 min-w-11");
    }
    // Menu et coquille en anglais.
    expect(text).toContain("Differences with Xibo");
    expect(text).toContain("Tevee team");
  });
});

describe("T16c1 : choix de la langue par l'admin", () => {
  it("change la langue du compte de l'admin seulement (pas celle d'un client), effet sur les pages admin", async () => {
    await adminIn("fr");
    await setLocale(f.ids.userA, "fr");
    const { changerLangue } = await import("@/app/(client)/reglages/actions");
    // Identifiant forgé : ignoré, seule la ligne de l'admin connecté change.
    await changerLangue(form({ langue: "en", userId: f.ids.userA }));
    const rows = await f.handle.db.select({ id: users.id, locale: users.locale }).from(users);
    const locale = new Map(rows.map((r) => [r.id, r.locale]));
    expect(locale.get(f.ids.admin)).toBe("en");
    expect(locale.get(f.ids.userA)).toBe("fr");
    expect(locale.get(f.ids.userB)).toBe("fr");
    expect(state.revalidated).toContain("/");
    expect(visible(await overviewPage())).toContain("Overview");
    await changerLangue(form({ langue: "fr" }));
    expect(visible(await overviewPage())).toContain("Vue d'ensemble");
  });
});

// --- Actions ----------------------------------------------------------------------

describe("T16c1 : réponses des actions admin dans la langue de l'admin", () => {
  async function both<T>(run: () => Promise<T>): Promise<{ en: T; fr: T }> {
    await adminIn("en");
    const english = await run();
    await adminIn("fr");
    const french = await run();
    return { en: english, fr: french };
  }
  const expected = (key: AdminKey, params: Record<string, string | number> = {}) => ({
    en: adminEn[key].replace(/\{(\w+)\}/g, (_, n: string) => String(params[n])),
    fr: adminFr[key].replace(/\{(\w+)\}/g, (_, n: string) => String(params[n])),
  });
  const err = (message: string) => ({ status: "error", message });

  it("créer un client : refus par code (nom obligatoire, trop long, caractère invisible)", async () => {
    const { creerClient } = await import("./gestion-actions");
    for (const [values, key, params] of [
      [{ nom: "  " }, "admin.error.clientNameRequired", {}],
      [{ nom: "x".repeat(101) }, "admin.error.clientNameLength", { max: 100 }],
      [{ nom: "Nom\u0007" }, "admin.error.clientNameInvalid", {}],
      [{ nom: "Bon nom", ville: "y".repeat(101) }, "admin.error.cityLength", { max: 100 }],
    ] as [Record<string, string>, AdminKey, Record<string, number>][]) {
      const r = await both(() => creerClient(idle, form(values)));
      const want = expected(key, params);
      expect(r.en).toEqual(err(want.en));
      expect(r.fr).toEqual(err(want.fr));
    }
    expect(expected("admin.error.clientNameRequired").fr).toBe("Le nom du client est obligatoire.");
  });

  it("créer un compte : e-mail invalide, déjà pris, nom trop long, accès à choisir ; compte créé avec son accès en anglais", async () => {
    const { creerUtilisateur } = await import("./gestion-actions");
    const base = { clientId: f.ids.A, nom: "Nouvelle", email: "nouvelle@comptoir.example.com" };
    const cases: [Record<string, string | string[]>, AdminKey, Record<string, number>][] = [
      [{ ...base, email: "pas-un-email" }, "admin.error.emailInvalid", {}],
      [{ ...base, email: "admin@tevee.example.com" }, "admin.error.emailTaken", {}],
      [{ ...base, nom: "n".repeat(101) }, "admin.error.userNameLength", { max: 100 }],
      [{ ...base, acces: "rien" }, "admin.action.chooseAccess", {}],
      [{ ...base, acces: "limite" }, "admin.error.checkRestaurant", {}],
    ];
    for (const [values, key, params] of cases) {
      const r = await both(() => creerUtilisateur(idle, form(values)));
      const want = expected(key, params);
      expect(r.en, key).toEqual(err(want.en));
      expect(r.fr, key).toEqual(err(want.fr));
    }
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    const inactive = await both(() => creerUtilisateur(idle, form({ ...base, clientId: f.ids.B })));
    expect(inactive.en).toEqual(err(adminEn["admin.error.clientInactiveUser"]));
    expect(inactive.fr).toEqual(err(adminFr["admin.error.clientInactiveUser"]));
    // Compte créé (anglais) : accès en clair dans la langue de l'admin.
    await adminIn("en");
    const created = await creerUtilisateur(
      idle,
      form({ ...base, acces: "limite", restaurantIds: [ids.montmartre, ids.bastille] }),
    );
    expect(created).toMatchObject({ status: "created", access: "Limited to: Bastille, Montmartre" });
  });

  it("attribuer / retirer / relancer / changer de restaurant / revérifier : refus et réponses en anglais", async () => {
    const actions = await import("./gestion-actions");
    const assign = (values: Record<string, string>) =>
      actions.attribuerEcran(idle, form({ screenId: ids.hall, attenduClientId: "", attenduTacheId: "", nom: "Hall", ...values }));
    // Client à choisir ; client désactivé ; nom manquant.
    let r = await both(() => assign({ clientId: "" }));
    expect(r.en).toEqual(err(adminEn["admin.action.chooseClient"]));
    expect(r.fr).toEqual(err("Choisissez un client."));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    r = await both(() => assign({ clientId: f.ids.B }));
    expect(r.en).toEqual(err(adminEn["admin.error.clientInactiveScreen"]));
    expect(r.fr).toEqual(err(adminFr["admin.error.clientInactiveScreen"]));
    r = await both(() => assign({ clientId: `${f.ids.A}:${ids.bastille}`, nom: "x".repeat(101) }));
    expect(r.en).toEqual(err("The screen name must be between 1 and 100 characters long."));
    expect(r.fr).toEqual(err("Le nom de l'écran doit faire entre 1 et 100 caractères."));
    // Écran changé entre-temps (formulaire périmé).
    r = await both(() =>
      actions.attribuerEcran(
        idle,
        form({ screenId: ids.terrasse, attenduClientId: "", attenduTacheId: "", clientId: f.ids.A, nom: "T" }),
      ),
    );
    expect(r.en).toEqual(err(adminEn["admin.error.screenChanged"]));
    expect(r.fr).toEqual(err(adminFr["admin.error.screenChanged"]));
    // Tâche en cours dans Xibo : l'anglais peut nommer Xibo (équipe Tevee).
    const { db } = f.handle;
    const [latest] = await db.select().from(jobs).where(eq(jobs.error, WORKER_ERROR));
    await db.insert(jobs).values({
      type: "publish",
      clientId: f.ids.A,
      status: "running",
      payload: { screenId: ids.terrasse },
      createdByRole: "client",
    });
    r = await both(() =>
      actions.retirerEcran(
        idle,
        form({ screenId: ids.terrasse, attenduClientId: f.ids.A, attenduTacheId: latest!.id }),
      ),
    );
    expect(r.en).toEqual(err("A task on this screen is running in Xibo: try again in a minute."));
    expect(r.fr).toEqual(err("Une tâche sur cet écran est en cours dans Xibo\u00a0: réessayez dans une minute."));
    // Écran introuvable.
    r = await both(() => actions.relancerPreparation(idle, form({ screenId: "inconnu" })));
    expect(r.en).toEqual(err(adminEn["admin.action.screenNotFound"]));
    expect(r.fr).toEqual(err(adminFr["admin.action.screenNotFound"]));
    r = await both(() => actions.reverifierEcran(idle, form({ screenId: MISSING_ID })));
    expect(r.en).toEqual(err(adminEn["admin.action.screenNotFound"]));
    // Changer de restaurant : écran non attribué ; succès.
    const move = (screenId: string, restaurantId: string) =>
      actions.changerRestaurantEcran(idleRestaurant, form({ screenId, restaurantId }));
    const unassigned = await both(() => move(ids.hall, ids.bastille));
    expect(unassigned.en).toMatchObject(err(adminEn["admin.error.screenNotAssigned"]));
    expect(unassigned.fr).toMatchObject(err(adminFr["admin.error.screenNotAssigned"]));
    const noRestaurant = await both(() => move(ids.vitrine, ""));
    expect(noRestaurant.en).toMatchObject(err("Choose a restaurant."));
    expect(noRestaurant.fr).toMatchObject(err("Choisissez un restaurant."));
    await adminIn("en");
    expect(await move(ids.vitrine, ids.montmartre)).toEqual({ status: "ok", message: "Screen “Vitrine” moved to “Montmartre”." });
    await adminIn("fr");
    expect(await move(ids.vitrine, ids.bastille)).toEqual({ status: "ok", message: "Écran « Vitrine » rangé dans « Bastille »." });
  });

  it("restaurants et accès d'un compte : confirmations et refus en anglais, français inchangé", async () => {
    const actions = await import("./gestion-actions");
    await adminIn("en");
    expect(await actions.creerRestaurant(idleRestaurant, form({ clientId: f.ids.A, nom: "Gare" }))).toEqual({
      status: "ok",
      message: "Restaurant “Gare” added.",
    });
    expect(await actions.creerRestaurant(idleRestaurant, form({ clientId: f.ids.A, nom: "Gare" }))).toEqual({
      status: "error",
      message: en["error.restaurant.nameTaken"],
      values: { nom: "Gare" },
    });
    expect(
      await actions.modifierRestaurant(
        idleRestaurant,
        form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "23:00" }),
      ),
    ).toEqual({ status: "ok", message: "Restaurant “Bastille” saved." });
    expect(
      await actions.modifierRestaurant(idleRestaurant, form({ restaurantId: MISSING_ID, nom: "X" })),
    ).toMatchObject(err("This restaurant can't be found. Reload the page."));
    const access = await actions.reglerRestaurantsUtilisateur(
      idleRestaurant,
      form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.bastille] }),
    );
    expect(access).toEqual({ status: "ok", message: "Access for Gérant A saved: limited to Bastille." });
    expect(
      await actions.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.A, userId: f.ids.userB, acces: "tous" })),
    ).toEqual(err("This account can't be found. Reload the page."));
    // Restaurant d'un autre client : introuvable, en anglais.
    expect(
      await actions.reglerRestaurantsUtilisateur(
        idleRestaurant,
        form({ clientId: f.ids.A, userId: f.ids.userA, acces: "limite", restaurantIds: [ids.nation] }),
      ),
    ).toEqual(err("This restaurant can't be found. Reload the page."));
    await adminIn("fr");
    expect(
      await actions.reglerRestaurantsUtilisateur(idleRestaurant, form({ clientId: f.ids.A, userId: f.ids.userA, acces: "tous" })),
    ).toEqual({ status: "ok", message: "Accès de Gérant A enregistré\u00a0: tous les restaurants." });
    expect(await actions.creerRestaurant(idleRestaurant, form({ clientId: f.ids.A, nom: "Nord" }))).toEqual({
      status: "ok",
      message: "Restaurant « Nord » ajouté.",
    });
  });

  it("refus de la garde sans code : message générique en anglais, jamais de phrase française", async () => {
    const { localizedErrorMessage, ValidationError, AccessDeniedError } = await import("@/server/auth");
    expect(localizedErrorMessage("en", new ValidationError("Phrase française sans code."))).toBe(en["error.generic"]);
    expect(localizedErrorMessage("en", new AccessDeniedError("Refus sans code."))).toBe(en["error.accessDenied"]);
    expect(localizedErrorMessage("fr", new ValidationError("Phrase française sans code."))).toBe("Phrase française sans code.");
    // Code de l'équipe Tevee : traduit ; le message français reste celui d'avant.
    const coded = new ValidationError({ key: "admin.error.screenJobRunning" });
    expect(coded.message).toBe("Une tâche sur cet écran est en cours dans Xibo\u00a0: réessayez dans une minute.");
    expect(localizedErrorMessage("en", coded)).toBe("A task on this screen is running in Xibo: try again in a minute.");
  });
});

// --- Isolation ----------------------------------------------------------------------

describe("T16c1 : isolation inchangée, aussi en anglais", () => {
  it("un client réglé en anglais n'entre dans aucune page admin et n'utilise aucune action admin", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    for (const [name, html] of Object.entries({
      overview: await overviewPage(),
      clients: await clientsPage(),
      client: await clientPage(f.ids.A),
      screen: await screenPage(ids.vitrine),
      drifts: await driftsPage(),
      journal: await journalPage(),
    })) {
      expect(html, name).toBe("404");
    }
    const actions = await import("./gestion-actions");
    await expect(actions.creerClient(idle, form({ nom: "Pirate" }))).rejects.toBeInstanceOf(NotFound);
    await expect(
      actions.creerRestaurant(idleRestaurant, form({ clientId: f.ids.B, nom: "Pirate" })),
    ).rejects.toBeInstanceOf(NotFound);
    const rows = await f.handle.db.select().from(restaurants).where(eq(restaurants.name, "Pirate"));
    expect(rows).toEqual([]);
  });

  it("admin dans l'espace d'un client : renvoyé vers /ecrans, quelle que soit sa langue", async () => {
    await adminIn("en");
    const { getAuthService } = await import("@/server/auth/next");
    await getAuthService().openClientSpace((await getAuthService().getSession(state.headers))!, f.ids.A);
    expect(await overviewPage()).toBe("→ /ecrans");
    expect(await journalPage()).toBe("→ /ecrans");
  });
});

// --- Français inchangé ----------------------------------------------------------------

describe("T16c1 : admin en français, textes d'avant", () => {
  it("pages : phrases françaises d'avant T16c1", async () => {
    await adminIn("fr");
    const overview = visible(await overviewPage());
    expect(overview).toContain("Vue d'ensemble");
    expect(overview).toContain("Écran Xibo n° 7 · En ligne · à jour · dernier contact il y a 5 min (26/11/2026 11:25, heure de Paris)");
    expect(overview).toContain("Alertes ouvertes (2)");
    expect(overview).toContain("Ouverte le 26/11/2026 09:30 (heure de Paris) · e-mail envoyé");
    expect(overview).toContain("Vérifiez d'abord dans Xibo (médiathèque, dossier du client, nom « tevee-media-… »)");
    expect(overview).toContain("1 hors ligne");
    expect(overview).toContain("Paris · 1 utilisateur");
    const client = visible(await clientPage(f.ids.A));
    expect(client).toContain("1 écran · ferme à 01:30 (dans la nuit, après minuit)");
    expect(client).toContain("1 écran · ferme à 06:00 (le lendemain matin)");
    expect(client).toContain("Heure de fermeture");
    const screen = visible(await screenPage(ids.terrasse));
    expect(screen).toContain("La préparation a échoué");
    expect(screen).toContain(WORKER_ERROR);
    expect(screen).toContain("Dossier du client dans Xibo — fait");
    expect(screen).toContain("Créée le 26/11/2026 10:00 (heure de Paris)");
    const drifts = visible(await driftsPage());
    expect(drifts).toContain("Le média « Promo midi » publié manque dans la playlist (1 sur 2).");
    expect(drifts).toContain("Revérifié à 10:30 : 1 écart toujours présent.");
    expect(drifts).toContain("Depuis le 26/11/2026 10:30 (heure de Paris) · depuis 1 h");
  });

  it("écarts avec Xibo : espaces insécables du texte rendu, sans normalisation (FR et EN)", async () => {
    await adminIn("fr");
    const fr = exactText(await driftsPage());
    expect(fr).toContain("Rien n'est corrigé tout seul\u00a0: chaque écart est à traiter dans Xibo ou en republiant l'écran.");
    expect(fr).toContain("Client\u00a0: Le Comptoir");
    expect(fr).toContain("Le média «\u00a0Promo midi\u00a0» publié manque dans la playlist (1 sur 2).");
    // Nom lu du bouton (texte réservé aux lecteurs d'écran).
    expect(fr).toContain("Revérifier\u00a0: Vitrine");
    expect(fr).toContain("Revérifié à 10:30\u00a0: 1 écart toujours présent.");
    // Aucune espace ordinaire devant « : ; ? ! » dans le texte rendu.
    expect(fr).not.toMatch(/ [:;?!]/);
    await adminIn("en");
    const en = exactText(await driftsPage());
    expect(en).toContain("Since Nov 26, 2026, 10:30\u00a0AM (Paris time) · for 1 hr");
    expect(en).toContain("Checked again at 10:30\u00a0AM: 1 difference still there.");
    // Plus aucun écart ouvert.
    await f.handle.db.delete(alerts);
    await f.handle.db.delete(jobs);
    await adminIn("fr");
    const none = exactText(await driftsPage());
    expect(none).toContain("Aucun écart\u00a0: Xibo correspond à ce que Tevee a publié.");
    expect(none).not.toMatch(/ [:;?!]/);
  });
});
