// QA T85a — sans panne de la base, une erreur qui sort d'une page ou d'une route
// peut-elle porter une donnée de client ? Deux attaques que le test du ticket
// n'essaie pas : ce que la base contient déjà (données d'une ancienne version,
// JSON d'une autre forme, noms piégés, dates extrêmes) et les en-têtes, l'adresse
// et le flux d'un envoi. Une page a le droit d'échouer ; l'erreur, elle, ne
// contient jamais « temoin ». Code réel ; seul Next est remplacé.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";
import { createAuthFixture, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hideQueryData } from "@/server/db/errors-without-data";
import { alerts, auditLog, campaignMedia, campaigns, campaignScreens, clients, jobs, media, restaurants, screenItems, screens, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: (name: string) => ({ name, value: "temoin%E0%A4%A" }), set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("next/font/local", () => ({ default: () => ({ className: "police", variable: "police", style: {} }) }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FILE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;
const id = { screen: "", media: "", campaign: "", restaurant: "" };
let f: AuthFixture;
let storageDir: string;

type Page = { default: (props: never) => unknown; generateMetadata?: (props: never) => Promise<unknown> };
const PAGES: [string, "a" | "admin", () => Promise<unknown>, (() => string)?][] = [
  ["(client)/layout", "a", () => import("./(client)/layout")],
  ["ecrans", "a", () => import("./(client)/ecrans/page")],
  ["ecrans/[id]", "a", () => import("./(client)/ecrans/[id]/page"), () => id.screen],
  ["mediatheque", "a", () => import("./(client)/mediatheque/page")],
  ["campagnes", "a", () => import("./(client)/campagnes/page")],
  ["campagnes/nouvelle", "a", () => import("./(client)/campagnes/nouvelle/page")],
  ["campagnes/[id]/modifier", "a", () => import("./(client)/campagnes/[id]/modifier/page"), () => id.campaign],
  ["diffusion-express", "a", () => import("./(client)/diffusion-express/page")],
  ["planning", "a", () => import("./(client)/planning/page")],
  ["alertes", "a", () => import("./(client)/alertes/page")],
  ["reglages", "a", () => import("./(client)/reglages/page")],
  ["admin", "admin", () => import("./admin/page")],
  ["admin/clients", "admin", () => import("./admin/clients/page")],
  ["admin/clients/[id]", "admin", () => import("./admin/clients/[id]/page"), () => f.ids.A],
  ["admin/ecarts", "admin", () => import("./admin/ecarts/page")],
  ["admin/ecrans/[id]", "admin", () => import("./admin/ecrans/[id]/page"), () => id.screen],
  ["admin/journal", "admin", () => import("./admin/journal/page")],
];

/** Erreurs sorties de la page, comme Next les écrirait. */
async function open(load: () => Promise<unknown>, target = "", search: Record<string, string> = {}): Promise<{ html: string; errors: unknown[] }> {
  const page = (await load()) as Page;
  const props = { params: Promise.resolve({ id: target }), searchParams: Promise.resolve(search), children: "contenu" } as never;
  const errors: unknown[] = [];
  let html = "";
  const attempt = (work: () => Promise<void>) =>
    work().catch((error: unknown) => {
      if (!String((error as { digest?: unknown })?.digest).startsWith("NEXT_")) errors.push(error);
    });
  await attempt(async () => void (await page.generateMetadata?.(props)));
  await attempt(async () => {
    const stream = await renderToReadableStream((await page.default(props)) as ReactNode, { onError: (error: unknown) => void errors.push(error) });
    await stream.allReady;
    html = await new Response(stream).text();
  });
  return { html, errors };
}

/** Rien de ce que Next ou nous écririons au journal ne contient la donnée. */
function expectNoData(errors: unknown[], where: string): void {
  const written = METHODS.flatMap((method) => vi.mocked(console[method]).mock.calls);
  expect(everything([errors, written]), where).not.toMatch(/temoin|@tevee|@comptoir/i);
}

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-qa-t85a-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = hideQueryData(f.handle);
  const { db } = f.handle;
  const clientId = f.ids.A;
  const one = async <T,>(rows: Promise<T[]>): Promise<T> => (await rows)[0]!;
  id.restaurant = (await one(db.insert(restaurants).values({ clientId, name: "Terrasse temoin" }).returning())).id;
  id.screen = (await one(db.insert(screens).values({ clientId, restaurantId: id.restaurant, name: "Vitrine temoin", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31, online: true, lastSeenAt: new Date(), lastScreenshotPath: `screenshots/${FILE_ID}.png`, lastScreenshotAt: new Date() }).returning())).id;
  id.media = (await one(db.insert(media).values({ clientId, name: "Menu temoin", type: "image", sizeBytes: PNG.length, mimeType: "image/png", xiboMediaId: 11, thumbnailPath: `thumbnails/${FILE_ID}.jpg` }).returning())).id;
  for (const [folder, name] of [["screenshots", `${FILE_ID}.png`], ["thumbnails", `${FILE_ID}.jpg`], ["media", `${id.media}.png`]] as const) {
    await mkdir(path.join(storageDir, folder), { recursive: true });
    await writeFile(path.join(storageDir, folder, name), PNG);
  }
  await db.insert(screenItems).values({ screenId: id.screen, mediaId: id.media, position: 0 });
  id.campaign = (await one(db.insert(campaigns).values({ clientId, name: "Promo temoin", frequency: "daily", allDay: true, startDate: "2026-01-01", mode: "replace" }).returning())).id;
  await db.insert(campaignMedia).values({ campaignId: id.campaign, mediaId: id.media, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: id.campaign, screenId: id.screen });
  await db.insert(jobs).values([
    { clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: id.screen } },
    { clientId, type: "publish", status: "failed", createdByRole: "client", payload: { screenId: id.screen }, error: "Panne temoin" },
    { clientId, type: "sync_campaign", status: "failed", createdByRole: "client", payload: { campaignId: id.campaign }, error: "Panne temoin" },
  ]);
  const target = { clientId, targetId: id.screen, message: "Vitrine temoin" };
  await db.insert(alerts).values([
    { ...target, type: "screen_offline", targetType: "screen", details: { screenId: id.screen } },
    { ...target, type: "job_failed", targetType: "job", details: { screenId: id.screen, jobType: "publish" } },
    { ...target, type: "reconcile_drift", adminOnly: true, targetType: "reconcile", details: { screenId: id.screen, kind: "widget_missing", mediaName: "Menu temoin", missing: 1, expectedCount: 2 } },
  ]);
  await db.insert(auditLog).values({ actorUserId: f.ids.admin, clientId, action: "job.create", targetType: "job", targetId: id.screen, details: { type: "publish" } });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("QA T85a — contenu inattendu de la base : aucune page ne met une donnée dans son erreur", () => {
  /** JSON de formes que le code n'attend pas, avec la donnée partout, noms de champs compris. */
  const JSONS: [string, unknown][] = [
    ["objet", { temoin: "temoin", key: "temoin", status: "temoin", type: "temoin", kind: "temoin", screenId: "temoin", mediaName: { temoin: 1 }, screenIds: "temoin", missing: "temoin", jobType: "constructor" }],
    ["liste mêlée", [null, "temoin", { key: { temoin: 1 }, label: ["temoin"], status: "temoin", itemId: "temoin", fromAt: "temoin", toAt: "temoin" }]],
    ["texte", "temoin"],
    ["mots spéciaux", JSON.parse('{"__proto__":{"temoin":1},"constructor":"temoin","toString":"temoin","type":"__proto__","kind":"toString"}')],
  ];

  async function openAll(what: string): Promise<string[]> {
    const broken: string[] = [];
    const sessions = { a: await f.login("a"), admin: await f.login("admin") };
    for (const [name, who, load, target] of PAGES) {
      state.headers = sessions[who];
      const { html, errors } = await open(load, target?.());
      expectNoData(errors, `${what}, ${name}`);
      if (errors.length > 0) broken.push(`${name} : ${String(errors[0])}`);
      else expect(html, `${what}, ${name}`).not.toBe("");
    }
    if (process.env.QA_VERBEUX && broken.length > 0) process.stdout.write(`${what} :\n  ${broken.join("\n  ")}\n`);
    return broken;
  }

  it("témoin : base normale, toutes les pages s'affichent", async () => {
    expect(await openAll("normal")).toEqual([]);
  }, 60_000);

  it.each(JSONS)("colonnes JSON d'une autre forme : %s", async (what, value) => {
    const { db } = f.handle;
    const json = sql`${JSON.stringify(value)}::jsonb`;
    const saved = {
      jobs: await db.select().from(jobs),
      alerts: await db.select().from(alerts),
      audit: await db.select().from(auditLog),
    };
    for (const column of ["steps", "details", "publishedItems", "payload"] as const) {
      if (column === "steps") await db.update(jobs).set({ steps: json });
      if (column === "payload") await db.update(jobs).set({ payload: json }).where(eq(jobs.type, "publish"));
      if (column === "publishedItems") await db.update(screens).set({ publishedItems: json });
      if (column === "details") {
        await db.update(alerts).set({ details: json });
        await db.update(auditLog).set({ details: json });
      }
      try {
        await openAll(`${what} dans ${column}`);
      } finally {
        for (const row of saved.jobs) await db.update(jobs).set({ steps: row.steps, payload: row.payload }).where(eq(jobs.id, row.id));
        for (const row of saved.alerts) await db.update(alerts).set({ details: row.details }).where(eq(alerts.id, row.id));
        for (const row of saved.audit) await db.update(auditLog).set({ details: row.details }).where(eq(auditLog.id, row.id));
        await db.update(screens).set({ publishedItems: null });
      }
    }
  }, 120_000);

  it.each([
    ["modèles et mots spéciaux", "{name} temoin $& %s %o __proto__ ${x} </script>"],
    ["très long, emoji, sens inversé", `temoin ${`${["👨", "👩", "👧"].join(String.fromCharCode(0x200d))} `.repeat(3_000)}${String.fromCharCode(0x202e)}`],
  ])("noms piégés : %s", async (what, name) => {
    const { db } = f.handle;
    await db.update(clients).set({ name, city: name }).where(eq(clients.id, f.ids.A));
    await db.update(users).set({ name });
    await db.update(screens).set({ name });
    await db.update(media).set({ name });
    await db.update(campaigns).set({ name });
    await db.update(restaurants).set({ name }).where(eq(restaurants.id, id.restaurant));
    expect(await openAll(what)).toEqual([]);
  }, 60_000);

  it.each(["9999-12-31", "0001-01-01", "12026-01-01", "infinity"])("campagne qui commence le %s", async (startDate) => {
    await f.handle.db.update(campaigns).set({ startDate });
    try {
      await openAll(startDate);
    } finally {
      await f.handle.db.update(campaigns).set({ startDate: "2026-01-01" });
    }
  }, 60_000);

  it.each(["temoin/../../temoin.png", "/etc/temoin", "screenshots/temoin.png", "temoin"])("chemins et type enregistrés : %s → fichiers introuvables, sans erreur", async (value) => {
    const { db } = f.handle;
    state.headers = await f.login("a");
    await db.update(media).set({ thumbnailPath: value, mimeType: value });
    await db.update(screens).set({ lastScreenshotPath: value });
    try {
      for (const [load, target] of [
        [() => import("./api/medias/[id]/fichier/route"), id.media],
        [() => import("./api/medias/[id]/vignette/route"), id.media],
        [() => import("./(client)/ecrans/[id]/capture/route"), id.screen],
      ] as const) {
        const { GET } = await load();
        const response = await GET(new Request("http://localhost:3000/"), { params: Promise.resolve({ id: target }) });
        expect(response.status).toBe(404);
        expect(await response.text()).not.toMatch(/temoin/i);
      }
      await openAll(value);
    } finally {
      await db.update(media).set({ thumbnailPath: `thumbnails/${FILE_ID}.jpg`, mimeType: "image/png" });
      await db.update(screens).set({ lastScreenshotPath: `screenshots/${FILE_ID}.png` });
    }
  }, 60_000);
});

describe("QA T85a — en-têtes, adresse et flux piégés", () => {
  const LOCAL = "http://localhost:3000";
  /** Illisibles comme adresses : l'erreur de `new URL` recopie le texte, donc « temoin ». */
  const BAD_PORT = "http://localhost:99999999/temoin";
  const OPEN_BRACKET = `${LOCAL.replace("localhost", "[localhost")}/temoin`;

  it.each([BAD_PORT, OPEN_BRACKET])("témoin : %s est bien illisible, et son erreur cite la donnée", (address) => {
    let failure: unknown;
    try {
      new URL(address);
    } catch (error) {
      failure = error;
    }
    expect(everything(failure)).toMatch(/temoin/);
  });

  const upload = async (headers: Record<string, string>, body: BodyInit, search = "") => {
    const { POST } = await import("./api/medias/route");
    const all = new Headers({ origin: "http://localhost:3000", host: "localhost:3000", "x-espace-client": f.ids.A });
    for (const [name, value] of Object.entries(headers)) all.set(name, value);
    const init = { method: "POST", headers: all, body, duplex: "half" };
    return POST(new Request(`http://localhost:3000/api/medias${search}`, init as RequestInit));
  };

  it.each([
    [{ origin: "temoin" }, 403],
    [{ origin: BAD_PORT }, 403],
    [{ origin: OPEN_BRACKET }, 403],
    [{ "x-forwarded-host": "temoin, \\temoin" }, 201],
    [{ "x-espace-client": "temoin' or 1=1" }, 409],
    [{ "content-length": "temoin" }, 201],
    [{ "content-length": "-1e999" }, 201],
    [{ "content-type": "multipart/form-data; boundary=temoin" }, 201],
  ])("envoi avec %j → %i", async (headers, status) => {
    state.headers = await f.login("a");
    expect((await upload(headers as Record<string, string>, PNG)).status).toBe(status);
    expectNoData([], JSON.stringify(headers));
  });

  it.each(["?nom=%E0%A4%A%temoin", "?nom=..%2F..%2Ftemoin%00.png", `?nom=${"temoin".repeat(20_000)}`, "?nom=temoin&nom=temoin", "?%5Btemoin", "?nom=%ED%A0%80temoin"])("nom de fichier piégé", async (search) => {
    state.headers = await f.login("a");
    const response = await upload({}, PNG, search);
    expect([201, 400, 422]).toContain(response.status);
    expectNoData([], search.slice(0, 40));
  });

  it("flux coupé par une erreur qui cite le nom : réponse propre, étiquette seule au journal", async () => {
    state.headers = await f.login("a");
    for (const first of [[], [PNG]]) {
      const parts: Uint8Array[] = [...first];
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const part = parts.shift();
          if (part) controller.enqueue(part);
          else controller.error(new Error("Affiche temoin.png interrompue"));
        },
      });
      const response = await upload({ "content-length": "5000" }, body, "?nom=Affiche%20temoin.png");
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.text()).not.toMatch(/temoin/i);
      expect(vi.mocked(console.error).mock.calls.length).toBeGreaterThan(0);
      expectNoData([], "flux coupé");
    }
  });

  it.each([
    "tevee.session_token=temoin%E0%A4%A",
    "tevee.session_token=temoin.temoin; tevee.session_token=temoin",
    "temoin; =temoin; ;;; tevee.session_token=\"temoin",
    `tevee.session_token=${"temoin".repeat(5_000)}`,
    "__proto__=temoin; tevee.session_data=temoin; tevee.session_token=e30.temoin",
  ])("cookie piégé : proxy, pages et routes sans erreur", async (cookie) => {
    state.headers = new Headers({ cookie, "x-forwarded-for": "temoin, temoin", "user-agent": "temoin", "accept-language": "temoin" });
    for (const target of ["/ecrans?q=temoin", "/%E0%A4%A?temoin", "/%65crans/temoin"]) {
      expect(proxy(new NextRequest(new URL(target, LOCAL), { headers: state.headers })).status).toBeLessThan(400);
    }
    for (const [name, , load, target] of PAGES) {
      const { errors } = await open(load, target?.());
      expect(errors, name).toEqual([]);
    }
    const { GET } = await import("./api/medias/[id]/fichier/route");
    expect((await GET(new Request("http://localhost:3000/"), { params: Promise.resolve({ id: id.media }) })).status).toBe(401);
    expectNoData([], cookie.slice(0, 40));
  }, 60_000);
});
