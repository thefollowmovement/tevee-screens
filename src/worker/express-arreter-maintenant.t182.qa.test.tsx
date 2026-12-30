// T182 (QA) : « Arrêter maintenant » de bout en bout (page « Diffusion express »
// rendue côté serveur avec une vraie session, vraie action `annulerDiffusion`,
// garde, base PGlite, worker et Xibo simulé). A à l'antenne, remplacée par B
// dont le visuel est encore en préparation : A reste à l'écran et sa ligne
// propose « Arrêter maintenant » ; un appui retire A sans attendre B ; B qui
// démarre fait aussi disparaître le bouton. Cas limites : plusieurs lignes à la
// fois (aides distinctes), remplacement partiel, Xibo en panne pendant l'arrêt,
// client désactivé, espace admin ouvert sur le client, anglais, motif enregistré
// avec des espaces insécables, isolation entre clients, message admin.
// Règle T38 : dates calculées depuis l'horloge réelle, jamais écrites en dur.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, EXPRESS_WAITING_REPLACEMENT, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, expressBroadcasts, jobs, media, screens, sessions, users } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { createXiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const idle = { status: "idle" } as const;

const STOP_NOW = { fr: "Arrêter maintenant", en: "Stop now" } as const;
const HELP = {
  fr: "L'écran reviendra au contenu habituel jusqu'au démarrage de la nouvelle diffusion.",
  en: "The screen will go back to its usual content until the new broadcast starts.",
} as const;
const WAITING_MSG = {
  fr: "Reste à l'écran jusqu'au démarrage de la nouvelle diffusion.",
  en: "Stays on screen until the new broadcast starts.",
} as const;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
let offset = 0;
/** Écrans : Vitrine et Caisse chez A, Comptoir chez B. */
const ids = { vitrine: "", caisse: "", comptoir: "" };
let ctx: { a: AccessContext; b: AccessContext; admin: AccessContext };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now() + offset);
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t182-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  data = createDataAccess(f.handle.db);
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0 },
    logger: silent,
    now: () => new Date(Date.now() + offset),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  ctx = {
    a: { userId: f.ids.userA, role: "client", clientId: f.ids.A },
    b: { userId: f.ids.userB, role: "client", clientId: f.ids.B },
    admin: { userId: f.ids.admin, role: "admin", clientId: null },
  };
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  await rm(storageDir, { recursive: true, force: true });
});

const db = () => f.handle.db;
const now = () => new Date(Date.now() + offset);
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const lastJobOf = async (broadcastId: string) =>
  (await db().select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id))
    .filter((j) => j.payload.broadcastId === broadcastId)
    .at(-1)!;

/** Ce que fait la boucle du worker : retraits à prévoir, puis toutes les tâches dues. */
async function worker() {
  for (let round = 0; round < 10; round++) {
    const created = await scheduleExpressCleanups(deps);
    let ran = 0;
    while (await runNextJob(deps, JOB_HANDLERS)) if (++ran > 80) throw new Error("boucle ?");
    if (created === 0 && ran === 0) return;
  }
  throw new Error("boucle ?");
}

async function attempt(run: () => Promise<unknown>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function adminActions() {
  state.headers = await f.login("admin");
  return import("@/app/admin/gestion-actions");
}
async function screenForm(screenId: string, extra: Record<string, string> = {}): Promise<FormData> {
  const current = await screenRow(screenId);
  const [latest] = await db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(sql`${jobs.createdAt} DESC`)
    .limit(1);
  const fd = new FormData();
  const values = { screenId, attenduClientId: current.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra };
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const assign = async (screenId: string, clientId: string, nom: string) => {
  const a = await adminActions();
  return attempt(async () => a.attribuerEcran(idle, await screenForm(screenId, { clientId, nom })));
};
const removeScreen = async (screenId: string) => {
  const a = await adminActions();
  return attempt(async () => a.retirerEcran(idle, await screenForm(screenId)));
};

type Who = "a" | "b" | "adminAsA" | "adminAsB";
/** En-têtes d'une session : gérant A ou B, ou admin avec l'espace d'un client ouvert. */
async function sessionOf(who: Who): Promise<Headers> {
  if (who === "a" || who === "b") return f.login(who);
  const headers = await f.login("admin");
  await db()
    .update(sessions)
    .set({ actingAsClientId: who === "adminAsA" ? f.ids.A : f.ids.B })
    .where(eq(sessions.userId, f.ids.admin));
  return headers;
}

async function page(who: Who): Promise<string> {
  state.headers = await sessionOf(who);
  const mod = await import("@/app/(client)/diffusion-express/page");
  const element = await (mod.default as () => Promise<ReactElement>)();
  return renderToStaticMarkup(element).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** Lignes de la liste qui contiennent ce visuel. */
function linesOf(html: string, mediaName: string): string[] {
  return html
    .split('<li data-testid="diffusion"')
    .slice(1)
    .map((l) => l.slice(0, l.indexOf("</li>")))
    .filter((l) => l.includes(`>${mediaName}</h3>`));
}
function lineOf(html: string, mediaName: string): string {
  const found = linesOf(html, mediaName);
  expect(found, `ligne « ${mediaName} »`).toHaveLength(1);
  return found[0]!;
}

/** Appui sur le bouton de la ligne (vraie action serveur, champs du formulaire rendu). */
async function press(who: Who, broadcastId: string, espaceClientId = who === "b" || who === "adminAsB" ? f.ids.B : f.ids.A) {
  state.headers = await sessionOf(who);
  const { annulerDiffusion } = await import("@/app/(client)/diffusion-express/actions");
  const fd = new FormData();
  fd.set("id", broadcastId);
  fd.set("espaceClientId", espaceClientId);
  return annulerDiffusion({ status: "idle", message: "" } as Parameters<typeof annulerDiffusion>[0], fd);
}

/** Champs cachés du formulaire d'une ligne (ce que le navigateur enverrait). */
function hiddenFields(line: string): Record<string, string> {
  return Object.fromEntries([...line.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\/>/g)].map((m) => [m[1]!, m[2]!]));
}

/** Bouton « Arrêter maintenant » de la ligne : étiquette, aide reliée, rien d'autre. */
function expectStopNow(html: string, line: string, mediaName: string, locale: "fr" | "en" = "fr") {
  const label = locale === "fr" ? `Arrêter maintenant « ${mediaName} »` : `Stop “${mediaName}” now`;
  const button = line.match(/<button type="submit"[^>]*>[^<]*<\/button>/g) ?? [];
  expect(button, "un seul bouton dans la ligne").toHaveLength(1);
  expect(button[0]).toContain(`aria-label="${label}"`);
  expect(button[0]).toMatch(new RegExp(`>${STOP_NOW[locale]}</button>$`));
  const describedBy = button[0]!.match(/aria-describedby="([^"]+)"/)?.[1];
  expect(describedBy, "aide reliée par aria-describedby").toBeTruthy();
  // L'aide est dans la ligne, et son identifiant est unique dans toute la page.
  expect(line).toContain(`id="${describedBy}"`);
  expect(html.split(`id="${describedBy}"`)).toHaveLength(2);
  const help = line.match(new RegExp(`<p id="${describedBy!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>([^<]*)</p>`))?.[1];
  expect(help).toBe(HELP[locale]);
  expect(line).toContain(WAITING_MSG[locale]);
  expect(line).not.toContain(locale === "fr" ? "Réessayer" : "Try stopping");
  expect(line, "pas de nouvelle confirmation").not.toContain("<dialog");
  return describedBy!;
}
function expectNoStopNow(line: string) {
  for (const text of [STOP_NOW.fr, STOP_NOW.en, HELP.fr, HELP.en, 'data-testid="aide-arreter-maintenant"']) expect(line).not.toContain(text);
  // Le seul aria-describedby permis est celui de la boîte de confirmation d'« Arrêter ».
  for (const m of line.matchAll(/<button type="submit"[^>]*>/g)) expect(m[0]).not.toContain("aria-describedby");
}

/** Visuel déjà dans Xibo ; `ready` faux = encore en préparation dans Xibo. */
async function visual(name: string, ready: boolean, clientId = f.ids.A) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: `${xiboMediaId}.jpg`,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released: ready ? 1 : 0,
  });
  const [m] = await db().insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId }).returning();
  return m!;
}
const release = (m: typeof media.$inferSelect) => mock.control({ type: "mediaReleased", mediaId: m.xiboMediaId!, released: 1 });

async function launch(screenIds: string[], mediaId: string, who: AccessContext = ctx.a, endsAt = new Date(now().getTime() + HOUR)) {
  return (await createExpressBroadcast(who, { mediaId, screenIds, endsAt }, { data, now: now() })).broadcast.id;
}
const groupOf = async (screenId: string) => (await screenRow(screenId)).xiboDisplayGroupId!;
const expressEventIdsOn = async (screenId: string) => {
  const g = await groupOf(screenId);
  return [...mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY && e.displayGroupIds.includes(g)).map((e) => e.eventId);
};

/**
 * A (prête) à l'antenne sur `aScreens` ; une minute plus tard, B (visuel en
 * préparation) la reprend sur `bScreens`. Horloge du banc dans le passé :
 * la page (vraie heure) voit les deux diffusions commencées.
 */
async function aReplacedByPreparing(aScreens: string[], bScreens: string[], names = { a: "Promo café", b: "Soldes d'hiver" }) {
  offset = -10 * MIN;
  const aMedia = await visual(names.a, true);
  const a = await launch(aScreens, aMedia.id);
  await worker();
  const aEventId = (await row(a)).xiboEventId!;
  expect(aEventId).not.toBeNull();
  offset = -9 * MIN;
  const bMedia = await visual(names.b, false);
  const b = await launch(bScreens, bMedia.id);
  await worker();
  expect((await row(b)).status).toBe("pending");
  return { a, b, aEventId, bMedia };
}

beforeEach(async () => {
  offset = 0;
  await db().delete(expressBroadcasts);
  await db().delete(jobs);
  await db().delete(alerts);
  await db().delete(screens);
  await db().delete(media);
  await db().delete(sessions);
  await db().delete(auditLog);
  await db().update(users).set({ locale: "fr" });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  for (const [key, n, clientId, name] of [
    ["vitrine", 1, f.ids.A, "Vitrine"],
    ["caisse", 3, f.ids.A, "Caisse"],
    ["comptoir", 2, f.ids.B, "Comptoir"],
  ] as const) {
    const [created] = await db()
      .insert(screens)
      .values({ name: `Écran ${n}`, xiboDisplayId: n, online: true, mediaStatus: "up_to_date", lastSeenAt: new Date() })
      .returning();
    ids[key] = created!.id;
    expect(await assign(created!.id, clientId, name)).toBe(`→ /admin/ecrans/${created!.id}?demande=attribution`);
  }
  await worker();
}, 60_000);
afterEach(() => {
  mock.clearFaults();
});

describe("T182 QA — parcours réel avec le worker et le Xibo simulé", () => {
  it("A remplacée par B en préparation : « Arrêter maintenant » + aide ; appui → A retirée sans attendre B (même horloge), bouton parti ; B démarre ensuite seule", async () => {
    const { a, b, aEventId, bMedia } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    expect(await row(a)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: aEventId });
    expect(await lastJobOf(a)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(await expressEventIdsOn(ids.vitrine)).toEqual([aEventId]);

    let html = await page("a");
    const aLine = lineOf(html, "Promo café");
    expect(aLine).toContain("Arrêt en cours");
    expectStopNow(html, aLine, "Promo café");
    // Le formulaire rendu envoie exactement les mêmes champs qu'avant.
    expect(hiddenFields(aLine)).toEqual({ id: a, espaceClientId: f.ids.A });
    // B (en préparation) garde « Arrêter » avec sa confirmation, sans le nouveau bouton.
    const bLine = lineOf(html, "Soldes d'hiver");
    expectNoStopNow(bLine);
    expect(bLine).toContain('aria-label="Arrêter « Soldes d\'hiver »"');
    expect(bLine).toContain("<dialog");
    expect(html.split(STOP_NOW.fr)).toHaveLength(3); // texte du bouton + début de son étiquette, une seule ligne

    // Appui : vraie action, réponse habituelle, aucune confirmation.
    const frozen = offset;
    expect(await press("a", a)).toEqual({ status: "ok", message: translate("fr", "expressAction.cancelRequested") });
    await worker();
    expect(offset).toBe(frozen);
    expect(mock.state.events.has(aEventId), "A encore à l'écran après « Arrêter maintenant »").toBe(false);
    expect(await expressEventIdsOn(ids.vitrine)).toEqual([]);
    expect(await row(a)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect((await row(b)).status).toBe("pending");

    html = await page("a");
    for (const l of linesOf(html, "Promo café")) {
      expectNoStopNow(l);
      expect(l).not.toContain("Arrêt en cours");
      expect(l).not.toContain("<button");
    }
    expect(html).not.toContain(STOP_NOW.fr);
    expect(html).not.toContain(HELP.fr);

    // B devient prête : elle démarre seule sur la Vitrine ; toujours aucun « Arrêter maintenant ».
    release(bMedia);
    offset += deps.config.mediaConversionRecheckMs + SEC;
    await worker();
    const bRow = await row(b);
    expect(bRow.status).toBe("active");
    expect(await expressEventIdsOn(ids.vitrine)).toEqual([bRow.xiboEventId]);
    html = await page("a");
    expect(html).not.toContain(STOP_NOW.fr);
    expectNoStopNow(lineOf(html, "Soldes d'hiver"));
  });

  it("sans appui : B démarre → A retirée par le worker, sa ligne n'a plus de bouton (ni « Arrêter maintenant », ni « Réessayer l'arrêt »)", async () => {
    const { a, b, aEventId, bMedia } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    expectStopNow(await page("a"), lineOf(await page("a"), "Promo café"), "Promo café");
    release(bMedia);
    offset += deps.config.mediaConversionRecheckMs + SEC;
    await worker();
    expect((await row(b)).status).toBe("active");
    expect(mock.state.events.has(aEventId)).toBe(false);
    const html = await page("a");
    for (const l of linesOf(html, "Promo café")) {
      expectNoStopNow(l);
      expect(l).not.toContain("Réessayer");
      expect(l).not.toContain("Arrêt en cours");
    }
    expect(html).not.toContain(STOP_NOW.fr);
    expect((await lastJobOf(a)).status).toBe("succeeded");
  });

  it("deux diffusions remplacées à la fois (une par écran) : deux « Arrêter maintenant », aides distinctes ; un appui ne retire que la sienne", async () => {
    offset = -10 * MIN;
    const p1 = await visual("Promo café", true);
    const p2 = await visual("Menu du jour", true);
    const a1 = await launch([ids.vitrine], p1.id);
    const a2 = await launch([ids.caisse], p2.id);
    await worker();
    const e1 = (await row(a1)).xiboEventId!;
    const e2 = (await row(a2)).xiboEventId!;
    offset = -9 * MIN;
    const bMedia = await visual("Soldes d'hiver", false);
    const b = await launch([ids.vitrine, ids.caisse], bMedia.id);
    await worker();
    expect((await row(b)).status).toBe("pending");

    let html = await page("a");
    const h1 = expectStopNow(html, lineOf(html, "Promo café"), "Promo café");
    const h2 = expectStopNow(html, lineOf(html, "Menu du jour"), "Menu du jour");
    expect(h1).not.toBe(h2);
    expect(hiddenFields(lineOf(html, "Promo café")).id).toBe(a1);
    expect(hiddenFields(lineOf(html, "Menu du jour")).id).toBe(a2);

    expect((await press("a", a1)).status).toBe("ok");
    await worker();
    expect(mock.state.events.has(e1)).toBe(false);
    expect(mock.state.events.has(e2), "l'autre diffusion remplacée attend toujours B").toBe(true);
    html = await page("a");
    for (const l of linesOf(html, "Promo café")) expectNoStopNow(l);
    expectStopNow(html, lineOf(html, "Menu du jour"), "Menu du jour");
  });

  it("remplacement partiel : A garde un écran, reste « En cours » avec « Arrêter » et sa confirmation, jamais le nouveau bouton", async () => {
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine, ids.caisse], [ids.caisse]);
    expect(await row(a)).toMatchObject({ status: "active", xiboEventId: aEventId });
    expect(await lastJobOf(a)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const html = await page("a");
    const line = lineOf(html, "Promo café");
    expect(line).toContain("En cours");
    expectNoStopNow(line);
    expect(line).not.toContain(WAITING_MSG.fr);
    expect(line).toContain('aria-label="Arrêter « Promo café »"');
    expect(line).toContain("<dialog");
    expect(html).not.toContain(STOP_NOW.fr);
  });

  it("Xibo en panne pendant l'arrêt : le retrait échoue → « Réessayer l'arrêt » (pas « Arrêter maintenant ») ; Xibo revenu, l'appui le retire", async () => {
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });
    expect((await press("a", a)).status).toBe("ok");
    // Xibo en panne : on fait passer la file tâche par tâche jusqu'à l'échec du retrait de A (essais sans délai).
    for (let i = 0; i < 40 && (await lastJobOf(a)).status !== "failed"; i++) await runNextJob(deps, JOB_HANDLERS);
    expect((await lastJobOf(a)).status).toBe("failed");
    expect(mock.state.events.has(aEventId)).toBe(true);
    let html = await page("a");
    const line = lineOf(html, "Promo café");
    expect(line).toContain("Arrêt en cours");
    expectNoStopNow(line);
    expect(line).toMatch(/aria-label="Réessayer l'arrêt de « Promo café »"[^>]*>Réessayer l'arrêt<\/button>/);

    mock.clearFaults();
    expect((await press("a", a)).status).toBe("ok");
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(false);
    html = await page("a");
    expect(html).not.toContain(STOP_NOW.fr);
  });

  it("client désactivé pendant l'attente : A retirée sans attendre (T32) ; réactivé, plus aucun « Arrêter maintenant » ; l'espace admin ne s'ouvre plus pendant la désactivation", async () => {
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    const frozen = offset;
    await setClientActive(ctx.admin, f.ids.A, false, { data, now: now() });
    await worker();
    expect(offset).toBe(frozen);
    expect(mock.state.events.has(aEventId)).toBe(false);
    expect(await expressEventIdsOn(ids.vitrine)).toEqual([]);
    // Espace admin sur un client désactivé : refermé, la page client n'est pas rendue.
    const closed = await attempt(() => page("adminAsA"));
    expect(closed).toMatch(/^→ /);
    await setClientActive(ctx.admin, f.ids.A, true, { data, now: now() });
    await worker();
    const html = await page("a");
    expect(html).not.toContain(STOP_NOW.fr);
    expect(html).not.toContain(HELP.fr);
    for (const l of linesOf(html, "Promo café")) expectNoStopNow(l);
    expect((await row(a)).xiboEventId).toBeNull();
  });

  it("espace admin ouvert sur A : même bouton, même aide ; l'appui de l'admin retire A ; ouvert sur B : refusé, A intacte", async () => {
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    let html = await page("adminAsA");
    const line = lineOf(html, "Promo café");
    expectStopNow(html, line, "Promo café");
    expect(hiddenFields(line)).toEqual({ id: a, espaceClientId: f.ids.A });

    // Admin dans l'espace de B : la diffusion de A est introuvable, rien ne change.
    expect(await press("adminAsB", a)).toEqual({ status: "error", message: translate("fr", "expressAction.notFound") });
    // Espace changé dans un autre onglet (champ du formulaire de A, session sur B) : refus habituel.
    expect(await press("adminAsB", a, f.ids.A)).toEqual({ status: "error", message: translate("fr", "error.otherTab") });
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(true);
    expect(await lastJobOf(a)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    html = await page("adminAsB");
    expect(html).not.toContain("Promo café");
    expect(html).not.toContain(STOP_NOW.fr);

    expect((await press("adminAsA", a)).status).toBe("ok");
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(false);
    expect(await page("adminAsA")).not.toContain(STOP_NOW.fr);
  });

  it("anglais : « Stop now », étiquette « Stop “{name}” now », aide et message en anglais ; même action", async () => {
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    const html = await page("a");
    const line = lineOf(html, "Promo café");
    expectStopNow(html, line, "Promo café", "en");
    expect(line).not.toContain(STOP_NOW.fr);
    expect(line).not.toContain(HELP.fr);
    expect(await press("a", a)).toEqual({ status: "ok", message: translate("en", "expressAction.cancelRequested") });
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(false);
    expect(await page("a")).not.toContain(STOP_NOW.en);
  });

  it("motif d'attente enregistré avec des espaces insécables ou fines insécables (ancienne écriture) : toujours reconnu, même bouton", async () => {
    const { a } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    const job = await lastJobOf(a);
    for (const space of ["\u00a0", "\u202f"]) {
      await db().update(jobs).set({ error: EXPRESS_WAITING_REPLACEMENT.replace(/ /g, space) }).where(eq(jobs.id, job.id));
      const html = await page("a");
      expectStopNow(html, lineOf(html, "Promo café"), "Promo café");
    }
    // Texte voisin mais différent (point manquant) : jamais le bouton.
    await db().update(jobs).set({ error: EXPRESS_WAITING_REPLACEMENT.replace(/\.$/, "") }).where(eq(jobs.id, job.id));
    const html = await page("a");
    expectNoStopNow(lineOf(html, "Promo café"));
  });

  it("nom de visuel avec guillemets, apostrophe et espace insécable : étiquette exacte, une seule ligne", async () => {
    const name = "Menu «\u00a0midi\u00a0» d'été";
    await aReplacedByPreparing([ids.vitrine], [ids.vitrine], { a: name, b: "Soldes d'hiver" });
    const html = await page("a");
    expectStopNow(html, lineOf(html, name), name);
  });
});

describe("T182 QA — isolation entre clients", () => {
  it("A et B attendent chacun leur remplacement : chacun ne voit que son bouton ; B ne peut pas arrêter A ; une tâche de B qui nomme A ne l'allume jamais", async () => {
    const { a, aEventId } = await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    // Chez B : même situation sur le Comptoir.
    offset = -8 * MIN;
    const bOld = await launch([ids.comptoir], (await visual("Pain du jour", true, f.ids.B)).id, ctx.b);
    await worker();
    const bOldEvent = (await row(bOld)).xiboEventId!;
    offset = -7 * MIN;
    await launch([ids.comptoir], (await visual("Croissants", false, f.ids.B)).id, ctx.b);
    await worker();

    const forA = await page("a");
    expectStopNow(forA, lineOf(forA, "Promo café"), "Promo café");
    for (const secret of ["Pain du jour", "Croissants", bOld]) expect(forA).not.toContain(secret);
    const forB = await page("b");
    expectStopNow(forB, lineOf(forB, "Pain du jour"), "Pain du jour");
    for (const secret of ["Promo café", "Soldes d'hiver", a]) expect(forB).not.toContain(secret);

    // B envoie le formulaire avec l'identifiant de A : introuvable, A attend toujours.
    expect(await press("b", a)).toEqual({ status: "error", message: translate("fr", "expressAction.notFound") });
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(true);
    expect(await lastJobOf(a)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });

    // B arrête la sienne : A n'est pas touchée.
    expect((await press("b", bOld)).status).toBe("ok");
    await worker();
    expect(mock.state.events.has(bOldEvent)).toBe(false);
    expect(mock.state.events.has(aEventId)).toBe(true);
    expectStopNow(await page("a"), lineOf(await page("a"), "Promo café"), "Promo café");

    // A arrête la sienne, puis une tâche plus récente du client B « attend le remplacement » sur A : jamais le bouton.
    expect((await press("a", a)).status).toBe("ok");
    await worker();
    expect(mock.state.events.has(aEventId)).toBe(false);
    await db().insert(jobs).values({
      clientId: f.ids.B,
      type: "sync_express",
      status: "waiting",
      error: EXPRESS_WAITING_REPLACEMENT,
      payload: { broadcastId: a },
      createdAt: new Date(now().getTime() + MIN),
    });
    const after = await page("a");
    expect(after).not.toContain(STOP_NOW.fr);
    for (const l of linesOf(after, "Promo café")) expectNoStopNow(l);
    // Ni chez B.
    expect(await page("b")).not.toContain("Promo café");
    // Et la tâche « en attente » de B sur A n'a rien fait (aucune tâche de B sur A n'a tourné).
    const bJobs = await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.clientId, f.ids.B), sql`${jobs.payload} ->> 'broadcastId' = ${a}`));
    expect(bJobs).toHaveLength(1);
  });
});

describe("T182 QA — message admin « écran en diffusion express »", () => {
  it("retrait de la Vitrine refusé pendant l'attente : message qui cite exactement le texte du bouton (FR et EN)", async () => {
    await aReplacedByPreparing([ids.vitrine], [ids.vitrine]);
    expect(await removeScreen(ids.vitrine)).toEqual({ status: "error", message: adminFr["admin.error.screenInExpress"] });
    // Les noms cités sont ceux des boutons de la page.
    expect(adminFr["admin.error.screenInExpress"]).toContain(`« ${fr["express.stopNow"]} »`);
    expect(adminEn["admin.error.screenInExpress"]).toContain(`“${en["express.stopNow"]}”`);
    // Ni jargon ni code dans ce que lit l'admin.
    for (const text of [adminFr["admin.error.screenInExpress"], adminEn["admin.error.screenInExpress"]]) {
      expect(text).not.toMatch(/xibo|\/api|\b[45]\d\d\b|waitingReplacement/i);
    }
  });
});
