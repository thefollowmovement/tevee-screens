// T16a — QA : cas limites du choix de la langue, de bout en bout (page →
// action → garde → session better-auth → base PGlite). Seuls `next/headers`,
// `next/navigation`, `next/cache` et `next/font` sont simulés.
//
// Couvre : gérant multi-restaurants, compte limité à un restaurant, compte ou
// client désactivé, session expirée, admin dans l'espace d'un client (avec un
// espace forgé), valeurs de langue forgées (formulaire et cookie), injection
// dans <html lang>, connexion qui ne touche jamais la langue enregistrée,
// pages Réglages en anglais sans texte français, messages d'erreur en anglais.
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCALE_COOKIE, type MessageKey } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hashPassword, storePasswordHash } from "@/server/auth/passwords";
import { auditLog, clients, restaurants, sessions, userRestaurants, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  setCookies: [] as { name: string; value: string; options: Record<string, unknown> }[],
  revalidated: [] as string[][],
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

/** Cookie de la requête simulée, décodé comme le fait Next (premier trouvé). */
function requestCookie(name: string): { name: string; value: string } | undefined {
  for (const part of (state.headers.get("cookie") ?? "").split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex !== -1 && part.slice(0, eqIndex).trim() === name) {
      const raw = part.slice(eqIndex + 1).trim();
      let value = raw;
      try {
        value = decodeURIComponent(raw);
      } catch {
        value = raw;
      }
      return { name, value };
    }
  }
  return undefined;
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({
    get: (name: string) => requestCookie(name),
    set: (name: string, value: string, options: Record<string, unknown>) => {
      state.setCookies.push({ name, value, options });
    },
    delete: () => undefined,
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/reglages",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: string[]) => {
    state.revalidated.push(args);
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

const EMPLOYEE_EMAIL = "employe@comptoir.example.com";
const EMPLOYEE_PASSWORD = "employe-mot-de-passe-solide";
const SECOND_RESTAURANT = "Café de la Gare";

let f: AuthFixture;
let employeeId: string;
let restaurantA1: string;
let restaurantA2: string;
let restaurantB: string;
let ipCounter = 0;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const db = f.handle.db;
  // Client A : deux restaurants (gérant multi-restaurants) + un compte limité au 2e.
  const [second] = await db.insert(restaurants).values({ clientId: f.ids.A, name: SECOND_RESTAURANT }).returning();
  restaurantA2 = second!.id;
  const [first] = await db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.name, "Le Comptoir"));
  restaurantA1 = first!.id;
  const [rb] = await db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.clientId, f.ids.B));
  restaurantB = rb!.id;
  const [employee] = await db
    .insert(users)
    .values({ email: EMPLOYEE_EMAIL, name: "Employé Gare", role: "client", clientId: f.ids.A, limitedToRestaurants: true })
    .returning();
  employeeId = employee!.id;
  await db.insert(userRestaurants).values({ userId: employeeId, restaurantId: restaurantA2, clientId: f.ids.A });
  await storePasswordHash(db, employeeId, await hashPassword(f.auth, EMPLOYEE_PASSWORD));
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  state.headers = new Headers();
  state.setCookies = [];
  state.revalidated = [];
  const db = f.handle.db;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ locale: "fr", active: true });
  await db.update(clients).set({ active: true });
  await db.update(restaurants).set({ closingTime: null, openAllDay: false });
});

// --- Outils -------------------------------------------------------------------

type Who = "admin" | "a" | "b" | "employe";

async function loginHeaders(who: Who): Promise<Headers> {
  ipCounter += 1;
  const ip = `198.51.100.${ipCounter % 250}`;
  if (who !== "employe") return f.login(who, ip);
  const result = await f.service.signIn({ email: EMPLOYEE_EMAIL, password: EMPLOYEE_PASSWORD, ip });
  if (!result.ok) throw new Error(result.message);
  return requestHeadersFrom(result.headers);
}
function withLangCookie(headers: Headers, value: string): Headers {
  const cookie = headers.get("cookie");
  return new Headers({ cookie: `${cookie ? `${cookie}; ` : ""}${LOCALE_COOKIE}=${value}` });
}
async function as(who: Who | "anonyme", langCookie?: string) {
  const base = who === "anonyme" ? new Headers() : await loginHeaders(who);
  state.headers = langCookie === undefined ? base : withLangCookie(base, langCookie);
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
async function allLocales(): Promise<Record<string, string>> {
  const rows = await f.handle.db.select({ id: users.id, locale: users.locale }).from(users);
  return Object.fromEntries(rows.map((r) => [r.id, r.locale]));
}
const allFr = () => ({
  [f.ids.admin]: "fr",
  [f.ids.userA]: "fr",
  [f.ids.userB]: "fr",
  [employeeId]: "fr",
});

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
async function render(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

/** Aucun morceau de texte français (≥ 4 caractères) d'une clé dont le français diffère de l'anglais. */
function expectNoFrenchKeys(text: string) {
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const page = normalizeSpaces(text);
  for (const key of Object.keys(fr) as MessageKey[]) {
    if (fr[key] === en[key]) continue;
    for (const piece of fr[key].split(/\{\w+\}/)) {
      const t = normalizeSpaces(piece.trim());
      if (t.length < 4) continue;
      expect(page, `texte français « ${t} » (${key})`).not.toContain(t);
    }
  }
}
/** Lettres accentuées / guillemets français du texte visible, noms saisis retirés. */
function frenchMarks(html: string, userContent: readonly string[]): string[] {
  let text = visible(html).replace(/Français/g, "");
  for (const name of userContent) text = text.split(name).join("");
  return text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}
const USER_CONTENT = ["Le Comptoir", "Boulangerie Martin", SECOND_RESTAURANT, "Gérant A", "Gérant B", "Employé Gare", "Admin Tevee"];

const reglagesPage = async () => (await import("./(client)/reglages/page")).default();
const connexionPage = async () => (await import("./connexion/page")).default();
const reglages = () => import("./(client)/reglages/actions");
const connexion = () => import("./connexion/actions");

async function htmlLang(): Promise<string> {
  const { default: RootLayout } = await import("./layout");
  const html = renderToStaticMarkup(await RootLayout({ params: Promise.resolve({}), children: <p>x</p> }));
  return html.match(/<html[^>]*\blang="([^"]*)"/)![1]!;
}

// --- Isolation ------------------------------------------------------------------

describe("changerLangue : chacun ne change que SA langue", () => {
  it("compte limité à un restaurant (employé) : seule sa ligne change, pas le gérant de son client", async () => {
    await as("employe");
    await (await reglages()).changerLangue(form({ langue: "en", espaceClientId: f.ids.A }));
    expect(await allLocales()).toEqual({ ...allFr(), [employeeId]: "en" });
  });

  it("gérant A : identifiants forgés sous d'autres noms (user, ctx.userId, email) ignorés", async () => {
    await as("a");
    const fd = form({ langue: "en", user: employeeId, "ctx.userId": f.ids.userB, email: EMAILS.b, userId: f.ids.admin });
    await (await reglages()).changerLangue(fd);
    expect(await allLocales()).toEqual({ ...allFr(), [f.ids.userA]: "en" });
  });

  it("admin dans l'espace de A avec un espace forgé (B) : seule la langue de l'admin change", async () => {
    await asAdminIn(f.ids.A);
    await (await reglages()).changerLangue(form({ langue: "en", espaceClientId: f.ids.B, userId: f.ids.userB }));
    expect(await allLocales()).toEqual({ ...allFr(), [f.ids.admin]: "en" });
  });

  it("admin hors de tout espace (action appelée directement) : seule SA langue change", async () => {
    await as("admin");
    await (await reglages()).changerLangue(form({ langue: "en", userId: f.ids.userA }));
    expect(await allLocales()).toEqual({ ...allFr(), [f.ids.admin]: "en" });
  });

  it("compte désactivé après connexion : renvoyé vers la connexion, rien n'est écrit", async () => {
    await as("a");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    expect(await attempt(async () => (await reglages()).changerLangue(form({ langue: "en" })))).toBe("→ /connexion");
    expect(await allLocales()).toEqual(allFr());
  });

  it("client désactivé après connexion : renvoyé vers la connexion, rien n'est écrit", async () => {
    await as("employe");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await attempt(async () => (await reglages()).changerLangue(form({ langue: "en" })))).toBe("→ /connexion");
    expect(await allLocales()).toEqual(allFr());
  });

  it("session expirée : renvoyé vers la connexion, rien n'est écrit", async () => {
    await as("b");
    await f.handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await attempt(async () => (await reglages()).changerLangue(form({ langue: "en" })))).toBe("→ /connexion");
    expect(await allLocales()).toEqual(allFr());
  });

  it("cookie de session forgé : renvoyé vers la connexion, rien n'est écrit", async () => {
    state.headers = new Headers({ cookie: "better-auth.session_token=forge.forge; tevee.langue=en" });
    expect(await attempt(async () => (await reglages()).changerLangue(form({ langue: "en" })))).toBe("→ /connexion");
    expect(await allLocales()).toEqual(allFr());
  });
});

// --- Valeurs forgées ------------------------------------------------------------

const FORGED: readonly [string, string][] = [
  ["EN", "EN"],
  ["Fr", "Fr"],
  ["en-US", "en-US"],
  ["de", "de"],
  ["vide", ""],
  ["espace", " en"],
  ["nul", "fr\u0000"],
  ["nul-en", "en\u0000"],
  ["très longue", "en".repeat(50_000)],
  ["__proto__", "__proto__"],
  ["constructor", "constructor"],
  ["injection", '"><script>alert(1)</script>'],
  ["sql", "en'); UPDATE users SET locale='en' --"],
];

describe("valeurs de langue forgées", () => {
  it.each(FORGED)("Réglages, %s : refusée, aucune écriture, aucune page recalculée", async (_label, value) => {
    await as("a");
    await (await reglages()).changerLangue(form({ langue: value }));
    expect(await allLocales()).toEqual(allFr());
    expect(state.revalidated).toEqual([]);
  });

  it("Réglages : champ absent, fichier, ou deux valeurs (« de » puis « en ») → rien ne change", async () => {
    await as("a");
    const { changerLangue } = await reglages();
    await changerLangue(new FormData());
    const file = new FormData();
    file.set("langue", new Blob(["en"]), "en");
    await changerLangue(file);
    const two = new FormData();
    two.append("langue", "de");
    two.append("langue", "en");
    await changerLangue(two);
    expect(await allLocales()).toEqual(allFr());
  });

  it.each(FORGED)("page de connexion, %s : cookie posé à « fr » uniquement, jamais la valeur reçue", async (_label, value) => {
    await (await connexion()).choisirLangue(form({ langue: value }));
    expect(state.setCookies.map((c) => [c.name, c.value])).toEqual([[LOCALE_COOKIE, "fr"]]);
    expect(await allLocales()).toEqual(allFr());
  });

  it("users.setOwnLocale : tableau, objet, String(« en ») refusés, base intacte", async () => {
    const { getDataAccess, ValidationError } = await import("@/server/auth");
    const ctx = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
    for (const value of [["en"], { toString: () => "en" }, new String("en"), "EN", null, undefined, 1]) {
      await expect(getDataAccess().users.setOwnLocale(ctx, value)).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await allLocales()).toEqual(allFr());
  });

  it("la base refuse toute valeur hors fr / en, même écrite directement", async () => {
    for (const value of ["EN", "en-US", "de", "", " fr", "fr "]) {
      await expect(
        f.handle.db.execute(sql`UPDATE users SET locale = ${value} WHERE id = ${f.ids.userA}`),
      ).rejects.toThrow();
    }
    expect(await allLocales()).toEqual(allFr());
  });
});

// --- <html lang> ----------------------------------------------------------------

describe("<html lang> : jamais autre chose que fr ou en", () => {
  it.each([
    ["en-US", "fr"],
    ["EN", "fr"],
    ["%22en%22", "fr"],
    ["en%00", "fr"],
    ["%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E", "fr"],
    ["%E0%A4%A", "fr"], // encodage invalide
    ["en", "en"],
    ["fr", "fr"],
  ])("pas connecté, cookie %j → lang=%s, rien d'injecté", async (cookie, expected) => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=${cookie}` });
    const { default: RootLayout } = await import("./layout");
    const html = renderToStaticMarkup(await RootLayout({ params: Promise.resolve({}), children: <p>x</p> }));
    expect(html.match(/<html[^>]*\blang="([^"]*)"/)![1]).toBe(expected);
    expect(html).not.toContain("<script");
  });

  it("cookie présent deux fois (« en » puis « de ») : fr ou en, jamais « de »", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=de; ${LOCALE_COOKIE}=en` });
    expect(["fr", "en"]).toContain(await htmlLang());
  });

  it("admin anglophone dans l'espace d'un client francophone, cookie « fr » : en", async () => {
    await setLocale(f.ids.admin, "en");
    await asAdminIn(f.ids.A);
    state.headers = withLangCookie(state.headers, "fr");
    expect(await htmlLang()).toBe("en");
  });

  it("employé anglophone : en ; une fois son compte désactivé, retour au cookie (puis fr)", async () => {
    await setLocale(employeeId, "en");
    await as("employe");
    expect(await htmlLang()).toBe("en");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, employeeId));
    expect(await htmlLang()).toBe("fr");
  });

  it("session expirée + cookie « en » : en (on retombe sur la page de connexion en anglais)", async () => {
    await setLocale(f.ids.userB, "fr");
    await as("b", "en");
    await f.handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) });
    expect(await htmlLang()).toBe("en");
  });
});

// --- Connexion ------------------------------------------------------------------

describe("connexion : la langue enregistrée n'est jamais modifiée", () => {
  it("compte en anglais, cookie « fr » sur la page : reste en anglais après connexion", async () => {
    await setLocale(f.ids.userA, "en");
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=fr`, "x-forwarded-for": "192.0.2.10" });
    const result = await attempt(async () =>
      (await connexion()).seConnecter({ error: null, email: "" }, form({ email: EMAILS.a, password: PASSWORDS.a })),
    );
    expect(result).toBe("→ /ecrans");
    expect(await allLocales()).toEqual({ ...allFr(), [f.ids.userA]: "en" });
  });

  it("compte désactivé, cookie « en » : message anglais unique (rien ne révèle le compte)", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en`, "x-forwarded-for": "192.0.2.11" });
    const { seConnecter } = await connexion();
    const disabled = await seConnecter({ error: null, email: "" }, form({ email: EMAILS.b, password: PASSWORDS.b }));
    const unknown = await seConnecter({ error: null, email: "" }, form({ email: "inconnu@example.com", password: "x".repeat(12) }));
    const empty = await seConnecter({ error: null, email: "" }, form({ email: "", password: "" }));
    for (const r of [disabled, unknown, empty]) expect(r).toMatchObject({ error: "Incorrect email or password." });
  });

  it("cookie forgé (« de ») : message français", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=de`, "x-forwarded-for": "192.0.2.12" });
    const r = await (await connexion()).seConnecter({ error: null, email: "" }, form({ email: EMAILS.a, password: "mauvais-mot-de-passe" }));
    expect(r).toMatchObject({ error: "E-mail ou mot de passe incorrect." });
  });

  it("page de connexion en anglais : titre, champs, boutons ; aucun texte français", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en` });
    const html = await render(connexionPage);
    expectNoFrenchKeys(visible(html));
    expect(frenchMarks(html, [])).toEqual([]);
    const meta = await (await import("./connexion/page")).generateMetadata();
    expect(meta.title).toBe("Sign in — Tevee Screens");
  });
});

// --- Réglages en anglais ----------------------------------------------------------

describe("Réglages en anglais : aucun texte français", () => {
  it("gérant multi-restaurants : 0 screens, 12:00 AM / 12:00 PM / 6:00 AM, sélecteur EN actif", async () => {
    await setLocale(f.ids.userA, "en");
    await f.handle.db.update(restaurants).set({ closingTime: "00:00" }).where(eq(restaurants.id, restaurantA1));
    await f.handle.db.update(restaurants).set({ closingTime: "06:00" }).where(eq(restaurants.id, restaurantA2));
    await as("a");
    const html = await render(reglagesPage);
    expect(html).toContain("My restaurants</h1>");
    expect(html).toContain("0 screens");
    expect(html).toContain("Closes at 12:00 AM (during the night, after midnight)");
    expect(html).toContain("Closes at 6:00 AM (the next morning)");
    expect(html).toContain(`Settings for ${SECOND_RESTAURANT}`);
    const enBtn = html.match(/<button[^>]*value="en"[^>]*>English<\/button>/)?.[0];
    const frBtn = html.match(/<button[^>]*value="fr"[^>]*>Français<\/button>/)?.[0];
    expect(enBtn).toContain('aria-pressed="true"');
    expect(frBtn).toContain('aria-pressed="false"');
    expect(enBtn).toMatch(/min-h-11/);
    expect(frBtn).toMatch(/min-h-11/);
    expectNoFrenchKeys(visible(html));
    expect(frenchMarks(html, USER_CONTENT)).toEqual([]);
    // Libellés accessibles (aria-label) aussi en anglais.
    for (const label of html.match(/aria-label="[^"]*"/g) ?? []) {
      expect(frenchMarks(label.replace(/^aria-label=/, ""), USER_CONTENT), label).toEqual([]);
    }
  });

  it("employé limité à un restaurant : vue « un seul », midi, sans « restaurant » ni français", async () => {
    await setLocale(employeeId, "en");
    await f.handle.db.update(restaurants).set({ closingTime: "12:00" }).where(eq(restaurants.id, restaurantA2));
    await as("employe");
    const html = await render(reglagesPage);
    expect(html).toContain("Closing time of your business</h1>");
    expect(html).toContain("Closes at 12:00 PM");
    expect(html).not.toContain("Le Comptoir</h2>");
    expectNoFrenchKeys(visible(html));
    expect(frenchMarks(html, USER_CONTENT)).toEqual([]);
  });

  it("admin anglophone dans l'espace d'un client mono-restaurant : bandeau, menu, réglages en anglais", async () => {
    await setLocale(f.ids.admin, "en");
    await f.handle.db.update(restaurants).set({ openAllDay: true }).where(eq(restaurants.id, restaurantB));
    await asAdminIn(f.ids.B);
    const html = await render(reglagesPage);
    expect(html).toContain("You are in the space of");
    expect(html).toContain("Boulangerie Martin");
    expect(html).toContain("Open 24/7");
    expectNoFrenchKeys(visible(html));
    expect(frenchMarks(html, USER_CONTENT)).toEqual([]);
  });

  it("français par défaut : réglages multi-restaurants identiques à avant (0 écran, Ferme à 00:00…)", async () => {
    await f.handle.db.update(restaurants).set({ closingTime: "00:00" }).where(eq(restaurants.id, restaurantA1));
    await as("a");
    const html = await render(reglagesPage);
    expect(html).toContain("Mes restaurants</h1>");
    expect(html).toContain("0 écran ·");
    expect(html).toContain("Ferme à 00:00 (dans la nuit, après minuit)");
    expect(html).toContain("Heure de fermeture pas encore indiquée");
    expect(html).toMatch(/<button[^>]*value="fr"[^>]*aria-pressed="true"|<button[^>]*aria-pressed="true"[^>]*value="fr"/);
  });
});

describe("enregistrerRestaurant en anglais : aucune réponse en français, quelle que soit la saisie", () => {
  const idle = { status: "idle" } as const;
  const cases: readonly [string, Record<string, string>][] = [
    ["nom déjà pris", { nom: SECOND_RESTAURANT, fermeture: "" }],
    ["nom vide", { nom: "   ", fermeture: "" }],
    ["nom avec caractère de contrôle", { nom: "Le\u0007Comptoir", fermeture: "" }],
    ["heure 24:00", { fermeture: "24:00" }],
    ["heure avec nul", { fermeture: "01:30\u0000" }],
    ["heure très longue", { fermeture: "1".repeat(10_000) }],
    ["restaurant absent", { restaurantId: "", fermeture: "22:00" }],
    ["restaurant avec nul", { restaurantId: "abc\u0000", fermeture: "22:00" }],
    ["restaurant très long", { restaurantId: "x".repeat(5_000), fermeture: "22:00" }],
    ["restaurant d'un autre client", { restaurantId: "__B__", fermeture: "22:00" }],
    ["espace absent", { espaceClientId: "", fermeture: "22:00" }],
  ];

  it.each(cases)("%s", async (_label, values) => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { enregistrerRestaurant } = await reglages();
    const restaurantId = values.restaurantId === "__B__" ? restaurantB : (values.restaurantId ?? restaurantA1);
    const result = await enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, ...values, restaurantId }));
    expect(result.status).toBe("error");
    const message = (result as { message: string }).message;
    expectNoFrenchKeys(message);
    expect(message).not.toMatch(/[àâçéèêëîïôûùüÿœ«»]/i);
    expect(message.length).toBeGreaterThan(0);
  });

  it("employé anglophone sur le restaurant non attribué de son client : message anglais, rien d'écrit", async () => {
    await setLocale(employeeId, "en");
    await as("employe");
    const { enregistrerRestaurant } = await reglages();
    const result = await enregistrerRestaurant(idle, form({ restaurantId: restaurantA1, fermeture: "22:00", espaceClientId: f.ids.A }));
    expect(result).toMatchObject({ status: "error", message: "Item not found. Reload the page." });
    const [row] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, restaurantA1));
    expect(row!.closingTime).toBeNull();
  });

  it("confirmations en anglais pour minuit et midi", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { enregistrerRestaurant } = await reglages();
    expect(await enregistrerRestaurant(idle, form({ restaurantId: restaurantA1, fermeture: "00:00", espaceClientId: f.ids.A }))).toEqual({
      status: "ok",
      message: "Saved: closes at 12:00 AM.",
    });
    expect(await enregistrerRestaurant(idle, form({ restaurantId: restaurantA1, fermeture: " 12:00 ", espaceClientId: f.ids.A }))).toEqual({
      status: "ok",
      message: "Saved: closes at 12:00 PM.",
    });
  });

  it("la langue suit la personne : B (fr) reçoit du français pendant que A est en anglais", async () => {
    await setLocale(f.ids.userA, "en");
    await as("b", "en");
    const { enregistrerRestaurant } = await reglages();
    expect(await enregistrerRestaurant(idle, form({ restaurantId: restaurantB, fermeture: "25:00", espaceClientId: f.ids.B }))).toMatchObject({
      status: "error",
      message: "Indiquez une heure au format HH:MM (ex. 22:30).",
    });
  });
});
