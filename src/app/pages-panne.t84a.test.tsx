// T84a — base en panne à la énième requête de CHAQUE page, mise en page et
// route de src/app : l'erreur que Next écrirait au journal, la console et la
// réponse ne contiennent ni requête, ni valeur, ni nom, ni e-mail, ni texte
// cherché, ni identifiant, ni jeton. Code réel, de bout en bout ; Drizzle
// fabrique sa vraie erreur, sur une base ouverte comme celle de l'app web.
//
// L'inventaire est complet par construction : un fichier de Next absent de la
// liste, ou un export inconnu d'un de ces fichiers, fait échouer le premier test.
import fs from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { breakQueries, createAuthFixture, EMAILS, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { hideQueryData } from "@/server/db/errors-without-data";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  serviceHeartbeat,
  users,
} from "@/server/db/schema";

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
// Route de santé : sans sa mémoire de quelques secondes, qui cacherait les pannes suivantes.
vi.mock("@/server/health/check", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/health/check")>();
  const { readHeartbeatWithoutSession } = await import("@/server/auth");
  return { ...real, isServiceHealthy: () => real.createHealthCheck(readHeartbeatWithoutSession)() };
});

type Who = "a" | "space" | "admin" | "nobody";
type Values = Record<string, string>;
/** Un essai : la personne, l'adresse, et ce que la réponse complète doit contenir. */
interface Try {
  who: Who;
  params?: Values;
  search?: Values;
  /** Présent : essai de POST ; absent : de GET. */
  body?: () => Uint8Array;
  /** Texte de la page, « → /adresse » d'une redirection, ou statut d'une route. */
  expected: string | number;
}

/** « temoin » : dans tous les noms, dans le texte cherché, jamais dans une erreur. */
const WITNESS = "temoin";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const FILE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const id = { screen: "", media: "", campaign: "", restaurant: "" };
let f: AuthFixture;
let storageDir: string;

/** `never` : chaque page a ses propres types d'adresse. */
type Handler = (request: Request, context: never) => Promise<Response>;
interface Module {
  default?: (props: never) => unknown;
  generateMetadata?: (props: never) => Promise<unknown>;
  GET?: Handler;
  POST?: Handler;
}
/** Chaque fichier de Next de src/app. `null` : il ne lit jamais la base (composant du navigateur). */
const INVENTORY: Record<string, { load: () => Promise<Module>; tries: () => Try[] } | null> = {
  "error.tsx": null,
  "global-error.tsx": null,
  "layout.tsx": {
    load: () => import("./layout"),
    tries: () => [{ who: "a", expected: "contenu temoin" }],
  },
  "not-found.tsx": {
    load: () => import("./not-found"),
    tries: () => [{ who: "a", expected: "introuvable" }],
  },
  "page.tsx": {
    load: () => import("./page"),
    tries: () => [
      { who: "a", expected: "→ /ecrans" },
      { who: "admin", expected: "→ /admin" },
    ],
  },
  "connexion/page.tsx": {
    load: () => import("./connexion/page"),
    tries: () => [
      { who: "nobody", expected: "Connexion" },
      { who: "a", expected: "→ /ecrans" },
    ],
  },
  // Lien d'invitation (T107b2) : seule la langue lit la base (session), et elle
  // retombe sur le cookie si la base est en panne ; le jeton est lu ensuite
  // dans le navigateur.
  "invitation/page.tsx": {
    load: () => import("./invitation/page"),
    tries: () => [
      { who: "nobody", expected: "Vérification du lien" },
      { who: "a", expected: "Vérification du lien" },
    ],
  },
  "invitation/[jeton]/page.tsx": {
    load: () => import("./invitation/[jeton]/page"),
    tries: () => [{ who: "nobody", params: { jeton: "ancien-jeton" }, expected: "Vérification du lien" }],
  },
  "(client)/layout.tsx": {
    load: () => import("./(client)/layout"),
    tries: () => [{ who: "a", expected: "contenu temoin" }],
  },
  "(client)/alertes/page.tsx": {
    load: () => import("./(client)/alertes/page"),
    tries: () => [{ who: "a", expected: "Vitrine temoin" }],
  },
  "(client)/campagnes/page.tsx": {
    load: () => import("./(client)/campagnes/page"),
    tries: () => [
      { who: "a", expected: "Promo temoin" },
      { who: "space", search: { restaurant: id.restaurant, enregistree: id.campaign }, expected: "Terrasse temoin" },
    ],
  },
  "(client)/campagnes/[id]/modifier/page.tsx": {
    load: () => import("./(client)/campagnes/[id]/modifier/page"),
    tries: () => [{ who: "a", params: { id: id.campaign }, expected: "Promo temoin" }],
  },
  "(client)/campagnes/nouvelle/page.tsx": {
    load: () => import("./(client)/campagnes/nouvelle/page"),
    tries: () => [{ who: "a", expected: "Menu temoin" }],
  },
  "(client)/diffusion-express/page.tsx": {
    load: () => import("./(client)/diffusion-express/page"),
    tries: () => [{ who: "a", expected: "Menu temoin" }],
  },
  "(client)/ecrans/page.tsx": {
    load: () => import("./(client)/ecrans/page"),
    tries: () => [
      { who: "a", expected: "Vitrine temoin" },
      { who: "space", search: { restaurant: id.restaurant }, expected: "Vitrine temoin" },
    ],
  },
  "(client)/ecrans/[id]/page.tsx": {
    load: () => import("./(client)/ecrans/[id]/page"),
    tries: () => [{ who: "a", params: { id: id.screen }, expected: "Vitrine temoin" }],
  },
  "(client)/ecrans/[id]/capture/route.ts": {
    load: () => import("./(client)/ecrans/[id]/capture/route"),
    tries: () => [{ who: "a", params: { id: id.screen }, expected: 200 }],
  },
  "(client)/mediatheque/page.tsx": {
    load: () => import("./(client)/mediatheque/page"),
    tries: () => [
      { who: "a", expected: "Menu temoin" },
      { who: "space", search: { q: WITNESS }, expected: "Menu temoin" },
    ],
  },
  "(client)/planning/page.tsx": {
    load: () => import("./(client)/planning/page"),
    tries: () => [
      { who: "a", expected: "Promo temoin" },
      { who: "space", search: { ecran: id.screen, restaurant: id.restaurant }, expected: "Vitrine temoin" },
    ],
  },
  "(client)/reglages/page.tsx": {
    load: () => import("./(client)/reglages/page"),
    tries: () => [{ who: "a", expected: "Terrasse temoin" }],
  },
  "admin/layout.tsx": {
    load: () => import("./admin/layout"),
    tries: () => [{ who: "admin", expected: "contenu temoin" }],
  },
  "admin/page.tsx": {
    load: () => import("./admin/page"),
    tries: () => [{ who: "admin", search: { q: WITNESS }, expected: "Vitrine temoin" }],
  },
  "admin/clients/page.tsx": {
    load: () => import("./admin/clients/page"),
    tries: () => [{ who: "admin", expected: "Comptoir temoin" }],
  },
  "admin/clients/[id]/page.tsx": {
    load: () => import("./admin/clients/[id]/page"),
    tries: () => [{ who: "admin", params: { id: f.ids.A }, expected: "Vitrine temoin" }],
  },
  "admin/ecarts/page.tsx": {
    load: () => import("./admin/ecarts/page"),
    tries: () => [{ who: "admin", expected: "Vitrine temoin" }],
  },
  "admin/ecrans/[id]/page.tsx": {
    load: () => import("./admin/ecrans/[id]/page"),
    tries: () => [{ who: "admin", params: { id: id.screen }, expected: "Vitrine temoin" }],
  },
  "admin/equipe/page.tsx": {
    load: () => import("./admin/equipe/page"),
    tries: () => [{ who: "admin", expected: "Zoé Temoin" }],
  },
  "admin/journal/page.tsx": {
    load: () => import("./admin/journal/page"),
    tries: () => [{ who: "admin", search: { client: f.ids.A, action: "screen.assign" }, expected: "Comptoir temoin" }],
  },
  "api/medias/route.ts": {
    load: () => import("./api/medias/route"),
    tries: () => [{ who: "a", search: { nom: "Affiche temoin.png" }, body: () => PNG, expected: 201 }],
  },
  "api/medias/[id]/fichier/route.ts": {
    load: () => import("./api/medias/[id]/fichier/route"),
    tries: () => [{ who: "a", params: { id: id.media }, expected: 200 }],
  },
  "api/medias/[id]/vignette/route.ts": {
    load: () => import("./api/medias/[id]/vignette/route"),
    tries: () => [{ who: "a", params: { id: id.media }, expected: 200 }],
  },
  "api/sante/route.ts": {
    load: () => import("./api/sante/route"),
    tries: () => [{ who: "nobody", expected: 200 }],
  },
};

/** Exports sans code à exécuter, et ceux que `open` exécute. */
const KNOWN_EXPORTS = ["default", "generateMetadata", "metadata", "viewport", "dynamic", "GET", "POST"];
const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;
interface Outcome {
  /** Ce que la personne reçoit. */
  answer: string | number;
  body: string;
  /** Erreurs sorties de la page (ou d'un composant imbriqué) : celles que Next écrit au journal. */
  errors: unknown[];
}

/** Ce que fait Next : titre, page, puis rendu en flux de tout ce qu'elle contient. */
async function open(file: Module, { params = {}, search = {}, body }: Try): Promise<Outcome> {
  const errors: unknown[] = [];
  const outcome: Outcome = { answer: "", body: "", errors };
  const attempt = async (work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      const digest = String((error as { digest?: unknown }).digest);
      if (digest.startsWith("NEXT_")) outcome.answer = `→ ${digest.split(";")[2]}`;
      else errors.push(error);
    }
  };
  const handler = body ? file.POST : file.GET;
  if (handler) {
    const url = `http://localhost:3000/?${new URLSearchParams(search)}`;
    const sent = body?.();
    const headers = new Headers(state.headers);
    if (sent) for (const [name, value] of [["content-length", String(sent.length)], ["x-espace-client", f.ids.A], ["origin", "http://localhost:3000"], ["host", "localhost:3000"]] as const) headers.set(name, value);
    const request = new Request(url, sent ? { method: "POST", headers, body: Buffer.from(sent) } : { headers });
    await attempt(async () => {
      const response = await handler(request, { params: Promise.resolve(params) } as never);
      outcome.answer = response.status;
      outcome.body = await response.text();
    });
    return outcome;
  }
  const props = { params: Promise.resolve(params), searchParams: Promise.resolve(search), children: "contenu temoin" } as never;
  await attempt(async () => void (await file.generateMetadata?.(props)));
  await attempt(async () => {
    const page = (await file.default!(props)) as ReactNode;
    const stream = await renderToReadableStream(page, { onError: (error: unknown) => void errors.push(error) });
    await stream.allReady;
    outcome.answer = await new Response(stream).text();
  });
  return outcome;
}

/** Une panne laisse finir les lectures lancées en parallèle : elles ne doivent pas toucher l'essai suivant. */
async function settle(down: { count: number }): Promise<void> {
  for (let before = -1; before !== down.count; ) {
    before = down.count;
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t84a-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = hideQueryData(f.handle);
  const { db } = f.handle;
  const clientId = f.ids.A;
  const one = async <T,>(rows: Promise<T[]>): Promise<T> => (await rows)[0]!;
  await db.update(clients).set({ name: sql`'Comptoir temoin ' || ${clients.name}`, city: "Ville temoin" });
  await db.update(users).set({ name: "Zoé Temoin" });
  id.restaurant = (await one(db.insert(restaurants).values({ clientId, name: "Terrasse temoin" }).returning())).id;
  id.screen = (
    await one(
      db
        .insert(screens)
        .values({
          clientId, restaurantId: id.restaurant, name: "Vitrine temoin", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31,
          online: true, lastSeenAt: new Date(), lastScreenshotPath: `screenshots/${FILE_ID}.png`, lastScreenshotAt: new Date(),
        })
        .returning(),
    )
  ).id;
  // Un écran libre, et un second restaurant avec un écran : les pages montrent alors le choix du restaurant.
  const other = (await one(db.insert(restaurants).values({ clientId, name: "Bar temoin" }).returning())).id;
  await db.insert(screens).values([
    { name: "Écran libre temoin", xiboDisplayId: 2 },
    { clientId, restaurantId: other, name: "Bar temoin", xiboDisplayId: 3, xiboDisplayGroupId: 23, xiboPlaylistId: 33 },
  ]);
  id.media = (
    await one(
      db
        .insert(media)
        .values({ clientId, name: "Menu temoin", type: "image", sizeBytes: PNG.length, mimeType: "image/png", xiboMediaId: 11, thumbnailPath: `thumbnails/${FILE_ID}.jpg` })
        .returning(),
    )
  ).id;
  for (const [folder, name] of [["screenshots", `${FILE_ID}.png`], ["thumbnails", `${FILE_ID}.jpg`], ["media", `${id.media}.png`]] as const) {
    await mkdir(path.join(storageDir, folder), { recursive: true });
    await writeFile(path.join(storageDir, folder, name), PNG);
  }
  await db.insert(screenItems).values({ screenId: id.screen, mediaId: id.media, position: 0 });
  await db.insert(jobs).values([
    { clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: id.screen } },
    { clientId, type: "publish", status: "failed", createdByRole: "client", payload: { screenId: id.screen }, error: "Panne temoin" },
  ]);
  id.campaign = (
    await one(
      db.insert(campaigns).values({ clientId, name: "Promo temoin", frequency: "daily", allDay: true, startDate: "2026-01-01", mode: "replace" }).returning(),
    )
  ).id;
  await db.insert(campaignMedia).values({ campaignId: id.campaign, mediaId: id.media, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: id.campaign, screenId: id.screen });
  const broadcast = await one(
    db
      .insert(expressBroadcasts)
      .values({ clientId, mediaId: id.media, startsAt: new Date(Date.now() - 3_600_000), endsAt: new Date(Date.now() + 86_400_000), status: "active", xiboEventId: 70 })
      .returning(),
  );
  await db.insert(expressBroadcastScreens).values({ broadcastId: broadcast.id, screenId: id.screen });
  const target = { clientId, targetId: id.screen, message: "Vitrine temoin" };
  await db.insert(alerts).values([
    { ...target, type: "screen_offline", targetType: "screen", details: { screenId: id.screen } },
    { ...target, type: "reconcile_drift", adminOnly: true, targetType: "reconcile", details: { screenId: id.screen, kind: "widget_missing", mediaName: "Menu temoin", missing: 1, expectedCount: 2 } },
  ]);
  await db.insert(auditLog).values({ actorUserId: f.ids.admin, clientId, action: "screen.assign", targetType: "screen", targetId: id.screen });
  const now = new Date(Date.now() + 60_000);
  await db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: now, lastSyncOkAt: now });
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

async function logIn(who: Who): Promise<void> {
  state.headers = who === "nobody" ? new Headers() : await f.login(who === "a" ? "a" : "admin");
  if (who === "space") await f.service.openClientSpace((await f.service.getSession(state.headers))!, f.ids.A);
}

/**
 * Essais de pages publiques (« fichier · personne ») qui ne laissent jamais
 * sortir d'erreur, même la base en panne : leur seule lecture de la base (la
 * session, pour la langue) retombe sur la page sans session. Liste exacte
 * (T160) : tout autre essai d'une page doit voir passer au moins une erreur,
 * y compris la connexion d'une personne déjà connectée (redirection).
 */
const NEVER_FAILING = new Set(["connexion/page.tsx · nobody", "invitation/page.tsx · nobody", "invitation/page.tsx · a", "invitation/[jeton]/page.tsx · nobody"]);

describe("T84a — base en panne pendant une page ou une route : aucune donnée ne sort", () => {
  it("inventaire complet de src/app", async () => {
    const special = /^(page|layout|template|default|loading|error|global-error|not-found|forbidden|unauthorized|route)\.[jt]sx?$|^(sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\d*\.[jt]sx?$/;
    const files = fs
      .readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll(path.sep, "/"))
      .filter((file) => special.test(path.posix.basename(file)));
    expect(files.sort()).toEqual(Object.keys(INVENTORY).sort());
    for (const key of NEVER_FAILING) {
      const [file, who] = key.split(" · ");
      expect(INVENTORY[file!]?.tries().some((attempt) => attempt.who === who), key).toBe(true);
    }
    for (const [file, entry] of Object.entries(INVENTORY)) {
      if (entry) expect(KNOWN_EXPORTS, file).toEqual(expect.arrayContaining(Object.keys(await entry.load())));
      else expect(fs.readFileSync(path.join(import.meta.dirname, file), "utf8"), file).toMatch(/^"use client";/);
    }
  });

  it.each(Object.keys(INVENTORY).filter((file) => INVENTORY[file] !== null))("%s", async (file) => {
    const { load, tries } = INVENTORY[file]!;
    const opened = await load();
    // Une route qui a plusieurs méthodes : chacune a son essai.
    const tried = new Set(tries().map(({ body }) => (body ? "POST" : "GET")));
    for (const method of ["GET", "POST"] as const) {
      if (opened[method]) expect(tried.has(method), `${file} : ajouter un essai pour ${method}`).toBe(true);
    }
    for (const attempt of tries()) {
      await logIn(attempt.who);
      const secrets = [...Object.values(EMAILS), ...(state.headers.get("cookie")?.match(/[\w%-]{20,}/g) ?? [])];
      let answer: Outcome["answer"] = "";
      let failures = 0;
      for (let at = 0; ; at++) {
        expect(at).toBeLessThan(80);
        let hits = 0;
        // Panne qui dure, puis panne brève : la seconde finit par ne plus rien toucher, la page s'affiche.
        for (const lasting of [true, false]) {
          for (const method of METHODS) vi.mocked(console[method]).mockClear();
          const down = breakQueries(f.handle, (_text, index) => (lasting ? index >= at : index === at));
          const outcome = await open(opened, attempt);
          await settle(down);
          down.repair();
          ({ hits } = down);
          ({ answer } = outcome);
          failures += outcome.errors.length;
          const where = `${attempt.who}, requête ${at}, ${lasting ? "panne qui dure" : "panne brève"}`;
          if (hits === 0) expect(outcome.errors, where).toEqual([]);
          const written = METHODS.flatMap((method) => vi.mocked(console[method]).mock.calls);
          const text = everything([outcome.errors, written, hits === 0 ? "" : outcome.body]);
          expect(text, where).not.toMatch(/temoin|Failed query|connexion refusée|Comptoir|Martin|\$\d|[0-9a-f]{8}-[0-9a-f]{4}-/i);
          for (const secret of secrets) expect(text, where).not.toContain(secret);
          for (const error of outcome.errors) {
            expect(error, where).toBeInstanceOf(Error);
            const { message, stack } = error as Error;
            // Quoi (nature de la requête, tables), quel code, et où dans notre code.
            expect(message, where).toMatch(/^(Requête à la base \((select|insert|update|delete) [a-z_, ]+\)|Requête à la base \(transaction\)|Lecture de la session) impossible\u00a0: ECONNREFUSED\.$/);
            expect(stack!.replaceAll("errors-without-data", ""), where).toMatch(/\/src\/(app|server)\/[^\n]+\.tsx?:\d+/);
          }
        }
        if (hits === 0) break;
      }
      // La base revenue, la page s'affiche avec ses données : toutes ses requêtes ont donc été essayées.
      if (typeof attempt.expected === "number") expect(answer).toBe(attempt.expected);
      else expect(answer).toContain(attempt.expected);
      // Pages publiques (T107b2) : liste exacte des essais sans erreur (T160).
      const key = `${file} · ${attempt.who}`;
      if (NEVER_FAILING.has(key)) expect(failures, key).toBe(0);
      else if (/page\.tsx$|fichier|vignette|capture/.test(file)) expect(failures, key).toBeGreaterThan(0);
    }
  }, 120_000);
});

// T85a — inventaire dans docs/decisions.md : aucune erreur qui n'est pas de la
// base ne sort d'une page ou d'une route avec une donnée de client.
describe("T85a — sans panne de la base : ni une adresse piégée, ni un fichier illisible ne font sortir une donnée", () => {
  /** Tous les paramètres d'adresse lus par une page. */
  const NAMES = ["q", "semaine", "ecran", "restaurant", "erreur", "onglet", "enregistree", "client", "utilisateur", "action", "page", "demande", "media", "alerte", "type", "nom", "v", "compte", "resultat"];
  const lone = String.fromCharCode(0xd800);
  const nul = String.fromCharCode(0);
  const TRAPS: [string, unknown][] = [
    ["répété dans l'adresse", ["temoin", "temoin"]],
    ["mots spéciaux du code", "__proto__"],
    ["ponctuation", '[{"temoin(%E0%A4%A'],
    ["date impossible", "2026-13-45 temoin"],
    ["nombre démesuré", "9".repeat(400)],
    ["caractère nul", `temoin${nul}`],
    ["moitié de caractère", `temoin${lone}`],
    ["très long", "temoin".repeat(5_000)],
  ];
  const written = () => everything(METHODS.flatMap((method) => vi.mocked(console[method]).mock.calls));

  it("la liste des paramètres est complète", () => {
    const read = Object.keys(INVENTORY).flatMap((file) => {
      const source = fs.readFileSync(path.join(import.meta.dirname, file), "utf8");
      const destructured = [...source.matchAll(/const \{([^}]+)\} = \(?await (?:props\.)?searchParams/g)].flatMap((m) => m[1]!.split(",").map((name) => name.trim()));
      return [...destructured, ...[...source.matchAll(/\b(?:searchParams|params|query|sp)\.([a-z]\w*)/g)].map((m) => m[1]!)];
    });
    expect(read.length).toBeGreaterThan(10);
    expect(NAMES).toEqual(expect.arrayContaining(read.filter((name) => name !== "then")));
  });

  it.each(Object.keys(INVENTORY).filter((file) => INVENTORY[file] !== null))("adresse piégée : %s", async (file) => {
    const { load, tries } = INVENTORY[file]!;
    const opened = await load();
    for (const attempt of tries()) {
      await logIn(attempt.who);
      for (const [what, value] of TRAPS) {
        const search = Object.fromEntries(NAMES.map((name) => [name, value])) as Values;
        // Dans le chemin, Next ne donne jamais un tableau pour `[id]`.
        const paths = attempt.params && !Array.isArray(value) ? [attempt.params, { id: String(value) }] : [attempt.params];
        for (const params of paths) {
          const { errors, answer } = await open(opened, { ...attempt, params, search });
          expect(errors, `${attempt.who}, ${what}`).toEqual([]);
          expect(answer, `${attempt.who}, ${what}`).not.toBe("");
          expect(written(), `${attempt.who}, ${what}`).not.toMatch(/temoin/i);
        }
      }
    }
  }, 120_000);

  it.each([
    ["api/medias/[id]/fichier/route.ts", () => `media/${id.media}.png`],
    ["api/medias/[id]/vignette/route.ts", () => `thumbnails/${FILE_ID}.jpg`],
    ["(client)/ecrans/[id]/capture/route.ts", () => `screenshots/${FILE_ID}.png`],
  ])("fichier absent, remplacé par un dossier ou un lien, stockage débranché : %s", async (file, stored) => {
    const { load, tries } = INVENTORY[file]!;
    const [opened, attempt] = [await load(), tries()[0]!];
    await logIn(attempt.who);
    const full = path.join(storageDir, stored());
    const outcomes: Record<string, Outcome> = {};
    try {
      await rm(full);
      outcomes.absent = await open(opened, attempt);
      await mkdir(full);
      outcomes.dossier = await open(opened, attempt);
      await rm(full, { recursive: true });
      await symlink("/etc/hostname", full);
      outcomes.lien = await open(opened, attempt);
      vi.stubEnv("STORAGE_DIR", path.join(storageDir, "debranche"));
      outcomes.stockage = await open(opened, attempt);
    } finally {
      vi.stubEnv("STORAGE_DIR", storageDir);
      await rm(full, { recursive: true, force: true });
      await writeFile(full, PNG);
    }
    for (const [what, { answer, errors }] of Object.entries(outcomes)) expect([what, answer, errors]).toEqual([what, 404, []]);
    expect(written()).not.toMatch(/temoin/i);
    expect((await open(opened, attempt)).answer).toBe(200);
  });
});
