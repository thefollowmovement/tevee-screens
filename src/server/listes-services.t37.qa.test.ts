// QA T37 : services des pages client (« Mes écrans », « Campagnes »,
// « Planning », « Diffusion express ») pour les comptes que le test du
// développeur ne couvre pas : admin dans l'espace d'un client, gérant sans
// restaurant, client sans rien. Nombre de requêtes fixe et contenu identique
// à celui calculé avec les lectures une par une.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccessContext } from "@/server/auth/context";
import { createDataAccess } from "@/server/auth/index";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { listCampaignRows } from "@/server/campaigns/overview";
import { campaignMedia, campaigns, campaignScreens, clients, media, restaurants, screenItems, screens, userRestaurants, users } from "@/server/db/schema";
import { loadExpressPage } from "@/server/express/page-data";
import { loadPlanningWeek } from "@/server/planning/load";
import { loadScreensOverview } from "@/server/screens/overview";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";

const state = vi.hoisted(() => ({ db: undefined as unknown }));
// `listLibrary` et `loadExpressPage` lisent la base par défaut : c'est celle du test.
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => ({ db: state.db }),
}));

// Semaine du retour à l'heure d'hiver (dimanche 25 octobre 2026).
const NOW = new Date("2026-10-24T10:00:00Z");
const log: LoggedQuery[] = [];
let f: Fixture;
let data: ReturnType<typeof createDataAccess>;
let storageDir: string;
let montmartre = "";
const who = {} as Record<"client" | "admin dans l'espace" | "gérant" | "gérant sans restaurant" | "client sans rien", AccessContext>;
type Who = keyof typeof who;

async function grow(from: number, to: number) {
  const { db } = f.handle;
  const clientId = f.ids.A;
  for (let i = from; i < to; i++) {
    const inserted = await db
      .insert(screens)
      .values(
        [f.ids.restaurantA, montmartre].map((restaurantId, r) => {
          const n = 5000 + i * 10 + r * 3;
          return { clientId, restaurantId, name: `${r ? "Montmartre" : "Bastille"} ${i}`, xiboDisplayId: n, xiboDisplayGroupId: n + 1, xiboPlaylistId: n + 2 };
        }),
      )
      .returning();
    const [bastille, autre] = inserted.map((s) => s.id) as [string, string];
    const [m] = await db
      .insert(media)
      .values({ clientId, name: `Visuel ${i}`, type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 6000 + i })
      .returning();
    await db.insert(screenItems).values([0, 1, 2].map((position) => ({ screenId: bastille, mediaId: m!.id, position })));
    for (const [name, targets] of [["partagée", [bastille, autre]], ["bastille", [bastille]], ["ailleurs", [autre]], ["sans écran", []]] as const) {
      const [c] = await db
        .insert(campaigns)
        .values({ clientId, name: `${name} ${i}`, frequency: "daily", allDay: true, startDate: "2026-10-01", mode: "replace" })
        .returning();
      await db.insert(campaignMedia).values({ campaignId: c!.id, mediaId: m!.id, position: 0 });
      if (targets.length) await db.insert(campaignScreens).values(targets.map((screenId) => ({ campaignId: c!.id, screenId })));
    }
  }
}

const load = {
  "Mes écrans": (ctx: AccessContext) => loadScreensOverview(ctx, NOW, { data }),
  Campagnes: (ctx: AccessContext) => listCampaignRows(ctx, NOW, { data }),
  Planning: (ctx: AccessContext) => loadPlanningWeek(ctx, {}, NOW, data),
  "Diffusion express": (ctx: AccessContext) => loadExpressPage(ctx, NOW, { data }),
};
const counts = { small: new Map<string, number>(), large: new Map<string, number>() };
async function measure(into: Map<string, number>) {
  for (const [name, ctx] of Object.entries(who)) {
    for (const [page, run] of Object.entries(load)) {
      log.length = 0;
      await run(ctx);
      into.set(`${page} (${name})`, log.length);
    }
  }
}

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t37-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createFixture();
  const { db } = f.handle;
  state.db = withQueryLog(db, log).db;
  data = createDataAccess(state.db as typeof db);
  montmartre = (await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning())[0]!.id;
  const [empty] = await db.insert(clients).values({ name: "Nouveau" }).returning();
  const user = async (email: string, clientId: string, limitedToRestaurants: boolean) =>
    (await db.insert(users).values({ email, name: email, role: "client", clientId, limitedToRestaurants }).returning())[0]!.id;
  who.client = f.ctx.a;
  who["admin dans l'espace"] = f.ctx.adminAsA;
  who["gérant"] = { userId: await user("g@example.com", f.ids.A, true), role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  await db.insert(userRestaurants).values({ userId: who["gérant"].userId, restaurantId: f.ids.restaurantA, clientId: f.ids.A });
  who["gérant sans restaurant"] = { userId: await user("v@example.com", f.ids.A, true), role: "client", clientId: f.ids.A, restaurantIds: [] };
  who["client sans rien"] = { userId: await user("n@example.com", empty!.id, false), role: "client", clientId: empty!.id };
  await grow(0, 2);
  await measure(counts.small);
  await grow(2, 6);
  await measure(counts.large);
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.handle.close();
  await rm(storageDir, { recursive: true, force: true });
});

describe("QA T37 — services des pages client", () => {
  it("nombre de requêtes identique pour 3 fois plus de lignes, pour chaque type de compte", () => {
    expect(counts.small.size).toBe(20);
    expect(Object.fromEntries(counts.large)).toEqual(Object.fromEntries(counts.small));
    for (const [key, n] of counts.large) expect(n, key).toBeGreaterThan(0);
  });

  it("campagnes : chaque ligne dit la même chose que les lectures une par une, dans l'ordre de la garde", async () => {
    const names = new Map((await data.screens.list(f.ctx.a)).map((s) => [s.id, s.name]));
    for (const [account, ctx] of Object.entries(who)) {
      const rows = await listCampaignRows(ctx, NOW, { data });
      expect(rows.map((r) => r.id), account).toEqual((await data.campaigns.list(ctx)).map((c) => c.id));
      for (const row of rows) {
        const screenIds = await data.campaigns.listScreens(ctx, row.id);
        expect(row.screenNames, account).toEqual(screenIds.map((id) => names.get(id)!).sort((a, b) => a.localeCompare(b, "fr")));
        const [firstMedia] = await data.campaigns.listMedia(ctx, row.id);
        expect(row.firstMediaName, account).toBe((await data.media.get(ctx, firstMedia!)).name);
      }
    }
  });

  it("gérant : campagne partagée visible sans nommer l'autre restaurant ; campagnes d'ailleurs ou sans écran absentes", async () => {
    const rows = await listCampaignRows(who["gérant"], NOW, { data });
    const shared = rows.find((r) => r.name === "partagée 5");
    expect(shared).toMatchObject({ screenNames: ["Bastille 5"], otherScreenCount: 1, editable: false, restaurantIds: [f.ids.restaurantA] });
    expect(rows.find((r) => r.name === "bastille 5")).toMatchObject({ otherScreenCount: 0, editable: true });
    for (const page of Object.values(load)) {
      const text = JSON.stringify(await page(who["gérant"]), (_, v: unknown) => (v instanceof Map || v instanceof Set ? [...v] : v));
      expect(text).toContain("Bastille");
      expect(text).not.toMatch(/Montmartre|ailleurs|sans écran \d|Viennoiseries|Comptoir pains/);
    }
  });

  it("admin dans l'espace : exactement les pages du client ; gérant sans restaurant et nouveau client : listes vides", async () => {
    for (const page of Object.values(load)) expect(await page(who["admin dans l'espace"])).toEqual(await page(who.client));
    for (const name of ["gérant sans restaurant", "client sans rien"] satisfies Who[]) {
      expect((await load["Mes écrans"](who[name])).screens).toEqual([]);
      expect(await load.Campagnes(who[name])).toEqual([]);
      expect(JSON.stringify(await load.Planning(who[name]))).not.toMatch(/partagée|bastille|ailleurs/);
      expect((await load["Diffusion express"](who[name])).screens).toEqual([]);
    }
  });

  it("mes écrans : nombre de visuels exact, zéro pour un écran vide", async () => {
    const { screens: cards } = await load["Mes écrans"](who.client);
    const counted = new Map(cards.map((c) => [c.id, JSON.stringify(c)]));
    expect(counted.size).toBe(13);
    for (const card of cards) {
      expect(card.itemCount).toBe((await data.screenItems.list(f.ctx.a, card.id)).length);
      expect(card.itemCount).toBe(card.name.startsWith("Bastille") ? 3 : card.name.startsWith("Montmartre") ? 0 : 1);
    }
  });
});
