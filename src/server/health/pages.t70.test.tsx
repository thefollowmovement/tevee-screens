// T70 : « écran introuvable » et « état inconnu pour l'instant » se lisent
// différemment, en français et en anglais ; un écran éteint avant la coupure
// reste « hors ligne » après la reprise. Vraies pages rendues côté serveur
// (page → garde → session → base PGlite) ; seuls `next/*` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { jobs, screens, serviceHeartbeat, users } from "@/server/db/schema";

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
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const MIN = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

let f: AuthFixture;
let as: { a: Headers; b: Headers; admin: Headers };
const ids = { vitrine: "", bar: "", cave: "" };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  as = { a: await f.login("a"), b: await f.login("b"), admin: await f.login("admin") };
});
afterAll(() => f.close());

/** Vitrine : vue juste avant la coupure. Bar : éteint bien avant. Cave : introuvable dans Xibo. */
beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(serviceHeartbeat);
  await db.delete(jobs);
  await db.delete(screens);
  await db.update(users).set({ locale: "fr" });
  const make = async (name: string, n: number, lastSeen: number, missing = false) => {
    const [row] = await db
      .insert(screens)
      .values({
        clientId: f.ids.A,
        name,
        online: false,
        mediaStatus: "up_to_date",
        lastSeenAt: ago(lastSeen),
        xiboMissingAt: missing ? ago(lastSeen) : null,
        xiboDisplayId: n,
        xiboDisplayGroupId: 100 + n,
        xiboPlaylistId: 200 + n,
        xiboLayoutId: 300 + n,
        xiboCampaignId: 400 + n,
      })
      .returning();
    await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: row!.id } });
    return row!.id;
  };
  ids.vitrine = await make("Vitrine", 1, 31);
  ids.bar = await make("Bar", 2, 300);
  ids.cave = await make("Cave", 3, 300, true);
});
/** Panne en cours : dernière synchro réussie il y a 30 min. */
const outage = () => f.handle.db.insert(serviceHeartbeat).values({ lastRunAt: ago(0), lastSyncOkAt: ago(30) });
/** Xibo vient de revenir, après une coupure commencée il y a 30 min. */
const resumed = () =>
  f.handle.db.insert(serviceHeartbeat).values({ lastRunAt: ago(0), lastSyncOkAt: ago(0), resumedAt: ago(1), okBeforeInterruptionAt: ago(30) });
const english = (id: string) => f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, id));

const none = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
async function render(who: keyof typeof as, page: () => Promise<ReactElement>) {
  state.headers = as[who];
  return renderToStaticMarkup(await page()).replaceAll("&#x27;", "'");
}
const ecrans = async () => (await import("@/app/(client)/ecrans/page")).default(none);
const ecran = (id: string) => async () => (await import("@/app/(client)/ecrans/[id]/page")).default({ ...none, params: Promise.resolve({ id }) });
const express = async () => (await import("@/app/(client)/diffusion-express/page")).default();
const admin = async () => (await import("@/app/admin/page")).default(none);
const text = (html: string) => html.replace(/<[^>]+>/g, "");
const badges = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<h2[^>]*>(Vitrine|Bar|Cave)<\/h2><span data-testid="voyant" data-etat="(\w+)"[^>]*>(.*?)<\/span><\/div>/g)].map((m) => [m[1], [m[2], text(m[3]!)]]),
  );
const badge = (html: string) => text(/data-testid="voyant"[^>]*>(.*?)<\/span>/.exec(html)![1]!);
const explanation = (html: string) => /data-testid="explication-etat"[^>]*>(.*?)<\/p>/.exec(html)?.[1] ?? null;

describe("Mes écrans", () => {
  it("pendant la panne : introuvable et inconnu se distinguent", async () => {
    await outage();
    expect(badges(await render("a", ecrans))).toEqual({
      Vitrine: ["unknown", "État inconnu pour l'instant"],
      Bar: ["unknown", "État inconnu pour l'instant"],
      Cave: ["missing", "Écran introuvable"],
    });
  });

  it("après la reprise : éteint avant la coupure → hors ligne et signalé ; en ligne avant → inconnu", async () => {
    await resumed();
    const html = await render("a", ecrans);
    expect(badges(html)).toEqual({
      Vitrine: ["unknown", "État inconnu pour l'instant"],
      Bar: ["offline", "Hors ligne"],
      Cave: ["missing", "Écran introuvable"],
    });
    expect(html).toContain("L'écran « Bar » ne répond plus depuis 5 h");
    expect(html).not.toContain("L'écran « Vitrine » ne répond");
  });

  it("en anglais", async () => {
    await english(f.ids.userA);
    await resumed();
    expect(badges(await render("a", ecrans))).toEqual({
      Vitrine: ["unknown", "Status unknown for now"],
      Bar: ["offline", "Offline"],
      Cave: ["missing", "Screen not found"],
    });
  });
});

describe("page d'un écran : ce que l'état veut dire", () => {
  it.each([
    ["fr", "Écran introuvable", /Contactez l'équipe Tevee/, "État inconnu pour l'instant", /cela peut venir de notre service\. S'il affiche normalement, vous n'avez rien à faire\. S'il est noir, rallumez-le\./],
    ["en", "Screen not found", /Contact the Tevee team/, "Status unknown for now", /this may come from our service\. If it's displaying normally, there's nothing you need to do\. If it's dark, turn it back on\./],
  ] as const)("%s", async (locale, missing, contact, unknown, nothing) => {
    if (locale === "en") await english(f.ids.userA);
    await outage();
    const cave = await render("a", ecran(ids.cave));
    expect(badge(cave)).toBe(missing);
    expect(explanation(cave)).toMatch(contact);
    const vitrine = await render("a", ecran(ids.vitrine));
    expect(badge(vitrine)).toBe(unknown);
    expect(explanation(vitrine)).toMatch(nothing);
    // La panne peut venir de nous ou de l'écran : ne jamais affirmer que c'est nous.
    expect(explanation(vitrine)).not.toMatch(/cela vient de|this comes from/i);
    for (const html of [cave, vitrine]) expect(text(html)).not.toMatch(/Xibo|prévenue|notified/i);
  });

  it("hors ligne : pas d'explication de panne", async () => {
    await resumed();
    const bar = await render("a", ecran(ids.bar));
    expect(badge(bar)).toBe("Hors ligne");
    expect(explanation(bar)).toBeNull();
  });

  it("isolation : la page d'un écran de A reste introuvable pour B", async () => {
    await outage();
    for (const id of [ids.cave, ids.vitrine]) await expect(render("b", ecran(id))).rejects.toThrow("404");
    expect(await render("b", ecrans)).not.toMatch(/Vitrine|Cave|Écran introuvable/);
  });
});

it("Diffusion express, reprise : éteint avant → décoché ; inconnu → coché ; mots distincts", async () => {
  await resumed();
  const html = await render("a", express);
  const checked = (id: string) => [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(`value="${id}"`))!.includes("checked");
  expect([checked(ids.vitrine), checked(ids.bar), checked(ids.cave)]).toEqual([true, false, false]);
  expect(html).toContain("État inconnu pour l'instant");
  expect(html).toContain("Écran introuvable");
});

it.each([
  ["fr", "1 hors ligne · 1 introuvable · 1 état inconnu"],
  ["en", "1 offline · 1 missing · 1 status unknown"],
] as const)("/admin (%s), reprise : les trois états sont comptés à part", async (locale, label) => {
  if (locale === "en") await f.handle.db.update(users).set({ locale: "en" });
  await resumed();
  expect(text(await render("admin", admin))).toContain(label);
});
