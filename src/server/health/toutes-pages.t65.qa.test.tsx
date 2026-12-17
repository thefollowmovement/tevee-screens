// QA T65 : TOUTES les pages du commerçant et de l'équipe Tevee pendant le
// silence du worker ou de Xibo, en français et en anglais, avec le pire contenu
// en base (alertes ouverte et résolue, publication et capture en attente,
// capture abandonnée). Aucune ne doit accuser un écran ni dire de vérifier.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, jobs, restaurants, screens, serviceHeartbeat, users } from "@/server/db/schema";
import { CAPTURE_GAVE_UP_OFFLINE } from "@/server/screens/capture-errors";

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
const ACCUSES = {
  fr: /hors ligne|ne répond plus|ne répond pas|vérifiez qu|éteint|allumé|de nouveau connecté|se reconnecte/i,
  en: /offline|hasn't responded|isn't responding|check that|switched (?:on|off)|back online|reconnects/i,
} as const;

let f: AuthFixture;
let storageDir: string;
let as: { a: Headers; b: Headers; admin: Headers };
let bar = "";

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t65-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  as = { a: await f.login("a"), b: await f.login("b"), admin: await f.login("admin") };
  const { db } = f.handle;
  // Deux restaurants : sections par restaurant dans « Mes écrans ».
  const [second] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Le Comptoir Nord" }).returning();
  const [first] = await db.select().from(restaurants);
  const add = async (name: string, n: number, restaurantId: string, over = {}) => {
    const [row] = await db
      .insert(screens)
      .values({
        clientId: f.ids.A,
        restaurantId,
        name,
        online: true,
        mediaStatus: "up_to_date",
        lastSeenAt: ago(120),
        xiboDisplayId: n,
        xiboDisplayGroupId: 100 + n,
        xiboPlaylistId: 200 + n,
        xiboLayoutId: 300 + n,
        xiboCampaignId: 400 + n,
        ...over,
      })
      .returning();
    await db.insert(jobs).values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: row!.id } });
    return row!.id;
  };
  const vitrine = await add("Vitrine", 1, first!.id);
  bar = await add("Bar", 2, second!.id, { online: false });
  await db.insert(jobs).values([
    {
      clientId: f.ids.A,
      type: "publish",
      status: "waiting",
      payload: { screenId: bar },
      steps: [
        { key: "sent", label: "x", status: "succeeded" },
        { key: "downloaded", label: "x", status: "waiting" },
      ],
    },
    { clientId: f.ids.A, type: "screenshot", status: "waiting", payload: { screenId: vitrine } },
    { clientId: f.ids.A, type: "screenshot", status: "failed", payload: { screenId: bar }, error: CAPTURE_GAVE_UP_OFFLINE },
  ]);
  await db.insert(alerts).values([
    { clientId: f.ids.A, type: "screen_offline", message: "x", targetType: "screen", targetId: bar, details: { screenId: bar }, notifiedAt: ago(100) },
    { clientId: f.ids.A, type: "screen_offline", message: "x", targetType: "screen", targetId: vitrine, details: { screenId: vitrine }, resolved: true, resolvedAt: ago(1000) },
  ]);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

const beat = async (run: number | null, ok: number | null = null, resumed: number | null = null) => {
  await f.handle.db.delete(serviceHeartbeat);
  if (run === null) return;
  await f.handle.db.insert(serviceHeartbeat).values({
    lastRunAt: ago(run),
    lastSyncOkAt: ok === null ? null : ago(ok),
    resumedAt: resumed === null ? null : ago(resumed),
  });
};
beforeEach(() => f.handle.db.update(users).set({ locale: "fr" }));

const none = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
const withId = (id: string) => ({ ...none, params: Promise.resolve({ id }) });
async function render(headers: Headers, page: () => Promise<ReactElement>) {
  state.headers = headers;
  // Attribut de test `data-type="screen_offline"` : pas un texte lu par quelqu'un.
  return renderToStaticMarkup(await page()).replaceAll("&#x27;", "'").replaceAll('data-type="screen_offline"', "");
}

const CLIENT_PAGES: [string, () => Promise<ReactElement>][] = [
  ["Mes écrans", async () => (await import("@/app/(client)/ecrans/page")).default(none)],
  ["Modifier un écran", async () => (await import("@/app/(client)/ecrans/[id]/page")).default(withId(bar))],
  ["Alertes", async () => (await import("@/app/(client)/alertes/page")).default()],
  ["Diffusion express", async () => (await import("@/app/(client)/diffusion-express/page")).default()],
  ["Campagnes", async () => (await import("@/app/(client)/campagnes/page")).default(none as never)],
  ["Nouvelle campagne", async () => (await import("@/app/(client)/campagnes/nouvelle/page")).default(none as never)],
  ["Planning", async () => (await import("@/app/(client)/planning/page")).default(none as never)],
  ["Médiathèque", async () => (await import("@/app/(client)/mediatheque/page")).default(none as never)],
  ["Réglages", async () => (await import("@/app/(client)/reglages/page")).default(none as never)],
];

describe("toutes les pages du commerçant", () => {
  it.each(CLIENT_PAGES)("%s : aucun écran accusé, français et anglais, quelle que soit la panne", async (_name, page) => {
    for (const locale of ["fr", "en"] as const) {
      await f.handle.db.update(users).set({ locale });
      for (const [run, ok, resumed] of [
        [120, 120, null], // worker arrêté
        [0, 120, null], // Xibo en panne
        [0, null, null], // Xibo jamais joint
        [0, 0, 1], // tout juste de retour
      ] as const) {
        await beat(run, ok, resumed);
        expect(await render(as.a, page), `${locale} ${run}/${ok}/${resumed}`).not.toMatch(ACCUSES[locale]);
      }
    }
  });

  it("le test voit bien les mots interdits quand l'écran est vraiment éteint (contrôle)", async () => {
    await beat(0, 0);
    for (const locale of ["fr", "en"] as const) {
      await f.handle.db.update(users).set({ locale });
      for (const [name, page] of CLIENT_PAGES.slice(0, 4)) {
        expect(await render(as.a, page), `${name} ${locale}`).toMatch(ACCUSES[locale]);
      }
    }
  });

  it("équipe Tevee entrée dans l'espace du commerce : même message neutre, pas de bandeau technique", async () => {
    await beat(120, 120);
    const headers = await f.login("admin");
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.A);
    for (const [name, page] of CLIENT_PAGES.slice(0, 4)) {
      const html = await render(headers, page);
      expect(html, name).not.toMatch(ACCUSES.fr);
      expect(html, name).not.toMatch(/programme de fond|xibo/i);
    }
  });

  it("filtre par restaurant : le message neutre reste, une seule fois", async () => {
    await beat(120, 120);
    const all = await f.handle.db.select().from(restaurants);
    const nord = all.find((r) => r.name === "Le Comptoir Nord")!;
    const html = await render(as.a, async () =>
      (await import("@/app/(client)/ecrans/page")).default({ ...none, searchParams: Promise.resolve({ restaurant: nord.id }) }),
    );
    expect(html.match(/data-testid="etats-inconnus"/g)).toHaveLength(1);
    expect(html).not.toMatch(/\d (?:à jour|hors ligne)/);
  });

  it("commerce sans écran : aucun message, même en panne", async () => {
    await beat(120, 120);
    expect(await render(as.b, CLIENT_PAGES[0]![1])).not.toContain("etats-inconnus");
  });
});

describe("pages de l'équipe Tevee", () => {
  it.each([
    ["clients", async () => (await import("@/app/admin/clients/page")).default(none as never)],
    ["fiche client", async () => (await import("@/app/admin/clients/[id]/page")).default(withId(f.ids.A) as never)],
    ["fiche écran", async () => (await import("@/app/admin/ecrans/[id]/page")).default(withId(bar) as never)],
    ["écarts", async () => (await import("@/app/admin/ecarts/page")).default(none as never)],
  ] as [string, () => Promise<ReactElement>][])("%s : pas d'état « Hors ligne » pendant le silence", async (_name, page) => {
    for (const [locale, word] of [["fr", />\s*(?:\d+ )?hors ligne/i], ["en", />\s*(?:\d+ )?offline/i]] as const) {
      await f.handle.db.update(users).set({ locale });
      await beat(120, 120);
      expect(await render(as.admin, page)).not.toMatch(word);
    }
  });

  it("bandeau : horloges décalées, la durée reste lisible (jamais négative, ni NaN)", async () => {
    await beat(-30, -30);
    const html = await render(as.admin, async () => (await import("@/app/admin/page")).default(none as never));
    expect(html).toContain('data-etat="worker_silent"');
    expect(html).not.toMatch(/depuis -|NaN|Invalid/);
  });
});
