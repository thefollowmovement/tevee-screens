// T16b1 : pages du commerçant et du gérant en anglais (Mes écrans, modifier un
// écran / publier, médiathèque, alertes), de bout en bout (page → garde →
// session better-auth → base PGlite). Même montage que langue.t16a.test.tsx.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { normalizeSpaces } from "@/i18n/spaces";
import { LOCALE_COOKIE, type MessageKey } from "@/i18n";
import {
  createAuthFixture,
  type AuthFixture,
} from "@/server/auth/auth-test-helpers";
import {
  alerts,
  auditLog,
  media,
  restaurants,
  screenItems,
  screens,
  sessions,
  users,
  userRestaurants,
} from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  setCookies: [] as {
    name: string;
    value: string;
    options: Record<string, unknown>;
  }[],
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
function requestCookie(
  name: string,
): { name: string; value: string } | undefined {
  for (const part of (state.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name)
      return { name, value: part.slice(eq + 1).trim() };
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
  default: () => ({
    className: "police-albert",
    variable: "variable-albert",
    style: {},
  }),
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
  await seed();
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
  return new Headers({
    cookie: `${cookie ? `${cookie}; ` : ""}${LOCALE_COOKIE}=${value}`,
  });
}
async function as(who: "anonyme" | "admin" | "a" | "b", langCookie?: string) {
  const base = who === "anonyme" ? new Headers() : await login(who);
  state.headers =
    langCookie === undefined ? base : withLangCookie(base, langCookie);
}
async function setLocale(userId: string, locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, userId));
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
const visible = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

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

// --- Données : client A (Vitrine en ligne, Terrasse hors ligne, un média, une alerte) ; client B (Four) ---
const ids = { vitrine: "", terrasse: "", fourB: "", mediaA: "", mediaB: "" };
async function seed() {
  const { db } = f.handle;
  const now = Date.now();
  const screen = async (
    clientId: string,
    name: string,
    n: number,
    online: boolean,
    lastSeenAt: Date,
  ) =>
    (
      await db
        .insert(screens)
        .values({
          clientId,
          name,
          xiboDisplayId: n,
          online,
          lastSeenAt,
          mediaStatus: "up_to_date",
        })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(
    f.ids.A,
    "Vitrine",
    1,
    true,
    new Date(now - 30_000),
  );
  ids.terrasse = await screen(
    f.ids.A,
    "Terrasse",
    2,
    false,
    new Date(now - 2 * 3_600_000),
  );
  ids.fourB = await screen(
    f.ids.B,
    "Four secret B",
    3,
    true,
    new Date(now - 30_000),
  );
  ids.mediaA = (
    await db
      .insert(media)
      .values({
        clientId: f.ids.A,
        name: "Promo cafe",
        type: "image",
        sizeBytes: 2_500_000,
        mimeType: "image/png",
        xiboMediaId: 7,
      })
      .returning()
  )[0]!.id;
  ids.mediaB = (
    await db
      .insert(media)
      .values({
        clientId: f.ids.B,
        name: "Media secret B",
        type: "image",
        sizeBytes: 10,
        mimeType: "image/png",
      })
      .returning()
  )[0]!.id;
  await db
    .insert(screenItems)
    .values({ screenId: ids.vitrine, mediaId: ids.mediaA, position: 0 });
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "screen_offline",
    message: "Terrasse (Xibo) ne répond plus",
    targetType: "screen",
    targetId: ids.terrasse,
    details: { screenId: ids.terrasse },
    createdAt: new Date("2026-10-25T00:30:00Z"),
  });
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "job_failed",
    message: "upload_media : erreur HTTP 500 de Xibo",
    targetType: "media",
    targetId: ids.mediaA,
    details: { jobType: "upload_media", mediaId: ids.mediaA },
  });
}

/** Clés des domaines traduits par T16b1. */
const T16B1_PREFIXES = [
  "count.",
  "restaurantFilter.",
  "screenState.",
  "lastContact.",
  "capture.",
  "screens.",
  "editScreen.",
  "step.",
  "publishStep.",
  "publication.",
  "editor.",
  "drop.",
  "media.",
  "mediaState.",
  "mediaActions.",
  "import.",
  "alerts.",
  "alert.",
] as const;
/** Noms saisis (jamais traduits) : retirés avant de chercher des lettres françaises. */
const NAMES = [
  "Le Comptoir",
  "Gérant A",
  "Vitrine",
  "Terrasse",
  "Promo cafe",
  "Salle",
  "Admin Tevee",
];

const ecransPage = async () =>
  (await import("./(client)/ecrans/page")).default({});
const ecranPage = async (id: string) =>
  (await import("./(client)/ecrans/[id]/page")).default({
    params: Promise.resolve({ id }),
  } as never);
const mediathequePage = async () =>
  (await import("./(client)/mediatheque/page")).default({});
const alertesPage = async () =>
  (await import("./(client)/alertes/page")).default();

async function englishPages(): Promise<Record<string, string>> {
  return {
    ecrans: await render(ecransPage),
    ecran: await render(() => ecranPage(ids.vitrine)),
    mediatheque: await render(mediathequePage),
    alertes: await render(alertesPage),
  };
}

function expectEnglish(pages: Record<string, string>) {
  for (const [name, html] of Object.entries(pages)) {
    expect(html.startsWith("→") || html === "404", `${name} rendue`).toBe(
      false,
    );
    expectNoFrench(html, T16B1_PREFIXES);
    expect(frenchAccents(html, NAMES), `${name} : lettres françaises`).toEqual(
      [],
    );
    // Mots-témoins de l'interface française.
    expect(visible(html), name).not.toMatch(
      /\b(écrans?|Publier|Médiathèque|Modifier|Alertes|Aucun|Rechercher)\b/,
    );
    // Jamais de mot technique ni de donnée d'un autre client.
    expect(html, name).not.toMatch(/xibo|HTTP 500/i);
    expect(html, name).not.toContain("secret B");
  }
}

describe("T16b1 : commerçant réglé en anglais", () => {
  it("Mes écrans, modifier un écran, médiathèque, alertes : entièrement en anglais, sans donnée d'un autre client", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const pages = await englishPages();
    expectEnglish(pages);
    expect(pages.ecrans).toContain("My screens</h1>");
    expect(visible(pages.ecrans)).toContain(
      "2 screens · 1 up to date · 1 offline",
    );
    expect(visible(pages.ecrans)).toContain("Online · up to date");
    expect(visible(pages.ecrans)).toContain("Playing 1 item");
    expect(visible(pages.ecrans)).toMatch(
      /Screen “Terrasse” hasn't responded for 2 hr/,
    );
    expect(visible(pages.ecran)).toContain("Edit screen “Vitrine”");
    expect(visible(pages.ecran)).toContain("Publish to screen");
    expect(visible(pages.ecran)).toContain("Not published yet.");
    expect(visible(pages.ecran)).toContain("Sent to the server");
    expect(visible(pages.mediatheque)).toContain("Media library");
    expect(visible(pages.mediatheque)).toContain("2.4 MB");
    // Date d'alerte au format anglais, heure de Paris (25 oct. 2026 02:30 heure d'été).
    expect(visible(pages.alertes)).toContain("Since Oct 25, 2026, 2:30 AM");
    expect(visible(pages.alertes)).toContain(
      "Sending the file “Promo cafe” to your screens didn't work.",
    );
  });

  it("la langue de la requête (donc <html lang>) suit le compte : en", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const { getRequestLocale } = await import("@/server/i18n/request");
    expect(await getRequestLocale()).toBe("en");
  });

  it("messages des actions traduits : capture introuvable, autre onglet, média d'un autre client", async () => {
    await setLocale(f.ids.userA, "en");
    await as("a");
    const ecrans = await import("./(client)/ecrans/actions");
    const editeur = await import("./(client)/ecrans/[id]/actions");
    const mediatheque = await import("./(client)/mediatheque/actions");
    const idle = { status: "idle" as const, message: null };
    expect(
      await ecrans.rafraichirCapture(
        idle,
        form({ screenId: ids.fourB, espaceClientId: f.ids.A }),
      ),
    ).toEqual({
      status: "error",
      message: "Screen not found. Reload the page.",
    });
    expect(
      await editeur.ajouterMedia(
        idle,
        form({
          screenId: ids.vitrine,
          mediaId: ids.mediaA,
          espaceClientId: f.ids.B,
        }),
      ),
    ).toEqual({ status: "error", message: en["error.otherTab"] });
    const other = await editeur.ajouterMedia(
      idle,
      form({
        screenId: ids.vitrine,
        mediaId: ids.mediaB,
        espaceClientId: f.ids.A,
      }),
    );
    expect(other.status).toBe("error");
    expect(other.message).toBe(en["editor.notFound"]);
    const del = await mediatheque.supprimerMedia(
      { status: "idle" },
      form({ mediaId: ids.mediaB, espaceClientId: f.ids.A }),
    );
    expect(del).toEqual({
      status: "error",
      message: en["mediaActions.notFound"],
    });
    const order = await editeur.reordonnerElements(
      idle,
      form({ screenId: ids.vitrine, espaceClientId: f.ids.A, itemIds: "x" }),
    );
    expect(order.message).not.toMatch(/[àâçéèêëîïôûùü«»]/);
    // T39 : liste périmée → « rechargez la page », pas « vérifiez votre saisie ».
    expect(order.message).toBe(en["editor.orderInvalid"]);
  });
});

describe("T16b1 : gérant (compte limité à un restaurant) réglé en anglais", () => {
  it("4 pages en anglais, rien d'un autre restaurant, refus « utilisé ailleurs » en anglais", async () => {
    const { db } = f.handle;
    const [salle] = await db
      .insert(restaurants)
      .values({ clientId: f.ids.A, name: "Salle" })
      .returning();
    const [comptoir] = await db
      .select()
      .from(restaurants)
      .where(eq(restaurants.clientId, f.ids.A))
      .limit(1);
    await db
      .update(screens)
      .set({ restaurantId: salle!.id })
      .where(eq(screens.id, ids.terrasse));
    await db
      .update(screens)
      .set({ restaurantId: comptoir!.id })
      .where(eq(screens.id, ids.vitrine));
    // Vrai gérant (T15c1) : limité au restaurant « Salle » ; Vitrine (Le Comptoir) n'est pas à lui.
    await db
      .update(users)
      .set({ limitedToRestaurants: true })
      .where(eq(users.id, f.ids.userA));
    await db
      .insert(userRestaurants)
      .values({
        userId: f.ids.userA,
        restaurantId: salle!.id,
        clientId: f.ids.A,
      });
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const pages = {
        ecrans: await render(ecransPage),
        ecran: await render(() => ecranPage(ids.terrasse)),
        mediatheque: await render(mediathequePage),
        alertes: await render(alertesPage),
      };
      expectEnglish(pages);
      expect(pages.ecrans).toContain("My screens</h1>");
      expect(visible(pages.ecrans)).toContain(
        "1 screen · 0 up to date · 1 offline",
      );
      expect(visible(pages.ecran)).toContain("Edit screen “Terrasse”");
      // Rien d'un autre restaurant : ni l'écran Vitrine, ni sa page.
      for (const html of [pages.ecrans, pages.alertes])
        expect(html).not.toContain("Vitrine");
      expect(await render(() => ecranPage(ids.vitrine))).toBe("404");
      // Le média est aussi utilisé sur Vitrine (autre restaurant) : refus en anglais.
      const mediatheque = await import("./(client)/mediatheque/actions");
      const refus = await mediatheque.supprimerMedia(
        { status: "idle" },
        form({ mediaId: ids.mediaA, espaceClientId: f.ids.A }),
      );
      expect(refus).toEqual({
        status: "error",
        message: en["mediaError.usedElsewhere"],
      });
    } finally {
      await db
        .delete(userRestaurants)
        .where(eq(userRestaurants.userId, f.ids.userA));
      await db
        .update(users)
        .set({ limitedToRestaurants: false })
        .where(eq(users.id, f.ids.userA));
      await db
        .update(screens)
        .set({ restaurantId: comptoir!.id })
        .where(eq(screens.id, ids.terrasse));
      await db.delete(restaurants).where(eq(restaurants.id, salle!.id));
    }
  });

  it("gérant de plusieurs restaurants : sections et filtre par restaurant en anglais", async () => {
    const { db } = f.handle;
    const [salle] = await db
      .insert(restaurants)
      .values({ clientId: f.ids.A, name: "Salle" })
      .returning();
    const [comptoir] = await db
      .select()
      .from(restaurants)
      .where(eq(restaurants.clientId, f.ids.A))
      .limit(1);
    await db
      .update(screens)
      .set({ restaurantId: salle!.id })
      .where(eq(screens.id, ids.terrasse));
    await db
      .update(screens)
      .set({ restaurantId: comptoir!.id })
      .where(eq(screens.id, ids.vitrine));
    await db
      .update(users)
      .set({ limitedToRestaurants: true })
      .where(eq(users.id, f.ids.userA));
    await db.insert(userRestaurants).values([
      { userId: f.ids.userA, restaurantId: salle!.id, clientId: f.ids.A },
      { userId: f.ids.userA, restaurantId: comptoir!.id, clientId: f.ids.A },
    ]);
    try {
      await setLocale(f.ids.userA, "en");
      await as("a");
      const pages = await englishPages();
      expectEnglish(pages);
      const text = visible(pages.ecrans);
      expect(text).toContain("All restaurants");
      expect(text).toContain("Salle 1 screen");
      expect(text).toContain("My restaurants and closing times");
      expect(pages.ecrans).toContain('aria-label="Filter by restaurant"');
    } finally {
      await db
        .delete(userRestaurants)
        .where(eq(userRestaurants.userId, f.ids.userA));
      await db
        .update(users)
        .set({ limitedToRestaurants: false })
        .where(eq(users.id, f.ids.userA));
      await db
        .update(screens)
        .set({ restaurantId: comptoir!.id })
        .where(eq(screens.id, ids.terrasse));
      await db.delete(restaurants).where(eq(restaurants.id, salle!.id));
    }
  });
});

describe("T16b1 : compte en français inchangé", () => {
  it("Mes écrans et alertes en français, comme avant", async () => {
    await as("a");
    const html = await render(ecransPage);
    expect(html).toContain("Mes écrans</h1>");
    expect(visible(html)).toContain("2 écrans · 1 à jour · 1 hors ligne");
    expect(visible(html)).toContain("Diffuse 1 élément");
    const alertes = visible(await render(alertesPage));
    expect(alertes).toContain("Depuis le 25/10/2026 02:30");
    expect(alertes).toContain(
      "L'envoi du média « Promo cafe » vers vos écrans n'a pas abouti.",
    );
  });
});

describe("translatePlural : repli et nombre formaté (reprise T16a)", () => {
  it("« 1 234 écrans » / « 1,234 screens », 0 au singulier en français", async () => {
    const { translatePlural } = await import("@/i18n");
    expect(
      translatePlural("fr", "count.screens", 1234).replace(/\s/g, " "),
    ).toBe("1 234 écrans");
    expect(translatePlural("en", "count.screens", 1234)).toBe("1,234 screens");
    expect(translatePlural("fr", "count.screens", 0)).toBe("0 écran");
    expect(translatePlural("en", "count.screens", 1)).toBe("1 screen");
    // Langue inconnue (valeur abîmée) : repli sur le français.
    expect(translatePlural("de" as never, "count.screens", 3)).toBe("3 écrans");
  });
});
