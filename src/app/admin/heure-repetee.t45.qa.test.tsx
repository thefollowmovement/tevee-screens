// T45 — tests QA (cas limites) : heure répétée d'octobre d'autres années, vue
// depuis l'espace d'un client, dates de part et d'autre de l'heure répétée sur
// un même écran, alerte et écart non doublés, noms contenant « {time} » ou
// « {season} » (jamais interprétés), isolation des clients. Pages → garde →
// session better-auth → base PGlite ; seuls les modules `next/*` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { adminDateTime, parisTimeTemplate, repeatedHourPrefix } from "@/server/admin/format";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, clients, jobs, screens, sessions, users } from "@/server/db/schema";
import { formatPeriodDate, withRepeatedHourSeason } from "@/server/publish/period";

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
    throw new Error("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let screenA: string;
let screenB: string;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  screenA = (await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 }).returning())[0]!.id;
  screenB = (await db.insert(screens).values({ clientId: f.ids.B, name: "Fournil", xiboDisplayId: 2 }).returning())[0]!.id;
});
afterAll(async () => {
  await f?.close();
});
beforeEach(async () => {
  const { db } = f.handle;
  for (const table of [sessions, auditLog, alerts, jobs]) await db.delete(table);
  await db.update(screens).set({ lastSeenAt: null, publishedAt: null });
  await db.update(screens).set({ name: "Vitrine" }).where(eq(screens.id, screenA));
  await db.update(clients).set({ name: "Le Comptoir" }).where(eq(clients.id, f.ids.A));
  await db.update(users).set({ name: "Admin Tevee" }).where(eq(users.id, f.ids.admin));
});
afterEach(() => {
  vi.useRealTimers();
});

type Who = "admin" | "a" | "b";
const setClock = (iso: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });

async function signIn(who: Who, locale: Locale) {
  const id = { admin: f.ids.admin, a: f.ids.userA, b: f.ids.userB }[who];
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, id));
  state.headers = await f.login(who);
}
async function openSpace(clientId: string) {
  await f.service.openClientSpace((await f.service.getSession(state.headers))!, clientId);
}
async function render(page: { default: unknown }, params: Record<string, string> = {}): Promise<string> {
  const Page = page.default as (props: unknown) => Promise<ReactElement>;
  return renderToStaticMarkup(await Page({ params: Promise.resolve(params), searchParams: Promise.resolve({}) }))
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[\u00a0\u202f]/g, " ");
}
const visible = (html: string) => html.replace(/<[^>]*>/g, "");
const SEASON = /heure d'(?:été|hiver)|(?:summer|winter) time/g;
const seasons = (html: string) => html.match(SEASON) ?? [];
const count = (text: string, part: string) => text.split(part).length - 1;

async function addJob(type: "prepare_screen" | "publish", values: Partial<typeof jobs.$inferInsert> = {}) {
  await f.handle.db
    .insert(jobs)
    .values({ clientId: f.ids.A, payload: { screenId: screenA }, createdByRole: "admin", type, status: "running", ...values });
}
async function addDrift(createdAt: string, details: Record<string, unknown> = { kind: "playlist_missing" }, other = false) {
  const screenId = other ? screenB : screenA;
  await f.handle.db.insert(alerts).values({
    clientId: other ? f.ids.B : f.ids.A,
    type: "reconcile_drift",
    level: "warning",
    adminOnly: true,
    message: "détail",
    targetType: "reconcile",
    targetId: screenId,
    details: { screenId, ...details },
    createdAt: new Date(createdAt),
  });
}

const adminPage = () => import("./page");
const driftsPage = () => import("./ecarts/page");
const adminScreenPage = () => import("./ecrans/[id]/page");
const journalPage = () => import("./journal/page");
const editPage = () => import("../(client)/ecrans/[id]/page");

describe("T45 QA : règle partagée, toutes les heures de 2024 à 2037", () => {
  // Oracle indépendant du code testé : l'heure de Paris existe deux fois si l'instant
  // une heure avant (hiver) ou une heure après (été) s'écrit pareil.
  const wall = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "medium" });
  const HOUR = 3_600_000;

  // T79b : une année par test (même balayage, mêmes vérifications, et le
  // compte vérifié pour chaque année), chaque instant écrit une seule fois par
  // l'oracle au lieu de trois. D'un seul bloc, les quatorze années dépassaient
  // parfois la limite de 20 s sur une machine chargée.
  const YEARS = Array.from({ length: 14 }, (_, i) => 2024 + i);
  const HALF = HOUR / 2;
  /** Demi-heures balayées pour une année : `first`, `first + HALF`, … tant qu'on reste dans l'année. */
  const sweep = (year: number) => {
    const first = Date.UTC(year, 0, 1) + 1_799_999;
    return { first, count: Math.ceil((Date.UTC(year + 1, 0, 1) - first) / HALF) };
  };

  it.each(YEARS)("%i : précisée exactement quand l'heure existe deux fois ; sinon texte identique à la date seule", (year) => {
    const { first, count } = sweep(year);
    // Texte de chaque demi-heure, plus une heure avant et après les bords (pour l'oracle).
    const texts = Array.from({ length: count + 4 }, (_, k) => wall.format(new Date(first + (k - 2) * HALF)));
    let marked = 0;
    for (let k = 0; k < count; k++) {
      const date = new Date(first + k * HALF);
      const text = texts[k + 2]!;
      const expected = texts[k + 4] === text ? "été" : texts[k] === text ? "hiver" : null;
      const prefix = repeatedHourPrefix("fr", date);
      if (prefix !== (expected ? `heure d'${expected}, ` : "")) expect.fail(`${date.toISOString()} : « ${prefix} », attendu ${expected}`);
      const shown = withRepeatedHourSeason(text, date, "fr");
      if (shown !== (expected ? `${text} (heure d'${expected})` : text)) expect.fail(`${date.toISOString()} : « ${shown} »`);
      if (expected) marked++;
    }
    // Quatre demi-heures par an : deux en heure d'été, deux en heure d'hiver.
    expect(marked).toBe(4);
  });

  it("les années mises bout à bout balaient les mêmes demi-heures qu'avant (2024 à 2037), sans trou ni doublon", () => {
    let next = Date.UTC(2024, 0, 1) + 1_799_999;
    let total = 0;
    for (const year of YEARS) {
      const { first, count } = sweep(year);
      expect(first).toBe(next);
      next = first + count * HALF;
      expect(next - HALF).toBeLessThan(Date.UTC(year + 1, 0, 1));
      expect(next).toBeGreaterThanOrEqual(Date.UTC(year + 1, 0, 1));
      total += count;
    }
    expect(total).toBe(Math.ceil((Date.UTC(2038, 0, 1) - (Date.UTC(2024, 0, 1) + 1_799_999)) / HALF));
  });

  it("date illisible ou trop ancienne : aucune précision, aucune erreur", () => {
    for (const date of [new Date(Number.NaN), new Date(0), new Date("1996-10-27T00:30:00Z")]) {
      for (const locale of ["fr", "en"] as const) {
        expect(repeatedHourPrefix(locale, date)).toBe("");
        expect(withRepeatedHourSeason("x", date, locale)).toBe("x");
      }
    }
  });

  it("chaque texte des dictionnaires avec {season} : en français et en anglais, rempli sans reste, sans double parenthèse", () => {
    const keys = (Object.keys(adminFr) as (keyof typeof adminFr)[]).filter((k) => adminFr[k].includes("{season}"));
    expect(keys.sort()).toEqual([
      // T71 : dernière sauvegarde.
      "admin.backup.last", "admin.backup.lastKnown",
      "admin.drifts.since", "admin.parisTime", "admin.parisTimeAfter", "admin.prepare.retryAt",
      // T66 : état des e-mails d'alerte et e-mail d'essai.
      "admin.state.email.activeLast", "admin.state.email.failing",
      "admin.state.test.expired", "admin.state.test.failed", "admin.state.test.interrupted",
      // T73 : essai parti, mais pas à tous les destinataires.
      "admin.state.test.partial", "admin.state.test.sent"]);
    expect((Object.keys(adminEn) as (keyof typeof adminEn)[]).filter((k) => adminEn[k].includes("{season}")).sort()).toEqual(keys);
    for (const key of keys) {
      for (const locale of ["fr", "en"] as const) {
        const paris = locale === "fr" ? "heure de Paris" : "Paris time";
        const ordinary = parisTimeTemplate(locale, key, new Date("2027-07-01T00:30:00Z"));
        const winter = parisTimeTemplate(locale, key, new Date("2027-10-31T01:30:00Z"));
        expect(ordinary).toContain(paris);
        expect(ordinary).not.toMatch(/\{season\}| {2}|, ,|\( /);
        expect(winter).toBe(ordinary.replace(paris, `${locale === "fr" ? "heure d'hiver" : "winter time"}, ${paris}`));
      }
    }
  });
});

describe("T45 QA : pages réelles", () => {
  it.each([
    ["2025", "2025-10-26", "26/10/2025", "Oct 26, 2025"],
    ["2028", "2028-10-29", "29/10/2028", "Oct 29, 2028"],
  ])("%s : les deux 02:30 sur une même fiche d'écran, essai prévu à cheval", async (year, day, frDay, enDay) => {
    setClock(`${year}-11-20T10:00:00Z`);
    const [summer, winter, after] = [`${day}T00:59:59.999Z`, `${day}T01:00:00.000Z`, `${day}T02:00:00.000Z`];
    await addJob("prepare_screen", {
      status: "pending",
      attempts: 2,
      createdAt: new Date(summer),
      finishedAt: new Date(after),
      runAfter: new Date(winter),
    });
    await f.handle.db.update(screens).set({ lastSeenAt: new Date(summer) }).where(eq(screens.id, screenA));

    await signIn("admin", "fr");
    const fr = await render(await adminScreenPage(), { id: screenA });
    const frText = visible(fr);
    expect(frText).toContain(`(${frDay} 02:59, heure d'été, heure de Paris)`);
    expect(frText).toContain(`Créée le${frDay} 02:59 (heure d'été, heure de Paris)`);
    expect(frText).toContain(`Terminée le${frDay} 03:00 (heure de Paris)`);
    expect(frText).toContain(`nouvel essai prévu le ${frDay} 02:00 (heure d'hiver, heure de Paris).`);
    expect(seasons(fr)).toEqual(["heure d'été", "heure d'hiver", "heure d'été"]);
    expect(count(fr, `dateTime="${summer}"`)).toBe(2);
    expect(count(fr, `dateTime="${after}"`)).toBe(1);

    await signIn("admin", "en");
    const enText = visible(await render(await adminScreenPage(), { id: screenA }));
    expect(enText).toContain(`(${enDay}, 2:59 AM, summer time, Paris time)`);
    expect(enText).toContain(`Created${enDay}, 2:59 AM (summer time, Paris time)`);
    expect(enText).toContain(`Finished${enDay}, 3:00 AM (Paris time)`);
    expect(enText).toContain(`next attempt planned for ${enDay}, 2:00 AM (winter time, Paris time).`);
    expect(enText).not.toMatch(/heure d'/);
  });

  it("31 octobre 2027, espace d'un client ouvert par l'équipe : même précision, dans la langue de l'admin ; autre client refusé", async () => {
    setClock("2027-11-20T10:00:00Z");
    await addJob("publish", { createdAt: new Date("2027-10-31T01:59:59.999Z") });
    for (const [locale, expected] of [
      ["fr", "Demandée le 31/10/2027 02:59 (heure d'hiver)"],
      ["en", "Requested on Oct 31, 2027, 2:59 AM (winter time)"],
    ] as const) {
      await signIn("admin", locale);
      await openSpace(f.ids.A);
      const html = await render(await editPage(), { id: screenA });
      expect(visible(html)).toContain(expected);
      expect(visible(html)).toContain("Le Comptoir");
      expect(seasons(html)).toHaveLength(1);
      expect(html).toContain('dateTime="2027-10-31T01:59:59.999Z"');
      // L'espace ouvert est celui du client A : l'écran du client B n'y est pas.
      await expect(render(await editPage(), { id: screenB })).rejects.toThrow("404");
    }
  });

  it("commerçants : jamais l'écran, l'heure ni les pages de l'équipe pour un autre client", async () => {
    setClock("2027-11-20T10:00:00Z");
    await addJob("publish", { createdAt: new Date("2027-10-31T00:30:00Z") });
    await addDrift("2027-10-31T00:30:00Z");
    await signIn("b", "fr");
    await expect(render(await editPage(), { id: screenA })).rejects.toThrow("404");
    const own = await render(await editPage(), { id: screenB });
    expect(own).not.toContain("2027-10-31");
    expect(seasons(own)).toEqual([]);
    for (const who of ["a", "b"] as const) {
      await signIn(who, "fr");
      for (const page of [adminPage, driftsPage, journalPage]) await expect(render(await page())).rejects.toThrow(/^(?:redirect \/|404)/);
      await expect(render(await adminScreenPage(), { id: screenA })).rejects.toThrow(/^(?:redirect \/|404)/);
    }
  });

  it("alerte et écart à 02:30 (2027) : la précision est dite une seule fois par date", async () => {
    setClock("2027-11-20T10:00:00Z");
    await addDrift("2027-10-31T00:30:00.000Z");
    await addDrift("2027-10-31T01:30:00.000Z", { kind: "layout_missing" }, true);
    await signIn("admin", "fr");
    const overview = visible(await render(await adminPage()));
    expect(count(overview, "Ouverte le 31/10/2027 02:30 (heure d'été, heure de Paris)")).toBe(1);
    expect(count(overview, "Ouverte le 31/10/2027 02:30 (heure d'hiver, heure de Paris)")).toBe(1);
    expect(seasons(overview)).toHaveLength(2);
    const drifts = visible(await render(await driftsPage()));
    expect(count(drifts, "Depuis le 31/10/2027 02:30 (heure d'été, heure de Paris) · depuis ")).toBe(1);
    expect(count(drifts, "Depuis le 31/10/2027 02:30 (heure d'hiver, heure de Paris) · depuis ")).toBe(1);
    expect(seasons(drifts)).toHaveLength(2);
    expect(overview + drifts).not.toMatch(/\) ?\(heure/);
  });

  it.each(["2027-10-31T00:30:00.000Z", "2027-06-15T10:00:00.000Z"])("noms contenant « {time} », « {season} » : affichés tels quels (%s)", async (iso) => {
    setClock("2027-11-20T10:00:00Z");
    const { db } = f.handle;
    const at = new Date(iso);
    const screenName = "Vitrine {time} {season} {since}";
    const clientName = "Bar {season} {date} {name}";
    await db.update(screens).set({ name: screenName, lastSeenAt: at, publishedAt: at }).where(eq(screens.id, screenA));
    await db.update(clients).set({ name: clientName }).where(eq(clients.id, f.ids.A));
    await db.update(users).set({ name: "Zoé {season}" }).where(eq(users.id, f.ids.admin));
    await addDrift(iso, { kind: "widget_missing", mediaName: "Promo {time} {season}.jpg" });
    await addJob("prepare_screen", { status: "pending", attempts: 1, error: "échec {season} {time}", createdAt: at, runAfter: at });
    await addJob("publish", { createdAt: at });
    const date = adminDateTime("fr", at);
    const season = iso.includes("-10-31") ? "heure d'été, " : "";
    await signIn("admin", "fr");

    const drifts = visible(await render(await driftsPage()));
    expect(drifts).toContain(screenName);
    expect(drifts).toContain(clientName);
    expect(drifts).toContain("Promo {time} {season}.jpg");
    expect(drifts).toContain(`Depuis le ${date} (${season}heure de Paris) · depuis `);

    const overview = visible(await render(await adminPage()));
    expect(overview).toContain(clientName);
    expect(overview).toContain(formatPeriodDate(at, "fr"));

    const screen = visible(await render(await adminScreenPage(), { id: screenA }));
    expect(screen).toContain(screenName);
    expect(screen).toContain("échec {season} {time}");
    expect(screen).toContain(`nouvel essai prévu le ${date} (${season}heure de Paris).`);

    await db.insert(auditLog).values({ actorUserId: f.ids.admin, clientId: f.ids.A, action: "screen.update", targetType: "screen", details: { name: "{season}{time}" }, createdAt: at });
    const journal = visible(await render(await journalPage()));
    expect(journal).toContain("Zoé {season}");
    expect(journal).toContain('{"name":"{season}{time}"}');
    expect(journal).toContain(clientName);

    await signIn("a", "fr");
    const edit = visible(await render(await editPage(), { id: screenA }));
    expect(edit).toContain(screenName);
    expect(edit).toContain(`Demandée le ${formatPeriodDate(at, "fr")}`);
  });
});
