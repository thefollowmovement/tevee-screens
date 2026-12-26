// T45 : l'heure d'octobre qui existe deux fois précise « heure d'été » ou
// « heure d'hiver » sur toutes les pages qui l'affichent : écarts avec Xibo,
// préparation d'un écran, dernier contact, dernière publication, journal de
// l'équipe Tevee et « Demandée le … » du commerçant ; texte inchangé le reste
// de l'année. Pages réelles → garde → session better-auth → base PGlite ;
// seuls les modules `next/*` sont simulés. Instants fixes, horloge posée.
import type { ReactElement } from "react";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Locale } from "@/i18n";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, screens, sessions, users } from "@/server/db/schema";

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
/** Écran du client A (publié, en préparation, avec un écart) et écran attribué à personne. */
let own: string;
let unassigned: string;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  own = (await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 }).returning())[0]!.id;
  unassigned = (await db.insert(screens).values({ clientId: null, name: "Hall", xiboDisplayId: 2 }).returning())[0]!.id;
});
afterAll(async () => {
  await f?.close();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Toutes les dates affichées valent `iso`. */
async function setInstant(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-26T10:30:00Z") });
  const { db } = f.handle;
  const at = new Date(iso);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.update(screens).set({ lastSeenAt: at });
  await db.update(screens).set({ publishedAt: at }).where(eq(screens.id, own));
  const job = { clientId: f.ids.A, payload: { screenId: own }, createdByRole: "admin", createdAt: at } as const;
  await db.insert(jobs).values([
    { ...job, type: "prepare_screen", status: "pending", attempts: 1, runAfter: at, finishedAt: at },
    { ...job, type: "publish", status: "running" },
  ]);
  await db.insert(alerts).values({
    clientId: f.ids.A,
    type: "reconcile_drift",
    level: "warning",
    adminOnly: true,
    message: "détail",
    targetType: "reconcile",
    targetId: own,
    details: { screenId: own, kind: "playlist_missing" },
    createdAt: at,
  });
}
async function signIn(who: "admin" | "a" | "b", locale: Locale) {
  const id = { admin: f.ids.admin, a: f.ids.userA, b: f.ids.userB }[who];
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, id));
  state.headers = await f.login(who);
}
async function render(page: { default: unknown }, params: Record<string, string> = {}): Promise<string> {
  const Page = page.default as (props: unknown) => Promise<ReactElement>;
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve(params), searchParams: Promise.resolve({}) }));
  return html.replace(/&#x27;/g, "'").replace(/[\u00a0\u202f]/g, " ");
}
const count = (html: string, text: string) => html.split(text).length - 1;

const SEASONS = {
  summer: { fr: "heure d'été", en: "summer time" },
  winter: { fr: "heure d'hiver", en: "winter time" },
};
const ANY_SEASON = /heure d'(?:été|hiver)|(?:summer|winter) time/g;

// Instant, date en français et en anglais (sans puis avec les secondes), été ou hiver si l'heure existe deux fois.
const CASES: [string, string, string, string, string, keyof typeof SEASONS | null][] = [
  ["2026-10-24T23:59:59.000Z", "25/10/2026 01:59", "25/10/2026 01:59:59", "Oct 25, 2026, 1:59 AM", "Oct 25, 2026, 1:59:59 AM", null],
  ["2026-10-25T00:00:00.000Z", "25/10/2026 02:00", "25/10/2026 02:00:00", "Oct 25, 2026, 2:00 AM", "Oct 25, 2026, 2:00:00 AM", "summer"],
  ["2026-10-25T00:30:15.123Z", "25/10/2026 02:30", "25/10/2026 02:30:15", "Oct 25, 2026, 2:30 AM", "Oct 25, 2026, 2:30:15 AM", "summer"],
  ["2026-10-25T00:59:59.999Z", "25/10/2026 02:59", "25/10/2026 02:59:59", "Oct 25, 2026, 2:59 AM", "Oct 25, 2026, 2:59:59 AM", "summer"],
  ["2026-10-25T01:00:00.000Z", "25/10/2026 02:00", "25/10/2026 02:00:00", "Oct 25, 2026, 2:00 AM", "Oct 25, 2026, 2:00:00 AM", "winter"],
  ["2026-10-25T01:30:15.123Z", "25/10/2026 02:30", "25/10/2026 02:30:15", "Oct 25, 2026, 2:30 AM", "Oct 25, 2026, 2:30:15 AM", "winter"],
  ["2026-10-25T01:59:59.999Z", "25/10/2026 02:59", "25/10/2026 02:59:59", "Oct 25, 2026, 2:59 AM", "Oct 25, 2026, 2:59:59 AM", "winter"],
  ["2026-10-25T02:00:00.000Z", "25/10/2026 03:00", "25/10/2026 03:00:00", "Oct 25, 2026, 3:00 AM", "Oct 25, 2026, 3:00:00 AM", null],
  ["2026-03-29T00:59:59.000Z", "29/03/2026 01:59", "29/03/2026 01:59:59", "Mar 29, 2026, 1:59 AM", "Mar 29, 2026, 1:59:59 AM", null],
  ["2026-03-29T01:00:00.000Z", "29/03/2026 03:00", "29/03/2026 03:00:00", "Mar 29, 2026, 3:00 AM", "Mar 29, 2026, 3:00:00 AM", null],
  ["2026-07-14T00:30:05.000Z", "14/07/2026 02:30", "14/07/2026 02:30:05", "Jul 14, 2026, 2:30 AM", "Jul 14, 2026, 2:30:05 AM", null],
];

describe.each(CASES)("T45 — %s", (iso, fr, frSeconds, en, enSeconds, season) => {
  it.each(["fr", "en"] as const)("HTML des pages (%s)", async (locale) => {
    await setInstant(iso);
    const isFr = locale === "fr";
    const name = season && SEASONS[season][locale];
    const date = isFr ? fr : en;
    const exact = `<time dateTime="${iso}">`;
    const paris = isFr ? "heure de Paris" : "Paris time";
    /** « (heure d'été, heure de Paris) » ou « (heure de Paris) ». */
    const after = `(${name ? `${name}, ` : ""}${paris})`;
    const contact = `(${exact}${date}</time>, ${name ? `${name}, ` : ""}${paris})`;
    const alone = (text: string) => `${exact}${text}${name ? ` (${name})` : ""}</time>`;
    const seasons = (html: string) => html.match(ANY_SEASON) ?? [];
    const expectSeasons = (html: string, times: number) => expect(seasons(html)).toEqual(name ? Array(times).fill(name) : []);

    await signIn("admin", locale);

    // Écarts avec Xibo.
    const drifts = await render(await import("./ecarts/page"));
    expect(drifts).toContain(
      isFr ? `Depuis le ${exact}${date}</time> ${after} · depuis ` : `Since ${exact}${date}</time> ${after} · for `,
    );
    expectSeasons(drifts, 1);

    // Fiche d'un écran : dernier contact, préparation créée, terminée, prochain essai.
    const screen = await render(await import("./ecrans/[id]/page"), { id: own });
    expect(screen).toContain(` ${contact}</p>`);
    expect(screen).toContain(`<dt>${isFr ? "Créée le" : "Created"}</dt><dd>${exact}${date}</time> ${after}</dd>`);
    expect(screen).toContain(`<dt>${isFr ? "Terminée le" : "Finished"}</dt><dd>${exact}${date}</time> ${after}</dd>`);
    expect(screen).toContain(
      isFr
        ? `>Un essai n'a pas abouti : nouvel essai prévu le ${date} ${after}.</p>`
        : `>An attempt didn't succeed: next attempt planned for ${date} ${after}.</p>`,
    );
    expectSeasons(screen, 4);

    // Vue d'ensemble : dernier contact d'un écran à attribuer, dernière publication, alerte (une seule fois la précision).
    const overview = await render(await import("./page"));
    expect(overview).toContain(` ${contact}</p>`);
    expect(overview).toContain(`<span data-testid="derniere-publication">${alone(date)}</span>`);
    expect(overview).toContain(`${isFr ? "Ouverte le" : "Opened"} ${exact}${date}</time> ${after}`);
    expectSeasons(overview, 3);

    // Journal : avec les secondes. Seule ligne datée de l'instant (la connexion n'y écrit rien).
    await f.handle.db.insert(auditLog).values({ actorUserId: f.ids.admin, clientId: f.ids.A, action: "screen.update", targetType: "screen", createdAt: new Date(iso) });
    const journal = await render(await import("./journal/page"));
    expect(count(journal, `${alone(isFr ? frSeconds : enSeconds)}</td>`)).toBe(1);
    expectSeasons(journal, 1);

    // Page « Modifier un écran » du commerçant ; un autre client n'y a pas accès.
    const edit = await import("../(client)/ecrans/[id]/page");
    await signIn("a", locale);
    const mine = await render(edit, { id: own });
    expect(mine).toContain(`>${isFr ? "Demandée le" : "Requested on"} ${alone(date)}</p>`);
    expectSeasons(mine, 1);
    await signIn("b", locale);
    await expect(render(edit, { id: own })).rejects.toThrow("404");

    for (const html of [drifts, screen, overview, journal, mine]) expect(html).not.toMatch(/\) ?\(|\{\w+\}/);
  });
});

it("écran attribué à personne : sa fiche précise aussi l'heure du dernier contact", async () => {
  await setInstant("2026-10-25T01:30:00.000Z");
  await signIn("admin", "fr");
  expect(await render(await import("./ecrans/[id]/page"), { id: unassigned })).toContain(
    '(<time dateTime="2026-10-25T01:30:00.000Z">25/10/2026 02:30</time>, heure d\'hiver, heure de Paris)',
  );
});
