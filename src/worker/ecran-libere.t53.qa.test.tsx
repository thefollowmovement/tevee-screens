// T53 (QA) : cas limites du départ d'un écran passé en diffusion express, de
// bout en bout (actions de l'équipe Tevee, garde, base PGlite, worker, Xibo
// simulé) : pannes de Xibo avant, pendant et après le départ, nombreuses
// diffusions, écran repris, écran rendu au même client, client désactivé,
// nuits de changement d'heure, demandes simultanées, vérification des écarts,
// pages sans écran en français et en anglais. Règle T38 : dates calculées à
// partir de l'horloge réelle, jamais écrites en dur.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { adminFr } from "@/i18n/admin/fr";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, expressBroadcasts, expressBroadcastScreens, jobs, media, restaurants, screens, sessions, users } from "@/server/db/schema";
import { setClientActive, retryClientStop } from "@/server/admin/management";
import { deleteMedia } from "@/server/media";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { expressOverview } from "@/server/express/overview";
import { loadPlanningWeek } from "@/server/planning/load";
import { createXiboClient } from "@/server/xibo";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { EXPRESS_RETRY_DELAY_MS, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { reconcileScreens } from "./reconcile";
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

const HOUR = 3_600_000;
const IN_EXPRESS = adminFr["admin.error.screenInExpress"];
const idle = { status: "idle" } as const;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
let offset = 0;
let promo = "";
/** Vitrine (part) et Caisse (reste) chez A. */
const ids = { vitrine: "", caisse: "" };
let ctxA: AccessContext;
let ctxB: AccessContext;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  reglerHorlogeBase(f.handle.db, () => Date.now() + offset);
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t53-"));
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
  ctxA = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctxB = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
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
const links = async (id: string) =>
  (await db().select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, id))).map((l) => l.screenId);

/** Ce que fait la boucle du worker : retraits à prévoir, puis toutes les tâches. */
async function worker() {
  for (let round = 0; round < 10; round++) {
    const created = await scheduleExpressCleanups(deps);
    let ran = 0;
    while (await runNextJob(deps, JOB_HANDLERS)) if (++ran > 60) throw new Error("boucle ?");
    if (created === 0 && ran === 0) return;
  }
  throw new Error("boucle ?");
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
async function attempt(run: () => Promise<unknown>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}
const remove = async (screenId: string) => {
  const a = await adminActions();
  const fd = await screenForm(screenId);
  return attempt(() => a.retirerEcran(idle, fd));
};
const assign = async (screenId: string, clientId: string, nom: string) => {
  const a = await adminActions();
  const fd = await screenForm(screenId, { clientId, nom });
  return attempt(() => a.attribuerEcran(idle, fd));
};
const refusal = (message: string) => ({ status: "error", message });

async function page(who: "a" | "b") {
  state.headers = await f.login(who);
  const mod = await import("@/app/(client)/diffusion-express/page");
  const element = await (mod.default as (p: unknown) => Promise<ReactElement>)({ params: Promise.resolve({}), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element).replace(/&#x27;/g, "'");
}

const eventsOn = async (screenId: string) => {
  const group = (await screenRow(screenId)).xiboDisplayGroupId!;
  return [...mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group));
};
const expressEventsOn = async (screenId: string) => (await eventsOn(screenId)).filter((e) => Number(e.isPriority) > 0);
/** Rien de la diffusion `id` ne reste dans le Xibo simulé (événement, mise en page, liste). */
function expectNothingOf(id: string) {
  const name = expressLayoutName(id);
  expect([...mock.state.layouts.values()].filter((l) => l.layout.startsWith(name))).toEqual([]);
  expect([...mock.state.playlists.values()].filter((p) => p.name.startsWith(name))).toEqual([]);
}
const xiboDown = () => mock.control({ type: "http", path: "/api/*", status: 500, times: 100_000 });

const launch = async (screenIds: string[]) =>
  (await createExpressBroadcast(ctxA, { mediaId: promo, screenIds, endsAt: new Date(now().getTime() + HOUR) }, { data, now: now() })).broadcast.id;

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
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: "tevee-media-promo",
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "promo.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  promo = (
    await db().insert(media).values({ clientId: f.ids.A, name: "Promo café", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning()
  )[0]!.id;
  for (const [key, n, name] of [["vitrine", 1, "Vitrine"], ["caisse", 3, "Caisse"]] as const) {
    const [created] = await db().insert(screens).values({ name: `Écran ${n}`, xiboDisplayId: n, online: true, mediaStatus: "up_to_date", lastSeenAt: new Date() }).returning();
    ids[key] = created!.id;
    expect(await assign(created!.id, f.ids.A, name)).toBe(`→ /admin/ecrans/${created!.id}?demande=attribution`);
  }
  await worker();
});
afterEach(() => {
  mock.clearFaults();
});


const relaunch = async (screenId: string) => {
  const a = await adminActions();
  const fd = await screenForm(screenId);
  return attempt(() => a.relancerPreparation(idle, fd));
};
const lastPrepare = async (screenId: string) =>
  (
    await db()
      .select()
      .from(jobs)
      .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
      .orderBy(sql`${jobs.createdAt} DESC`)
      .limit(1)
  )[0]!;
const removed = (screenId: string) => `→ /admin/ecrans/${screenId}?demande=retrait`;
const assigned = (screenId: string) => `→ /admin/ecrans/${screenId}?demande=attribution`;
const stop = (id: string) => cancelExpressBroadcast(ctxA, id, { data, now: now() });

/** L'écran n'affiche que SA liste habituelle : un seul événement, « toujours », sans priorité, pour lui seul. */
async function expectOnlyOwnContent(screenId: string) {
  const s = await screenRow(screenId);
  const on = await eventsOn(screenId);
  expect(on.map((e) => ({ campaignId: e.campaignId, priority: Number(e.isPriority), groups: e.displayGroupIds }))).toEqual([
    { campaignId: s.xiboCampaignId, priority: 0, groups: [s.xiboDisplayGroupId] },
  ]);
}
async function planningPage(who: "a" | "b") {
  state.headers = await f.login(who);
  const mod = await import("@/app/(client)/planning/page");
  const element = await (mod.default as (p: unknown) => Promise<ReactElement>)({ params: Promise.resolve({}), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element).replace(/&#x27;/g, "'");
}

/** Tout ce qu'un départ refusé ne doit pas toucher. */
const snapshot = async () => ({
  screens: await db().select().from(screens).orderBy(screens.id),
  broadcasts: await db().select().from(expressBroadcasts).orderBy(expressBroadcasts.id),
  links: await db().select().from(expressBroadcastScreens).orderBy(expressBroadcastScreens.broadcastId, expressBroadcastScreens.screenId),
  jobs: await db().select().from(jobs).orderBy(jobs.id),
  audit: await db().select().from(auditLog).orderBy(auditLog.id),
});
/**
 * Règle du tour 2 : après un retrait échoué, l'écran ne part pas (bon message,
 * rien n'a changé en base) et rien n'est refait avant le délai du worker.
 */
async function expectRefusedUntilRetry(screenId: string, name?: string) {
  const before = await snapshot();
  expect(await assign(screenId, f.ids.B, "Four"), name).toEqual(refusal(IN_EXPRESS));
  expect(await remove(screenId), name).toEqual(refusal(IN_EXPRESS));
  await worker();
  expect(await snapshot(), name).toEqual(before);
}
const RETRY_WAIT = EXPRESS_RETRY_DELAY_MS + 1_000;

describe("T53 (QA) : Xibo en panne au moment du départ", () => {
  it("fin de diffusion ET changement de client pendant une longue panne (2 écrans) : au retour de Xibo, l'écran de B peut être préparé", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    offset = 2 * HOUR;
    xiboDown();
    await worker();
    const answer = await assign(ids.vitrine, f.ids.B, "Four");
    await worker();
    mock.clearFaults();
    // Une heure pour que le worker refasse, s'il le veut, ses essais.
    offset += HOUR;
    await worker();
    if (answer !== assigned(ids.vitrine)) {
      // Refus admis, s'il se débloque tout seul au retour de Xibo.
      expect(answer).toEqual(refusal(IN_EXPRESS));
      expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
      await worker();
    } else if ((await lastPrepare(ids.vitrine)).status === "failed") {
      // Le seul bouton de l'équipe Tevee pour un écran dont la préparation a échoué.
      expect(await relaunch(ids.vitrine)).toBe(`→ /admin/ecrans/${ids.vitrine}?demande=relance`);
      await worker();
    }
    expect(await lastPrepare(ids.vitrine)).toMatchObject({ clientId: f.ids.B, status: "succeeded" });
    await expectOnlyOwnContent(ids.vitrine);
    await expectOnlyOwnContent(ids.caisse);
    expectNothingOf(id);
  });

  it("lancement « en échec » dont l'événement existe dans Xibo, écran donné à B pendant la panne : la diffusion de A ne passe pas sur l'écran de B", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    // Xibo crée l'événement mais la réponse se perd, puis tombe en panne.
    mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    await runNextJob(deps, JOB_HANDLERS);
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    xiboDown();
    await worker();
    expect(await row(id)).toMatchObject({ status: "failed", xiboEventId: null });
    await assign(ids.vitrine, f.ids.B, "Four");
    await worker();
    mock.clearFaults();
    // Une demi-heure pour d'éventuels nouveaux essais du worker ; la diffusion doit encore durer une demi-heure.
    offset = HOUR / 2;
    await worker();
    if ((await screenRow(ids.vitrine)).clientId === f.ids.B && (await lastPrepare(ids.vitrine)).status === "failed") {
      await relaunch(ids.vitrine);
      await worker();
    }
    // La diffusion n'est pas finie (encore une demi-heure) : soit l'écran est resté à A, soit il ne la montre plus.
    const stillShown = (await expressEventsOn(ids.vitrine)).length;
    expect({ owner: (await screenRow(ids.vitrine)).clientId === f.ids.B ? "B" : "A", stillShown }).not.toEqual({ owner: "B", stillShown: 1 });
    // Et quoi qu'il arrive, l'écran finit par pouvoir partir (au plus tard une fois la fin passée).
    offset = 2 * HOUR;
    await worker();
    if ((await screenRow(ids.vitrine)).clientId !== f.ids.B) expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
    await worker();
    await expectOnlyOwnContent(ids.vitrine);
  });

  it("même lancement « en échec », Xibo revenu avant le départ : refusé jusqu'au nouvel essai automatique du retrait, puis accepté (tour 2)", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, status: 500, times: 1 });
    await runNextJob(deps, JOB_HANDLERS);
    xiboDown();
    await worker();
    mock.clearFaults();
    expect(await row(id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    await expectRefusedUntilRetry(ids.vitrine);
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    // Le worker refait le retrait tout seul : l'écran est débloqué sans aucun clic.
    offset += RETRY_WAIT;
    await worker();
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
    await worker();
    expect(await lastPrepare(ids.vitrine)).toMatchObject({ clientId: f.ids.B, status: "succeeded" });
    await expectOnlyOwnContent(ids.vitrine);
    await expectOnlyOwnContent(ids.caisse);
    expectNothingOf(id);
  });

  it("panne pendant l'arrêt et pendant le retrait (un seul écran) : au retour, « Relancer la préparation » nettoie tout", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    await stop(id);
    xiboDown();
    await worker();
    // Événement encore enregistré : refus, mais « Réessayer l'arrêt » est proposé.
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    mock.clearFaults();
    expect(await page("a")).toContain("Réessayer l'arrêt");
    await stop(id);
    await worker();
    xiboDown();
    expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
    await worker();
    expect((await lastPrepare(ids.vitrine)).status).toBe("failed");
    mock.clearFaults();
    await relaunch(ids.vitrine);
    await worker();
    expect((await lastPrepare(ids.vitrine)).status).toBe("succeeded");
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    expectNothingOf(id);
    await expectOnlyOwnContent(ids.caisse);
  });

  it("panne courte, jeton expiré, réponse lente ou perdue pendant le nouvel essai du retrait : tout est nettoyé, la Caisse garde son contenu", async () => {
    // Dernière colonne : nombre de nouveaux essais automatiques qu'il faut au plus.
    const faults: [string, () => void, number][] = [
      ["panne courte", () => mock.control({ type: "http", path: "/api/*", status: 500, times: 1 }), 2],
      ["jeton expiré", () => mock.control({ type: "expireTokens" }), 1],
      ["réponse lente", () => mock.control({ type: "http", path: "/api/schedule*", delayMs: 150, times: 3 }), 1],
      ["réponse perdue", () => mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", afterHandler: true, network: true, times: 1 }), 2],
    ];
    for (const [name, fault, tries] of faults) {
      // L'horloge ne recule jamais d'un cas à l'autre (les tâches se lisent par date).
      const id = await launch([ids.vitrine, ids.caisse]);
      await worker();
      offset += 2 * HOUR;
      xiboDown();
      await worker();
      mock.clearFaults();
      await expectRefusedUntilRetry(ids.vitrine, name);
      // La panne tombe sur le nouvel essai automatique, qui finit par passer sans aucun clic.
      fault();
      for (let i = 1; i <= tries; i++) {
        offset += RETRY_WAIT;
        await worker();
        if (i < tries) await expectRefusedUntilRetry(ids.vitrine, name);
      }
      expect(await assign(ids.vitrine, f.ids.B, "Four"), name).toBe(assigned(ids.vitrine));
      await worker();
      mock.clearFaults();
      if ((await lastPrepare(ids.vitrine)).status === "failed") {
        await relaunch(ids.vitrine);
        await worker();
      }
      expect(await lastPrepare(ids.vitrine), name).toMatchObject({ clientId: f.ids.B, status: "succeeded" });
      expect(await row(id), name).toMatchObject({ status: "ended", xiboEventId: null });
      await expectOnlyOwnContent(ids.vitrine);
      await expectOnlyOwnContent(ids.caisse);
      expectNothingOf(id);
      expect(await assign(ids.vitrine, f.ids.A, "Vitrine"), name).toBe(assigned(ids.vitrine));
      await worker();
    }
  });
});

describe("T53 (QA) : parcours", () => {
  it("de nombreuses diffusions finies et une vivante : la vivante seule bloque, puis tous les liens partent", async () => {
    const old: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await launch(i % 2 === 0 ? [ids.vitrine] : [ids.vitrine, ids.caisse]);
      await worker();
      if (i % 3 === 0) {
        await stop(id);
        await worker();
      }
      old.push(id);
    }
    const live = await launch([ids.vitrine, ids.caisse]);
    await worker();
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    expect((await Promise.all(old.map(links))).flat()).toContain(ids.vitrine);
    await stop(live);
    await worker();
    expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
    const left = await db().select().from(expressBroadcastScreens);
    expect(left.map((l) => l.screenId).filter((s) => s !== ids.caisse)).toEqual([]);
    const [line] = await db().select().from(auditLog).where(eq(auditLog.action, "screen.unassign"));
    expect(line!.details).toMatchObject({ removedBroadcasts: 7 });
    await worker();
    for (const id of [...old, live]) expectNothingOf(id);
    await expectOnlyOwnContent(ids.caisse);
  });

  it("2 écrans : l'un part, la diffusion suivante vit sur l'autre, puis l'autre part aussi ; A n'a plus d'écran, ses pages restent lisibles (FR, EN)", async () => {
    const first = await launch([ids.vitrine, ids.caisse]);
    await worker();
    await stop(first);
    await worker();
    expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
    await worker();
    const second = await launch([ids.caisse]);
    await worker();
    // La Vitrine, libre, peut être donnée à B pendant que la Caisse diffuse.
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
    await worker();
    expect(await expressEventsOn(ids.caisse)).toHaveLength(1);
    await expectOnlyOwnContent(ids.vitrine);
    expect(await remove(ids.caisse)).toEqual(refusal(IN_EXPRESS));
    await stop(second);
    await worker();
    expect(await remove(ids.caisse)).toBe(removed(ids.caisse));
    await worker();
    expect(await db().select().from(expressBroadcastScreens)).toEqual([]);

    for (const [locale, text, other] of [["fr", "Écran retiré depuis", "Screen removed"], ["en", "Screen removed since then", "Écran retiré"]] as const) {
      await db().update(users).set({ locale });
      const html = await page("a");
      expect(html.split(text)).toHaveLength(3);
      expect(html).not.toContain(other);
      expect(html).not.toMatch(/Réessayer|Try stopping|undefined|Four/);
      expect(await planningPage("a")).not.toMatch(/Four|Vitrine|Caisse|undefined/);
    }
  });

  it("visuel d'une diffusion dont l'écran est parti : l'utilisation est toujours signalée sans erreur, jamais le nom d'un écran", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    await stop(id);
    await worker();
    await assign(ids.vitrine, f.ids.B, "Four");
    await worker();
    const result = await deleteMedia(ctxA, promo, { data } as never).then(
      () => "supprimé",
      (e: unknown) => (e as Error).message,
    );
    expect(result).not.toMatch(/Four|Vitrine|undefined|null/);
    expect((await row(id))?.mediaId ?? promo).toBe(promo);
  });

  it("écran donné à B puis rendu à A : il sert de nouveau, l'ancien historique ne le récupère pas", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    await stop(id);
    await worker();
    await assign(ids.vitrine, f.ids.B, "Four");
    await worker();
    const ofB = (await data.expressBroadcasts.list(ctxB)).length;
    expect(ofB).toBe(0);
    await assign(ids.vitrine, f.ids.A, "Vitrine bis");
    await worker();
    await expectOnlyOwnContent(ids.vitrine);
    expect(await links(id)).toEqual([]);
    const again = await launch([ids.vitrine, ids.caisse]);
    await worker();
    expect((await row(again)).status).toBe("active");
    expect(await expressEventsOn(ids.vitrine)).toHaveLength(1);
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
  });

  it("écran repris par une diffusion plus récente : l'ancienne, encore vivante ailleurs, bloque aussi ; puis chacun garde le sien", async () => {
    const older = await launch([ids.vitrine, ids.caisse]);
    await worker();
    const newer = await launch([ids.vitrine]);
    await worker();
    await stop(newer);
    await worker();
    // L'ancienne vit encore sur la Caisse (lien repris avec la Vitrine).
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    await stop(older);
    await worker();
    expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
    await worker();
    expect(await links(older)).toEqual([ids.caisse]);
    for (const id of [older, newer]) expectNothingOf(id);
    await expectOnlyOwnContent(ids.caisse);
  });

  it("comptes gérants avant et après le départ ; B ne peut ni lire ni arrêter la diffusion de A", async () => {
    const [bastille] = await db().insert(restaurants).values({ clientId: f.ids.A, name: "Bastille" }).returning();
    try {
      await data.screens.moveToRestaurant({ userId: f.ids.admin, role: "admin", clientId: null }, ids.caisse, bastille!.id);
      const gerantVitrine: AccessContext = { ...ctxA, restaurantIds: [(await screenRow(ids.vitrine)).restaurantId!] };
      const gerantCaisse: AccessContext = { ...ctxA, restaurantIds: [bastille!.id] };
      const id = await launch([ids.vitrine, ids.caisse]);
      await worker();
      await stop(id);
      await worker();
      const seen = async (ctx: AccessContext) =>
        (await expressOverview(ctx, { data, now: now() })).recent.map((b) => [b.screenNames, b.otherScreenCount, b.canCancel, b.stopReservedToOwner]);
      expect(await seen(gerantVitrine)).toEqual([[["Vitrine"], 1, false, false]]);
      expect(await seen(gerantCaisse)).toEqual([[["Caisse"], 1, false, false]]);
      expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
      await worker();
      expect(await seen(gerantVitrine)).toEqual([]);
      expect(await seen(gerantCaisse)).toEqual([[["Caisse"], 0, false, false]]);
      expect(await seen(ctxB)).toEqual([]);
      for (const ctx of [gerantVitrine, gerantCaisse, ctxA]) {
        expect(JSON.stringify(await loadPlanningWeek(ctx, {}, now(), data))).not.toMatch(/Four|Vitrine/);
      }
      for (const ctx of [ctxB, gerantVitrine]) {
        await expect(data.expressBroadcasts.get(ctx, id)).rejects.toThrow(/introuvable/i);
        await expect(cancelExpressBroadcast(ctx, id, { data, now: now() })).rejects.toThrow(/introuvable/i);
      }
      await expect(
        createExpressBroadcast(ctxA, { mediaId: promo, screenIds: [ids.vitrine], endsAt: new Date(now().getTime() + HOUR) }, { data, now: now() }),
      ).rejects.toThrow();
      expect(await expressEventsOn(ids.vitrine)).toEqual([]);
    } finally {
      await db().delete(expressBroadcasts);
      await db().delete(screens);
      await db().delete(restaurants).where(eq(restaurants.id, bastille!.id));
    }
  });

  it("vérification des écarts après le départ : aucune fausse alerte, ni chez A ni chez B", async () => {
    for (const ending of ["arrêt", "fin"] as const) {
      offset = 0;
      const id = await launch([ids.vitrine, ids.caisse]);
      await worker();
      if (ending === "arrêt") await stop(id);
      else offset = 2 * HOUR;
      await worker();
      await assign(ids.vitrine, f.ids.B, "Four");
      await worker();
      const result = await reconcileScreens(deps);
      expect(result, ending).toMatchObject({ checked: 2, failed: 0, skipped: 0, drifts: 0, opened: 0 });
      expect(await db().select().from(alerts), ending).toEqual([]);
      await assign(ids.vitrine, f.ids.A, "Vitrine");
      await worker();
    }
  });
});

describe("T53 (QA) : client désactivé", () => {
  const admin = (): AccessContext => ({ userId: f.ids.admin, role: "admin", clientId: null });

  afterEach(async () => {
    await setClientActive(admin(), f.ids.A, true, { data, now: now() });
  });

  it("désactivation pendant une diffusion : refusé tant que l'arrêt n'est pas passé, puis l'écran part chez B", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    await setClientActive(admin(), f.ids.A, false, { data, now: now() });
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toEqual(refusal(IN_EXPRESS));
    await worker();
    expect(await assign(ids.vitrine, f.ids.B, "Four")).toBe(assigned(ids.vitrine));
    await worker();
    await expectOnlyOwnContent(ids.vitrine);
    expect(await eventsOn(ids.caisse)).toEqual([]);
    expectNothingOf(id);
  });

  it("panne pendant l'arrêt du client désactivé (2 écrans) : « Relancer l'arrêt » débloque l'écran", async () => {
    const id = await launch([ids.vitrine, ids.caisse]);
    await worker();
    await setClientActive(admin(), f.ids.A, false, { data, now: now() });
    xiboDown();
    await worker();
    mock.clearFaults();
    await worker();
    expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
    expect(await retryClientStop(admin(), f.ids.A, { data, now: now() })).toMatchObject({ status: "requested" });
    await worker();
    expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
    await worker();
    expectNothingOf(id);
    expect(await eventsOn(ids.vitrine).then((l) => l.filter((e) => Number(e.isPriority) > 0))).toEqual([]);
  });
});

describe("T53 (QA) : heure d'été / d'hiver et minuit", () => {
  /** Prochain changement d'heure (dernier dimanche du mois, 01:00 UTC) au moins un jour après l'horloge réelle. */
  const nextChange = (month: 2 | 9) => {
    for (let year = new Date().getUTCFullYear(); ; year++) {
      const d = new Date(Date.UTC(year, month + 1, 0, 1));
      d.setUTCDate(d.getUTCDate() - d.getUTCDay());
      if (d.getTime() > Date.now() + 24 * HOUR) return d.getTime();
    }
  };

  it.each([["passage à l'heure d'hiver", 9], ["passage à l'heure d'été", 2]] as const)(
    "%s : la diffusion d'une heure qui finit cette nuit-là bloque jusqu'à sa vraie fin, pas une heure de plus ni de moins",
    async (_name, month) => {
      const change = nextChange(month);
      for (const beforeEnd of [30, -30]) {
        // Fin 30 min après, puis 30 min avant le changement.
        offset = change + beforeEnd * 60_000 - HOUR - Date.now();
        const id = await launch([ids.vitrine, ids.caisse]);
        await worker();
        expect((await row(id)).status).toBe("active");
        offset += HOUR - 5 * 60_000;
        await worker();
        expect(await remove(ids.vitrine)).toEqual(refusal(IN_EXPRESS));
        offset += 6 * 60_000;
        await worker();
        expect((await row(id)).status).toBe("ended");
        expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
        await worker();
        expectNothingOf(id);
        expect(await assign(ids.vitrine, f.ids.A, "Vitrine")).toBe(assigned(ids.vitrine));
        await worker();
      }
    },
  );
});

describe("T53 (QA) : demandes simultanées", () => {
  it("arrêt, retrait de l'écran et nouveau lancement ensemble, plusieurs fois : jamais de diffusion de A sur un écran parti, jamais d'attente sans fin", async () => {
    for (let i = 0; i < 4; i++) {
      const id = await launch([ids.vitrine, ids.caisse]);
      await worker();
      const a = await adminActions();
      const fd = await screenForm(ids.vitrine);
      const answers = await Promise.allSettled([
        stop(id),
        attempt(() => a.retirerEcran(idle, fd)),
        launch([ids.vitrine]),
        attempt(() => a.retirerEcran(idle, fd)),
      ]);
      expect(answers).toHaveLength(4);
      await worker();
      if ((await screenRow(ids.vitrine)).clientId === null) {
        expect((await db().select().from(expressBroadcastScreens)).filter((l) => l.screenId === ids.vitrine)).toEqual([]);
        expect(await expressEventsOn(ids.vitrine)).toEqual([]);
      } else {
        for (const b of await data.expressBroadcasts.list(ctxA)) {
          if (b.status === "active" || b.status === "pending") await stop(b.id);
        }
        await worker();
        expect(await remove(ids.vitrine)).toBe(removed(ids.vitrine));
        await worker();
      }
      expect(await expressEventsOn(ids.vitrine)).toEqual([]);
      await assign(ids.vitrine, f.ids.A, "Vitrine");
      await worker();
    }
  });

  it("double clic sur « Retirer » juste après la fin : un seul départ, un seul compte au journal", async () => {
    const id = await launch([ids.vitrine]);
    await worker();
    await stop(id);
    await worker();
    const a = await adminActions();
    const fd = await screenForm(ids.vitrine);
    await Promise.all([attempt(() => a.retirerEcran(idle, fd)), attempt(() => a.retirerEcran(idle, fd))]);
    expect((await screenRow(ids.vitrine)).clientId).toBeNull();
    const lines = await db().select().from(auditLog).where(eq(auditLog.action, "screen.unassign"));
    expect(lines.map((l) => l.details)).toEqual([{ name: "Vitrine", removedItems: 0, removedBroadcasts: 1 }]);
  });
});
