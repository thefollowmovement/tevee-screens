// QA T10b1 : parcours de bout en bout « Diffusion express » contre le Xibo simulé.
// Formulaire (action serveur lancerDiffusion) → base + tâche → worker contre le
// Xibo simulé → lecture de la page (expressOverview) → annulerDiffusion →
// worker (retrait) → lecture. Écritures brutes refusées au client et à
// l'admin dans l'espace pendant tout le parcours, alors que le worker et le
// service marchent. Pannes injectées : 500, jeton expiré, délai, écran hors
// ligne. Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_ALREADY_OVER_MESSAGE,
  EXPRESS_CANCEL_REQUESTED,
  EXPRESS_FORM_IDLE,
  EXPRESS_LAUNCH_REQUESTED,
  EXPRESS_NOT_FOUND,
  type ExpressActionState,
  type ExpressFormState,
} from "@/app/(client)/diffusion-express/express-state";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { expressOverview, type ExpressView } from "@/server/express/overview";
import { EXPRESS_MESSAGES, EXPRESS_PRIORITY } from "@/server/express/rules";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { expressLayoutName, scheduleExpressCleanups } from "@/worker/jobs/express";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";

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
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/|\b[1-5]\d\d\b|token|tâche|job|http|error/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
const ids = { vitrine: "", caisse: "", fourB: "", promo: "", promoB: "" };
const ctx = {} as { a: AccessContext; b: AccessContext; adminAsA: AccessContext; adminAsB: AccessContext };
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
}

async function addXiboMedia(name: string, clientId: string) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await f.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!.id;
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 20 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-parcours-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 800 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 1000, screenshotPollMs: 20 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  data = createDataAccess(db);
  ctx.a = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  ctx.b = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
  ctx.adminAsA = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A };
  ctx.adminAsB = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B };
  const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
  for (const [key, displayId, name, clientId] of [
    ["vitrine", 1, "Vitrine", f.ids.A],
    ["caisse", 3, "Caisse", f.ids.A],
    ["fourB", 2, "Four à pain", f.ids.B],
  ] as const) {
    const [s] = await db.insert(screens).values({ clientId: null, name, xiboDisplayId: displayId }).returning();
    await assignScreen(admin, s!.id, clientId, name, { data, storageDir });
    ids[key] = s!.id;
  }
  await runAll();
  const prepared = await db.select().from(jobs).where(eq(jobs.type, "prepare_screen"));
  expect(prepared.map((j) => j.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  ids.promo = await addXiboMedia("Promo café", f.ids.A);
  ids.promoB = await addXiboMedia("Croissants secrets", f.ids.B);
}, 60_000);

afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  mock.clearFaults();
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  state.headers = await f.login("a");
});

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState | string> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  try {
    return await actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function cancel(id: string, espaceClientId: string): Promise<ExpressActionState | string> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  try {
    return await actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData({ id, espaceClientId }));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function asAdminIn(clientId: string) {
  state.headers = await f.login("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

const form = (over: Record<string, string | string[]> = {}) => ({
  espaceClientId: f.ids.A,
  mediaId: ids.promo,
  screenIds: [ids.vitrine, ids.caisse],
  fin: "duree",
  dureeMinutes: "30",
  ...over,
});

/** Diffusion la plus récente de A (créée par le dernier lancement). */
async function lastOf(clientId: string) {
  const rows = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
  return rows.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)).at(-1)!;
}
const row = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const eventsOf = (eventId: number | null) => [...mock.state.events.values()].filter((e) => e.eventId === eventId);
const expressEventsFor = (displayGroupIds: number[]) =>
  [...mock.state.events.values()].filter(
    (e) => e.isPriority === EXPRESS_PRIORITY && e.displayGroupIds.some((g) => displayGroupIds.includes(g)),
  );
const layoutsOf = (id: string) => [...mock.state.layouts.values()].filter((l) => l.layout === expressLayoutName(id));
async function viewOf(c: AccessContext, id: string): Promise<ExpressView | undefined> {
  const o = await expressOverview(c, { data });
  return [...o.current, ...o.upcoming, ...o.recent].find((v) => v.id === id);
}
async function screenGroup(id: string) {
  return (await f.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!.xiboDisplayGroupId!;
}

describe("QA T10b1 — parcours complet lancer → worker → arrêter → retrait", () => {
  it("client A : lancée, en cours dans Xibo, B ne peut ni la voir ni l'arrêter, A l'arrête, retirée des écrans", async () => {
    expect(await launch(form())).toEqual({ status: "ok", message: EXPRESS_LAUNCH_REQUESTED, errors: {} });
    const b = await lastOf(f.ids.A);
    expect(b.status).toBe("pending");
    expect(await viewOf(ctx.a, b.id)).toMatchObject({
      statusLabel: "En préparation",
      canCancel: true,
      mediaName: "Promo café",
      screenNames: ["Caisse", "Vitrine"],
    });

    // Écritures brutes refusées au client et à l'admin dans l'espace pendant le parcours.
    await expect(data.expressBroadcasts.update(ctx.a, b.id, { status: "active", xiboEventId: 1 })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.expressBroadcasts.update(ctx.adminAsA, b.id, { status: "ended" })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.expressBroadcasts.create(ctx.a, {
        mediaId: ids.promo,
        screenIds: [ids.vitrine],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3_600_000),
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await row(b.id)).status).toBe("pending");

    // Le worker (contexte système) lance la diffusion dans le Xibo simulé.
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    const [event] = eventsOf(live.xiboEventId);
    expect(event).toMatchObject({ isPriority: EXPRESS_PRIORITY });
    expect([...event!.displayGroupIds].sort()).toEqual([await screenGroup(ids.vitrine), await screenGroup(ids.caisse)].sort());
    expect(event!.displayGroupIds).not.toContain(await screenGroup(ids.fourB));
    expect(layoutsOf(b.id)).toHaveLength(1);
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "En cours", canCancel: true, message: null });

    // B (client ou admin dans l'espace de B) : ni vue, ni arrêt.
    expect(await viewOf(ctx.b, b.id)).toBeUndefined();
    expect(await viewOf(ctx.adminAsB, b.id)).toBeUndefined();
    state.headers = await f.login("b");
    expect(await cancel(b.id, f.ids.B)).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    await asAdminIn(f.ids.B);
    expect(await cancel(b.id, f.ids.B)).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect((await row(b.id)).status).toBe("active");
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(1);

    // A l'arrête : « Arrêt en cours » tant que le worker n'a pas retiré l'événement.
    state.headers = await f.login("a");
    expect(await cancel(b.id, f.ids.A)).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "Arrêt en cours", canCancel: true });
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(0);
    expect(layoutsOf(b.id)).toHaveLength(0);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "Annulée", canCancel: false });
    expect(await cancel(b.id, f.ids.A)).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
  });

  it("admin dans l'espace de A : lance et arrête pour A (journal : admin réel), le worker exécute", async () => {
    await asAdminIn(f.ids.A);
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, b.id));
    expect(audits.map((a) => a.action).sort()).toEqual(["express.cancel", "express.create"]);
    for (const a of audits) expect(a).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.A, clientId: f.ids.A });
  });

  it("arrêt avant que le worker ne passe : rien n'est créé dans Xibo, « Annulée »", async () => {
    const groups = [await screenGroup(ids.vitrine)];
    const before = expressEventsFor(groups).length;
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(expressEventsFor(groups)).toHaveLength(before);
    expect(layoutsOf(b.id)).toHaveLength(0);
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "Annulée", canCancel: false });
  });
});

describe("QA T10b1 — parcours avec pannes du Xibo simulé", () => {
  it("Xibo en panne (500) à chaque essai : « Peut-être en cours », puis « N'a pas pu être lancée », message clair, pas d'arrêt possible", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    mock.clearFaults();
    expect((await row(b.id)).status).toBe("failed");
    // T74 : panne à la création, on ne sait pas si elle a eu lieu ; certain seulement après le retrait.
    const doubt = (await viewOf(ctx.a, b.id))!;
    expect(doubt).toMatchObject({ statusLabel: "Peut-être en cours", canCancel: false });
    expect(`${doubt.statusLabel} ${doubt.message}`).not.toMatch(JARGON);
    const refused = await cancel(b.id, f.ids.A);
    expect(refused).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
    // Ménage de ce qui a pu rester (layout publié avant l'échec).
    await scheduleExpressCleanups(deps);
    await runAll();
    const view = (await viewOf(ctx.a, b.id))!;
    expect(view).toMatchObject({ statusLabel: "N'a pas pu être lancée", canCancel: false, message: EXPRESS_MESSAGES.failed });
    expect(`${view.statusLabel} ${view.message} ${view.endLabel}`).not.toMatch(JARGON);
  });

  it("jeton expiré : renouvelé, la diffusion passe « En cours »", async () => {
    mock.control({ type: "expireTokens" });
    expect(await launch(form({ screenIds: [ids.caisse] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "En cours" });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    mock.control({ type: "expireTokens" });
    await runAll();
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "Annulée" });
  });

  it("délai (réponse trop lente puis perdue) à la création de l'événement : repris, un seul événement", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", delayMs: 1200, afterHandler: true, times: 1 });
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    await new Promise((r) => setTimeout(r, 500)); // la réponse retardée finit d'arriver
    const live = await row(b.id);
    expect(live.status).toBe("active");
    const mine = [...mock.state.events.values()].filter(
      (e) => e.isPriority === EXPRESS_PRIORITY && layoutsOf(b.id).some((l) => l.campaignId === e.campaignId),
    );
    expect(mine).toHaveLength(1);
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(0);
  });

  it("panne pendant l'arrêt : « Arrêt en cours » avec message clair et nouvel essai possible, puis retirée", async () => {
    expect(await launch(form({ screenIds: [ids.vitrine] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500 });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    const stuck = (await viewOf(ctx.a, b.id))!;
    expect(stuck).toMatchObject({ statusLabel: "Arrêt en cours", canCancel: true });
    expect(`${stuck.statusLabel} ${stuck.message ?? ""}`).not.toMatch(JARGON);
    expect(eventsOf(live.xiboEventId)).toHaveLength(1);
    mock.clearFaults();
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(0);
    expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "Annulée", canCancel: false });
  });

  it("écran hors ligne : la diffusion est quand même programmée (« En cours »), il la prendra à sa reconnexion", async () => {
    mock.control({ type: "displayOffline", displayId: 3 });
    try {
      expect(await launch(form({ screenIds: [ids.caisse] }))).toMatchObject({ status: "ok" });
      const b = await lastOf(f.ids.A);
      await runAll();
      expect(await viewOf(ctx.a, b.id)).toMatchObject({ statusLabel: "En cours" });
      expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
      await runAll();
    } finally {
      mock.control({ type: "displayOnline", displayId: 3 });
    }
  });
});

describe("QA T10b1 — suppression brute fermée au client (tour 2)", () => {
  // Tour 1 : `expressBroadcasts.delete` restait permis au client et à l'admin
  // dans l'espace. Une diffusion « en échec » dont l'événement a quand même
  // été créé dans Xibo (réponse perdue au dernier essai) n'a pas de numéro
  // d'événement en base : la supprimer faisait perdre la trace dont part le
  // nettoyage (`scheduleExpressCleanups`), et l'événement prioritaire restait
  // sur les écrans jusqu'à sa fin. Tour 2 : suppression refusée au client et
  // à l'admin dans l'espace (comme create / update) ; la ligne reste, le
  // nettoyage la retrouve et retire l'événement.
  it("le client ne peut pas supprimer une diffusion « en échec » dont l'événement est resté dans Xibo : l'événement est retiré", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
    const groups = [await screenGroup(ids.caisse)];
    const before = expressEventsFor(groups).length;
    expect(await launch(form({ screenIds: [ids.caisse] }))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    mock.clearFaults();
    expect(await row(b.id)).toMatchObject({ status: "failed", xiboEventId: null });
    expect(expressEventsFor(groups)).toHaveLength(before + 1); // créé malgré la réponse perdue
    // Suppression brute par le client ou l'admin dans l'espace : refusée, la ligne reste.
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(data.expressBroadcasts.delete(c, b.id)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await row(b.id)).toMatchObject({ status: "failed" });
    await scheduleExpressCleanups(deps);
    await runAll();
    expect(expressEventsFor(groups)).toHaveLength(before);
  });
});
