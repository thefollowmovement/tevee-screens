// T16a : choix de la langue et pages traduites (connexion, navigation,
// Réglages), de bout en bout (page → garde → session better-auth → base
// PGlite). Seuls `next/headers`, `next/navigation`, `next/cache` et
// `next/font` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { LOCALE_COOKIE, type MessageKey } from "@/i18n";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, restaurants, sessions, users } from "@/server/db/schema";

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

/** Cookie `name` de la requête simulée (premier trouvé), comme `cookies().get` de Next. */
function requestCookie(name: string): { name: string; value: string } | undefined {
  for (const part of (state.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return { name, value: part.slice(eq + 1).trim() };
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

let f: AuthFixture;
let ipCounter = 0;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  state.headers = new Headers();
  state.setCookies = [];
  state.revalidated = [];
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  await f.handle.db.update(users).set({ locale: "fr" });
});

// --- Outils -------------------------------------------------------------------

/** Connexion de test (adresse IP différente à chaque fois : le limiteur ne gêne pas). */
async function login(who: "admin" | "a" | "b"): Promise<Headers> {
  ipCounter += 1;
  return f.login(who, `203.0.113.${ipCounter % 250}`);
}
function withLangCookie(headers: Headers, value: string): Headers {
  const cookie = headers.get("cookie");
  return new Headers({ cookie: `${cookie ? `${cookie}; ` : ""}${LOCALE_COOKIE}=${value}` });
}
async function as(who: "anonyme" | "admin" | "a" | "b", langCookie?: string) {
  const base = who === "anonyme" ? new Headers() : await login(who);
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
    .replace(/&nbsp;/g, "\u00a0")
    .replace(/&amp;/g, "&");
async function render(run: () => unknown): Promise<string> {
  const result = await attempt(async () => run());
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
/** Texte visible (balises retirées, espaces regroupés). */
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

/**
 * Aucun texte français des groupes de clés donnés dans `html` : pour chaque
 * clé dont le français diffère de l'anglais, chaque morceau fixe du texte
 * français (autour des `{paramètres}`) de 4 caractères ou plus est absent.
 */
function expectNoFrench(html: string, prefixes: readonly string[]) {
  // Comparaison à la sorte d'espace près, des deux côtés (T101a) : un texte français
  // écrit en dur avec l'espace ordinaire (ou insécable) avant « ; : ? ! » est vu aussi.
  const page = normalizeSpaces(html);
  const checked: string[] = [];
  for (const key of Object.keys(fr) as MessageKey[]) {
    if (!prefixes.some((p) => key.startsWith(p))) continue;
    if (fr[key] === en[key]) continue;
    for (const piece of fr[key].split(/\{\w+\}/)) {
      const text = normalizeSpaces(piece.trim());
      if (text.length < 4) continue;
      checked.push(text);
      expect(page, `texte français « ${text} » (${key})`).not.toContain(text);
    }
  }
  expect(checked.length).toBeGreaterThan(5);
}

/** Lettres accentuées françaises dans le texte visible, une fois retirés les noms saisis. */
function frenchAccents(html: string, userContent: readonly string[]): string[] {
  let text = visible(html).replace(/Français/g, "");
  for (const name of userContent) text = text.split(name).join("");
  return text.match(/[àâçéèêëîïôûùüÿœ«»]/gi) ?? [];
}

const connexionPage = async () => (await import("./connexion/page")).default();
const reglagesPage = async () => (await import("./(client)/reglages/page")).default();
const connexion = () => import("./connexion/actions");
const reglages = () => import("./(client)/reglages/actions");

// --- Page de connexion ---------------------------------------------------------

describe("/connexion : sélecteur FR / EN", () => {
  it("sans cookie : français, bouton « Français » actif, vrais <button> ≥ 44 px", async () => {
    const html = await render(connexionPage);
    expect(html).toContain("Connexion</h1>");
    expect(html).toContain("Gérez les écrans de votre commerce.");
    expect(html).toMatch(/<label[^>]*for="email"[^>]*>E-mail<\/label>/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Se connecter<\/button>/);
    const fr = html.match(/<button[^>]*value="fr"[^>]*>Français<\/button>/)?.[0];
    const enBtn = html.match(/<button[^>]*value="en"[^>]*>English<\/button>/)?.[0];
    expect(fr).toBeDefined();
    expect(enBtn).toBeDefined();
    expect(fr).toContain('aria-pressed="true"');
    expect(fr).toContain('lang="fr"');
    expect(fr).toContain('type="submit"');
    expect(fr).toContain('name="langue"');
    expect(fr).toContain("min-h-11");
    expect(enBtn).toContain('aria-pressed="false"');
    expect(enBtn).toContain('lang="en"');
    expect(enBtn).toContain("min-h-11");
    // Groupe nommé « Langue » pour les lecteurs d'écran.
    expect(html).toMatch(/<fieldset[^>]*>\s*<legend[^>]*>Langue<\/legend>/);
  });

  it("cookie « en » : toute la page en anglais, « English » actif, aucun texte français", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en` });
    const html = await render(connexionPage);
    expect(html).toContain("Sign in</h1>");
    expect(html).toContain("Manage the screens of your business.");
    expect(html).toMatch(/<label[^>]*for="email"[^>]*>Email<\/label>/);
    expect(html).toMatch(/<label[^>]*for="password"[^>]*>Password<\/label>/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Sign in<\/button>/);
    expect(html).toMatch(/<legend[^>]*>Language<\/legend>/);
    expect(html.match(/<button[^>]*value="en"[^>]*>/)![0]).toContain('aria-pressed="true"');
    expect(html.match(/<button[^>]*value="fr"[^>]*>/)![0]).toContain('aria-pressed="false"');
    expectNoFrench(html, ["login.", "language.legend"]);
    expect(frenchAccents(html, [])).toEqual([]);
  });

  it.each(["de", "EN", "", "en-US", "<b>"])("cookie invalide %j → français", async (value) => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=${value}` });
    const html = await render(connexionPage);
    expect(html).toContain("Connexion</h1>");
    expect(html.match(/<button[^>]*value="fr"[^>]*>/)![0]).toContain('aria-pressed="true"');
  });

  it("déjà connecté : redirigé comme avant, quel que soit le cookie", async () => {
    await as("a", "en");
    expect(await render(connexionPage)).toBe("→ /ecrans");
  });
});

describe("choisirLangue (page de connexion)", () => {
  it("« en » : cookie posé (fr/en seulement, Path=/, SameSite=Lax, HttpOnly), aucune écriture en base", async () => {
    const before = await allLocales();
    await (await connexion()).choisirLangue(form({ langue: "en" }));
    expect(state.setCookies).toHaveLength(1);
    const [cookie] = state.setCookies;
    expect(cookie!.name).toBe(LOCALE_COOKIE);
    expect(cookie!.value).toBe("en");
    expect(cookie!.options).toMatchObject({ path: "/", sameSite: "lax", httpOnly: true });
    expect(cookie!.options.maxAge).toBeGreaterThan(0);
    // Page et layouts recalculés (sinon la page affichée ne change pas).
    expect(state.revalidated).toContainEqual(["/", "layout"]);
    expect(await allLocales()).toEqual(before);
  });

  it.each([["de"], ["EN"], [""], ["en; Path=/admin"], ["fr"]])("valeur %j → cookie « fr »", async (value) => {
    await (await connexion()).choisirLangue(form({ langue: value }));
    expect(state.setCookies.map((c) => c.value)).toEqual(["fr"]);
  });

  it("champ absent → cookie « fr »", async () => {
    await (await connexion()).choisirLangue(new FormData());
    expect(state.setCookies.map((c) => c.value)).toEqual(["fr"]);
  });

  it("connecté : le cookie ne change PAS la langue enregistrée", async () => {
    await as("a");
    await (await connexion()).choisirLangue(form({ langue: "en" }));
    expect((await allLocales())[f.ids.userA]).toBe("fr");
  });
});

describe("seConnecter : message d'erreur dans la langue de la page", () => {
  const initial = { error: null, email: "" };

  it("cookie « en » : mauvais mot de passe → message anglais (rendu par code)", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en`, "x-forwarded-for": "198.51.100.40" });
    const result = await (await connexion()).seConnecter(initial, form({ email: EMAILS.b, password: "mauvais" }));
    expect(result).toEqual({ error: "Incorrect email or password.", email: EMAILS.b });
  });

  it("sans cookie : message français inchangé", async () => {
    const result = await (await connexion()).seConnecter(initial, form({ email: EMAILS.b, password: "mauvais" }));
    expect(result.error).toBe("E-mail ou mot de passe incorrect.");
  });

  it("connexion réussie avec cookie « en » : la langue enregistrée (fr) n'est pas écrasée et fait foi", async () => {
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en` });
    expect(
      await attempt(async () => (await connexion()).seConnecter(initial, form({ email: EMAILS.a, password: PASSWORDS.a }))),
    ).toBe("→ /ecrans");
    expect((await allLocales())[f.ids.userA]).toBe("fr");
    // Une fois connecté (cookie de session + cookie « en ») : la page est en français.
    await as("a", "en");
    const html = await render(reglagesPage);
    expect(html).toContain("Heure de fermeture de votre commerce</h1>");
  });
});

// --- <html lang> -------------------------------------------------------------------

describe("<html lang> selon la langue courante", () => {
  async function htmlLang(): Promise<string> {
    const { default: RootLayout } = await import("./layout");
    const html = renderToStaticMarkup(await RootLayout({ params: Promise.resolve({}), children: <p>x</p> }));
    return html.match(/<html[^>]*\blang="([^"]*)"/)![1]!;
  }

  it("pas connecté : cookie, sinon français (valeur invalide → fr)", async () => {
    expect(await htmlLang()).toBe("fr");
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=en` });
    expect(await htmlLang()).toBe("en");
    state.headers = new Headers({ cookie: `${LOCALE_COOKIE}=xx` });
    expect(await htmlLang()).toBe("fr");
  });

  it("connecté : la langue enregistrée de l'utilisateur, pas le cookie", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    expect(await htmlLang()).toBe("en");
    await as("a", "fr");
    expect(await htmlLang()).toBe("en");
    await setLocale(f.ids.userA, "fr");
    await as("a", "en");
    expect(await htmlLang()).toBe("fr");
  });

  it("admin dans l'espace d'un client anglophone : garde SA langue (fr)", async () => {
    await setLocale(f.ids.userA, "en");
    await asAdminIn(f.ids.A);
    expect(await htmlLang()).toBe("fr");
  });
});

// --- Navigation -------------------------------------------------------------------

describe("navigation traduite", () => {
  it("espace admin en anglais : menu, équipe, déconnexion ; en français par défaut", async () => {
    const { default: AdminLayout } = await import("./admin/layout");
    await as("admin");
    const frHtml = await render(() => AdminLayout({ children: <p>contenu</p> }));
    for (const text of ["Vue d'ensemble", "Clients", "Écarts avec Xibo", "Journal", "Équipe Tevee", "Se déconnecter", 'aria-label="Menu principal"']) {
      expect(frHtml).toContain(text);
    }
    await setLocale(f.ids.admin, "en");
    const html = await render(() => AdminLayout({ children: <p>contenu</p> }));
    for (const text of ["Overview", "Clients", "Differences with Xibo", "Activity log", "Tevee team", "Sign out", 'aria-label="Main menu"']) {
      expect(html).toContain(text);
    }
    expectNoFrench(html, ["nav.", "shell."]);
    expect(frenchAccents(html, ["Admin Tevee"])).toEqual([]);
  });

  it("admin anglophone dans l'espace d'un client francophone : bandeau et menu en anglais, nom du client intact", async () => {
    await setLocale(f.ids.admin, "en");
    await asAdminIn(f.ids.A);
    const html = await render(reglagesPage);
    expect(html).toMatch(/You are in the space of <strong[^>]*>Le Comptoir<\/strong>/);
    expect(html).toContain('aria-label="Client space open"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Leave<\/button>/);
    for (const text of ["My screens", "Express broadcast", "Campaigns", "Schedule", "Media library"]) {
      expect(html).toContain(text);
    }
    expectNoFrench(html, ["nav.client.", "shell.", "banner.", "settings.", "restaurantForm.", "language."]);
  });

  it("client francophone dans l'espace ouvert par un admin anglophone : le client reste en français chez lui", async () => {
    await setLocale(f.ids.admin, "en");
    await as("a");
    const html = await render(reglagesPage);
    expect(html).toContain("Mes écrans");
    expect(html).toContain("Se déconnecter");
  });
});

// --- Réglages ---------------------------------------------------------------------

describe("Réglages : choix de la langue", () => {
  it("français : section « Langue », « Français » actif", async () => {
    await as("b");
    const html = await render(reglagesPage);
    const section = html.slice(html.indexOf('data-testid="reglage-langue"'));
    expect(section).toContain("Langue</h2>");
    expect(section).toContain("Langue de l'interface, pour votre compte seulement.");
    expect(section.match(/<button[^>]*value="fr"[^>]*>/)![0]).toContain('aria-pressed="true"');
    expect(section.match(/<button[^>]*value="en"[^>]*>/)![0]).toContain('aria-pressed="false"');
    // Commerce à un seul restaurant : toujours sans le mot « restaurant ».
    expect(visible(html).toLowerCase()).not.toContain("restaurant");
  });

  it("anglais (un seul restaurant) : page entière en anglais, aucun texte français", async () => {
    await f.handle.db.update(restaurants).set({ closingTime: "01:30" }).where(eq(restaurants.clientId, f.ids.B));
    await setLocale(f.ids.userB, "en");
    await as("b");
    const html = await render(reglagesPage);
    expect(html).toContain("Closing time of your business</h1>");
    expect(html).toContain("Closes at 1:30\u00a0AM (during the night, after midnight)");
    expect(html).toContain("← My screens");
    expect(html).toMatch(/>Save<\/button>/);
    expect(html).toContain("Clear time");
    expect(html).toContain("Open 24/7");
    expect(html).toContain("Language</h2>");
    expect(html.match(/<button[^>]*value="en"[^>]*>/)![0]).toContain('aria-pressed="true"');
    expectNoFrench(html, ["nav.client.", "shell.", "settings.", "restaurantForm.", "language."]);
    expect(frenchAccents(html, ["Gérant B", "Boulangerie Martin"])).toEqual([]);
    expect(visible(html).toLowerCase()).not.toContain("restaurant");
    await f.handle.db.update(restaurants).set({ closingTime: null }).where(eq(restaurants.clientId, f.ids.B));
  });

  it("anglais (plusieurs restaurants) : nombres d'écrans, heures et libellés anglais ; noms saisis intacts", async () => {
    const [extra] = await f.handle.db
      .insert(restaurants)
      .values({ clientId: f.ids.A, name: "Château d'Eau", closingTime: "06:00" })
      .returning();
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const html = await render(reglagesPage);
      expect(html).toContain("My restaurants</h1>");
      expect(html).toContain("Château d'Eau");
      expect(visible(html)).toContain("0 screens · Closes at 6:00 AM (the next morning)");
      expect(visible(html)).toContain("0 screens · Closing time not set yet");
      expect(html).toContain('aria-label="Settings for Château d');
      expect(html).toMatch(/<label[^>]*>Name<input/);
      expectNoFrench(html, ["nav.client.", "shell.", "settings.", "restaurantForm.", "language."]);
      expect(frenchAccents(html, ["Gérant A", "Le Comptoir", "Château d'Eau"])).toEqual([]);
    } finally {
      await f.handle.db.delete(restaurants).where(eq(restaurants.id, extra!.id));
    }
  });
});

describe("changerLangue (Réglages)", () => {
  it("commerçant A → anglais : seule SA langue change, effet immédiat (pages recalculées)", async () => {
    await as("a");
    await (await reglages()).changerLangue(form({ langue: "en" }));
    expect(await allLocales()).toEqual({ [f.ids.admin]: "fr", [f.ids.userA]: "en", [f.ids.userB]: "fr" });
    expect(state.revalidated).toContainEqual(["/", "layout"]);
    const html = await render(reglagesPage);
    expect(html).toContain("Closing time of your business</h1>");
    // B, d'un autre client, reste en français.
    await as("b");
    expect(await render(reglagesPage)).toContain("Heure de fermeture de votre commerce</h1>");
  });

  it("aucun champ ne permet de viser un autre utilisateur (identifiants forgés ignorés)", async () => {
    await as("a");
    await (await reglages()).changerLangue(
      form({ langue: "en", userId: f.ids.userB, id: f.ids.userB, espaceClientId: f.ids.B }),
    );
    expect(await allLocales()).toEqual({ [f.ids.admin]: "fr", [f.ids.userA]: "en", [f.ids.userB]: "fr" });
  });

  it("admin dans l'espace de A : change SA langue, pas celle du commerçant A", async () => {
    await asAdminIn(f.ids.A);
    await (await reglages()).changerLangue(form({ langue: "en", espaceClientId: f.ids.A }));
    expect(await allLocales()).toEqual({ [f.ids.admin]: "en", [f.ids.userA]: "fr", [f.ids.userB]: "fr" });
  });

  it.each([["de"], ["EN"], [""], ["fr;en"]])("valeur %j : rien ne change", async (value) => {
    await as("a");
    await (await reglages()).changerLangue(form({ langue: value }));
    expect(Object.values(await allLocales())).toEqual(["fr", "fr", "fr"]);
    expect(state.revalidated).toEqual([]);
  });

  it("non connecté : renvoyé vers la connexion, rien n'est écrit", async () => {
    expect(await attempt(async () => (await reglages()).changerLangue(form({ langue: "en" })))).toBe("→ /connexion");
    expect(Object.values(await allLocales())).toEqual(["fr", "fr", "fr"]);
  });
});

describe("enregistrerRestaurant : messages par code, dans la langue de la personne", () => {
  const idle = { status: "idle" } as const;
  async function restaurantOf(clientId: string): Promise<string> {
    const [row] = await f.handle.db.select({ id: restaurants.id }).from(restaurants).where(eq(restaurants.clientId, clientId));
    return row!.id;
  }

  it("anglais : autre onglet, introuvable, heure invalide, nom trop long, puis confirmation", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { enregistrerRestaurant } = await reglages();
    const mine = await restaurantOf(f.ids.A);
    const other = await restaurantOf(f.ids.B);
    expect(await enregistrerRestaurant(idle, form({ restaurantId: mine, fermeture: "22:00", espaceClientId: f.ids.B }))).toEqual({
      status: "error",
      message: "You switched to another space in another tab. Reload the page.",
    });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: other, fermeture: "22:00", espaceClientId: f.ids.A })),
    ).toMatchObject({ status: "error", message: "Item not found. Reload the page." });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: mine, fermeture: "25:00", espaceClientId: f.ids.A })),
    ).toMatchObject({ status: "error", message: "Enter a time in the HH:MM format (e.g. 22:30)." });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: mine, nom: "x".repeat(101), fermeture: "", espaceClientId: f.ids.A })),
    ).toMatchObject({ status: "error", message: "The restaurant name must be between 1 and 100 characters long." });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: mine, fermeture: "01:30", espaceClientId: f.ids.A })),
    ).toEqual({ status: "ok", message: "Saved: closes at 1:30\u00a0AM." });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: mine, fermeture: "01:30", ouvert24h: "1", espaceClientId: f.ids.A })),
    ).toEqual({ status: "ok", message: "Saved: open 24/7." });
    expect(
      await enregistrerRestaurant(idle, form({ restaurantId: mine, fermeture: "", espaceClientId: f.ids.A })),
    ).toEqual({ status: "ok", message: "Saved: closing time cleared." });
  });

  it("le restaurant d'un autre client reste intact (isolation inchangée en anglais)", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const other = await restaurantOf(f.ids.B);
    const [before] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, other));
    await (await reglages()).enregistrerRestaurant(idle, form({ restaurantId: other, nom: "Piraté", fermeture: "02:00", espaceClientId: f.ids.A }));
    const [after] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, other));
    expect(after).toEqual(before);
  });
});
