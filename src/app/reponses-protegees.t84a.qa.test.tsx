// QA T84a — les réponses de l'app sont les mêmes avec et sans la protection.
// Une seule base : tout le tableau est joué d'abord sur la base nue, puis,
// après `hideQueryData`, une seconde fois. Statuts, corps, en-têtes,
// redirections et « introuvable » doivent être identiques, base en marche comme
// en panne à chaque requête ; seules les erreurs qui sortent changent.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { breakQueries, createAuthFixture, everything, withoutIds, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { hideQueryData } from "@/server/db/errors-without-data";
import { media, restaurants, screens, serviceHeartbeat } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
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
vi.mock("@/server/health/check", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/health/check")>();
  const { readHeartbeatWithoutSession } = await import("@/server/auth");
  return { ...real, isServiceHealthy: () => real.createHealthCheck(readHeartbeatWithoutSession)() };
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FILE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const UNKNOWN = "11111111-2222-4333-8444-555555555555";
const id = { screen: "", media: "" };
let f: AuthFixture;
let storageDir: string;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-qa-t84a-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const [place] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Terrasse secrete" }).returning();
  const [screen] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, restaurantId: place!.id, name: "Vitrine secrete", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31, online: false, lastScreenshotPath: `screenshots/${FILE_ID}.png`, lastScreenshotAt: new Date() })
    .returning();
  const [image] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Menu secrete", type: "image", sizeBytes: PNG.length, mimeType: "image/png", thumbnailPath: `thumbnails/${FILE_ID}.jpg` })
    .returning();
  Object.assign(id, { screen: screen!.id, media: image!.id });
  for (const [folder, name] of [["screenshots", `${FILE_ID}.png`], ["thumbnails", `${FILE_ID}.jpg`], ["media", `${id.media}.png`]] as const) {
    await mkdir(path.join(storageDir, folder), { recursive: true });
    await writeFile(path.join(storageDir, folder, name), PNG);
  }
  const now = new Date(Date.now() + 60_000);
  await db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: now, lastSyncOkAt: now });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

type Who = "a" | "b" | "admin" | "nobody";
interface Seen {
  /** Statut, en-têtes et corps d'une route ; redirection ou « introuvable » ; « page » si elle s'affiche. */
  answer: string;
  errors: unknown[];
}
type Run = (who: Who, target: string) => Promise<Seen>;

async function watch(work: (errors: unknown[]) => Promise<string>): Promise<Seen> {
  const errors: unknown[] = [];
  let answer = "erreur";
  try {
    answer = await work(errors);
  } catch (error) {
    const digest = String((error as { digest?: unknown }).digest);
    if (digest.startsWith("NEXT_")) answer = digest;
    else errors.push(error);
  }
  return { answer, errors };
}
type RouteModule = { GET?: (request: Request, context: never) => Promise<Response>; POST?: (request: Request, context: never) => Promise<Response> };
const route = (load: () => Promise<RouteModule>, init: () => { headers?: Record<string, string>; body?: Buffer<ArrayBuffer> } = () => ({})): Run => async (_who, target) =>
  watch(async () => {
    const file = await load();
    const { headers, body } = init();
    const all = new Headers(state.headers);
    for (const [name, value] of Object.entries(headers ?? {})) all.set(name, value);
    const request = new Request("http://localhost:3000/x?nom=Affiche%20secrete.png", { method: body ? "POST" : "GET", headers: all, body });
    const response = await (file.GET ?? file.POST)!(request, { params: Promise.resolve({ id: target }) } as never);
    const text = Buffer.from(await response.arrayBuffer()).toString("latin1");
    return withoutIds(JSON.stringify([response.status, [...response.headers], text]));
  });
const page = (load: () => Promise<{ default: (props: never) => unknown }>): Run => async (_who, target) =>
  watch(async (errors) => {
    const node = (await (await load()).default({ params: Promise.resolve({ id: target }), searchParams: Promise.resolve({ q: "secrete", ecran: target, client: target }), children: "dedans" } as never)) as ReactNode;
    const stream = await renderToReadableStream(node, { onError: (error: unknown) => void errors.push(error) });
    await stream.allReady;
    await new Response(stream).text();
    return errors.length === 0 ? "page" : "erreur";
  });
const upload = (size: string, body = PNG): (() => { headers: Record<string, string>; body: Buffer<ArrayBuffer> }) => () => ({
  headers: { "content-length": size, "x-espace-client": f.ids.A, origin: "http://localhost:3000", host: "localhost:3000" },
  body: Buffer.from(body),
});

const PLACES: Record<string, { run: Run; target: () => string; who: Who[] }> = {
  capture: { run: route(() => import("./(client)/ecrans/[id]/capture/route")), target: () => id.screen, who: ["a", "b", "admin", "nobody"] },
  fichier: { run: route(() => import("./api/medias/[id]/fichier/route")), target: () => id.media, who: ["a", "b", "admin", "nobody"] },
  vignette: { run: route(() => import("./api/medias/[id]/vignette/route")), target: () => id.media, who: ["a", "b", "admin", "nobody"] },
  "envoi d'un média": { run: route(() => import("./api/medias/route"), upload(String(PNG.length))), target: () => "", who: ["a", "b", "admin", "nobody"] },
  "envoi trop gros": { run: route(() => import("./api/medias/route"), upload("99999999999")), target: () => "", who: ["a"] },
  "envoi illisible": { run: route(() => import("./api/medias/route"), upload("9", Buffer.from("bonjour !"))), target: () => "", who: ["a"] },
  santé: { run: route(() => import("./api/sante/route")), target: () => "", who: ["nobody"] },
  écran: { run: page(() => import("./(client)/ecrans/[id]/page")), target: () => id.screen, who: ["a", "b", "admin", "nobody"] },
  "écran, espace admin": { run: page(() => import("./admin/ecrans/[id]/page")), target: () => id.screen, who: ["a", "admin", "nobody"] },
  "client, espace admin": { run: page(() => import("./admin/clients/[id]/page")), target: () => f.ids.A, who: ["b", "admin", "nobody"] },
  campagne: { run: page(() => import("./(client)/campagnes/[id]/modifier/page")), target: () => UNKNOWN, who: ["a", "nobody"] },
  médiathèque: { run: page(() => import("./(client)/mediatheque/page")), target: () => id.screen, who: ["a", "admin", "nobody"] },
  journal: { run: page(() => import("./admin/journal/page")), target: () => "pas-un-identifiant", who: ["a", "admin", "nobody"] },
};

async function settle(down: { count: number }): Promise<void> {
  for (let before = -1; before !== down.count; ) {
    before = down.count;
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Tout le tableau : chaque lieu, chaque personne, la bonne cible, une inconnue et une mal formée, puis la panne à chaque requête. */
async function playAll(): Promise<{ answers: Record<string, string>; errors: unknown[]; labels: string[]; printed: unknown[] }> {
  const all = { answers: {} as Record<string, string>, errors: [] as unknown[], labels: [] as string[], printed: [] as unknown[] };
  for (const method of ["error", "warn", "log", "info"] as const) vi.spyOn(console, method).mockImplementation((...args) => void all.printed.push(args));
  for (const [name, { run, target, who }] of Object.entries(PLACES)) {
    for (const person of who) {
      state.headers = person === "nobody" ? new Headers() : await f.login(person);
      const keep = (where: string, seen: Seen) => {
        all.answers[`${name}, ${person}, ${where}`] = seen.answer;
        all.errors.push(...seen.errors);
        all.labels.push(...seen.errors.map((error) => `${name}, ${person}, ${where} : ${safeErrorLabel(error)}`));
      };
      if (target() !== "") for (const other of [UNKNOWN, "pas-un-identifiant", "' or 1=1 --", ""]) keep(`cible « ${other} »`, await run(person, other));
      for (let at = 0; ; at++) {
        expect(at).toBeLessThan(80);
        const down = breakQueries(f.handle, (_text, index) => index === at, "57P01");
        const seen = await run(person, target());
        await settle(down);
        down.repair();
        keep(down.hits === 0 ? "base en marche" : `panne à la requête ${at}`, seen);
        if (down.hits === 0) break;
      }
    }
  }
  vi.restoreAllMocks();
  return all;
}

describe("QA T84a — mêmes réponses avec et sans la protection", () => {
  it("statuts, corps, en-têtes, redirections et « introuvable » identiques ; plus aucune donnée dans les erreurs", async () => {
    const before = await playAll();
    hideQueryData(f.handle);
    const after = await playAll();

    expect(after.answers).toEqual(before.answers);
    expect(after.labels).toEqual(before.labels);
    expect(before.errors.length).toBeGreaterThan(20);
    expect(everything(before.errors)).toMatch(/Failed query/);
    expect(everything(before.errors)).toContain(id.media);
    for (const text of [everything(after.errors), everything(after.printed)]) {
      expect(text).not.toMatch(/Failed query|secrete|\$\d|example\.(com|fr)|[0-9a-f]{8}-[0-9a-f]{4}-/i);
    }

    // Et ces réponses sont les bonnes : chacun chez soi.
    const seen = (key: string) => after.answers[key]!;
    for (const place of ["capture", "fichier", "vignette"]) {
      expect(seen(`${place}, a, base en marche`), place).toMatch(/^\[200,/);
      for (const person of ["b", "nobody"]) expect(seen(`${place}, ${person}, base en marche`), place).toMatch(/^\[40[14],/);
      for (const other of [UNKNOWN, "pas-un-identifiant", "' or 1=1 --"]) expect(seen(`${place}, a, cible « ${other} »`), place).toMatch(/^\[404,/);
    }
    expect(seen("envoi d'un média, a, base en marche")).toMatch(/^\[201,/);
    for (const person of ["b", "admin", "nobody"]) expect(seen(`envoi d'un média, ${person}, base en marche`)).toMatch(/^\[4\d\d,/);
    expect(seen("envoi trop gros, a, base en marche")).toMatch(/^\[413,/);
    expect(seen("envoi illisible, a, base en marche")).toMatch(/^\[4\d\d,/);
    expect(seen("santé, nobody, base en marche")).toMatch(/^\[200,.*\{\\"ok\\":true\}/);
    expect(seen("santé, nobody, panne à la requête 0")).toMatch(/^\[503,.*\{\\"ok\\":false\}/);
    expect(seen("écran, a, base en marche")).toBe("page");
    expect(seen("écran, b, base en marche")).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(seen("écran, admin, base en marche")).toMatch(/^NEXT_REDIRECT;.*;\/admin;/);
    expect(seen("écran, nobody, base en marche")).toMatch(/^NEXT_REDIRECT;.*;\/connexion;/);
    expect(seen("écran, espace admin, a, base en marche")).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(seen("client, espace admin, b, base en marche")).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(seen("client, espace admin, admin, base en marche")).toBe("page");
    expect(seen("campagne, a, base en marche")).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(seen("journal, a, base en marche")).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  }, 300_000);
});
