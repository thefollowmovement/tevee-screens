// T197 : la consigne du refus mène au bout, contre le Xibo simulé. Une
// campagne de B est liée à un écran de A (et à un écran sans client) avec un
// passage réellement présent dans Xibo sur leur groupe (comme l'aurait laissé
// la course d'avant T150). Le refus la nomme ; l'équipe Tevee suit la consigne
// dans l'espace de B (« supprimez la campagne ») : tant que la suppression
// n'est pas finie, le refus reste ; une fois la tâche passée (worker), le
// retrait de l'écran de A ET la suppression de l'écran sans client passent.
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
// Dates fixes, `Date` figée (règle T38 : la base suit).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign, deleteCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { auditLog, campaignScreens, campaignXiboEvents, campaigns, clients, jobs, media, screens, sessions, users } from "@/server/db/schema";
import { createXiboClient, XIBO_EVENT_TYPE } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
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
    throw new NotFound();
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
/** Écrans créés par la synchro, par numéro d'écran Xibo : 1 et 2 chez A, 3 chez B. */
const screenOf: Record<number, string> = {};

/** `Date` figée (la garde lit `new Date()`, la base suit `Date.now`). */
const at = (instant: Date | string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(instant) });

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  data = createDataAccess(f.handle.db);
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t149-qa-"));
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
  deps = {
    db: f.handle.db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 2000 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0 },
    logger: silent,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}, 60_000);

afterAll(async () => {
  vi.useRealTimers();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  at(NOW);
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(campaignScreens);
  await db.delete(campaignXiboEvents);
  await db.delete(campaigns);
  await db.delete(media);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(clients).set({ active: true });
  await db.update(users).set({ active: true });
  await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  for (const row of await db.select().from(screens)) screenOf[row.xiboDisplayId] = row.id;
  await as("admin");
  const a = await actions();
  for (const [n, clientId, name] of [
    [1, f.ids.A, "Vitrine"],
    [2, f.ids.A, "Caisse"],
    [3, f.ids.B, "Comptoir B"],
  ] as const) {
    expect(await attempt(async () => a.attribuerEcran(idle, await assignForm(screenOf[n]!, clientId, name)))).toBe(
      `→ /admin/ecrans/${screenOf[n]}?demande=attribution`,
    );
  }
  await runAll();
  expect(await failedJobs()).toEqual([]);
}, 60_000);

afterEach(async () => {
  vi.useRealTimers();
  await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });
});

// --- Outils -------------------------------------------------------------------

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}

const idle = { status: "idle" } as const;
const actions = () => import("@/app/admin/gestion-actions");
const db = () => f.handle.db;
const screenRow = async (id: string) => (await db().select().from(screens).where(eq(screens.id, id)))[0]!;
const prepareJobs = async (screenId: string) =>
  db()
    .select()
    .from(jobs)
    .where(sql`${jobs.type} = 'prepare_screen' AND ${jobs.payload} ->> 'screenId' = ${screenId}`)
    .orderBy(jobs.createdAt);
const failedJobs = async () => (await db().select().from(jobs)).filter((j) => j.status === "failed");

async function runAll(maxRuns = 200) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

async function assignForm(screenId: string, clientId: string, nom: string) {
  const [latest] = (await prepareJobs(screenId)).reverse();
  return form({ screenId, clientId, nom, attenduClientId: "", attenduTacheId: latest?.id ?? "" });
}
async function screenForm(screenId: string, extra: Record<string, string> = {}) {
  const row = await screenRow(screenId);
  const [latest] = (await prepareJobs(screenId)).reverse();
  return form({ screenId, attenduClientId: row.clientId ?? "", attenduTacheId: latest?.id ?? "", ...extra });
}

const ctxOf = (who: "a" | "b"): AccessContext =>
  who === "a" ? { userId: f.ids.userA, role: "client", clientId: f.ids.A } : { userId: f.ids.userB, role: "client", clientId: f.ids.B };

async function makeMedia(name: string, clientId: string) {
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
  const [m] = await db().insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId }).returning();
  return m!;
}

const campaignForm = (name: string, mediaId: string, screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
  name,
  frequency: "daily",
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-12-01",
  endDate: "2027-01-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
  ...patch,
});

const campaignEventsOn = (groupId: number) =>
  [...mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId) && e.eventTypeId === XIBO_EVENT_TYPE.campaign);

/**
 * Pose dans Xibo un passage de la campagne sur le groupe de cet écran (copie
 * de son passage existant), l'enregistre en base et lie la campagne à l'écran.
 */
async function strayPassage(campaignId: string, screenId: string) {
  const [recorded] = await db().select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
  const source = mock.state.events.get(recorded!.xiboEventId)!;
  const groupId = (await screenRow(screenId)).xiboDisplayGroupId!;
  const eventId = nextId(mock.state, "event");
  mock.state.events.set(eventId, { ...source, eventId, displayGroupIds: [groupId] });
  await db().insert(campaignXiboEvents).values({ campaignId, xiboEventId: eventId, displayGroupId: groupId });
  await db().insert(campaignScreens).values({ campaignId, screenId });
  return groupId;
}

async function adminRemove(screenId: string) {
  await as("admin");
  const a = await actions();
  return attempt(async () => a.retirerEcran(idle, await screenForm(screenId)));
}
async function adminDelete(screenId: string) {
  await as("admin");
  const a = await actions();
  return attempt(async () => a.supprimerEcran(idle, form({ screenId })));
}

describe("T197 : « supprimez la campagne » dans l'espace de B débloque le retrait et la suppression", () => {
  it("refus tant que la suppression n'est pas finie, puis retrait de l'écran de A et suppression de l'écran sans client acceptés", async () => {
    const [s1, s2, s3] = [screenOf[1]!, screenOf[2]!, screenOf[3]!];
    // L'écran 2 de A est d'abord rendu (sans client, il garde son groupe dans Xibo).
    expect(await adminRemove(s2)).toBe(`→ /admin/ecrans/${s2}?demande=retrait`);
    await runAll();
    expect((await screenRow(s2)).clientId).toBeNull();
    const mB = await makeMedia("Promo B", f.ids.B);
    const ofB = (await createCampaign(ctxOf("b"), campaignForm("Brioches", mB.id, [s3]), { data, now: NOW })).campaign;
    await runAll();
    expect(await failedJobs()).toEqual([]);
    const groupA = await strayPassage(ofB.id, s1);
    const groupFree = await strayPassage(ofB.id, s2);
    expect(campaignEventsOn(groupA)).toHaveLength(1);
    expect(campaignEventsOn(groupFree)).toHaveLength(1);

    // 1. Refus qui nomme la campagne de B, avec la consigne et le lien vers la fiche de B.
    const fiche = `/admin/clients/${encodeURIComponent(f.ids.B)}`;
    expect(await adminRemove(s1)).toMatchObject({ status: "error", links: [{ id: ofB.id, href: fiche }] });
    expect(await adminDelete(s2)).toMatchObject({ status: "error", links: [{ id: ofB.id, href: fiche }] });
    const refusal = (await adminRemove(s1)) as { message: string };
    expect(refusal.message).toContain("Brioches (Boulangerie Martin)");
    expect(refusal.message).toContain("supprimez la campagne");

    // 2. Dans l'espace de B : suppression de la campagne demandée.
    await asAdminIn(f.ids.B);
    const session = (await (await import("@/server/auth/next")).getAuthService().getSession(state.headers))!;
    await deleteCampaign(session.ctx, ofB.id, { data });
    // Pas encore appliquée (tâche pas passée) : toujours refusé, rien n'est modifié.
    expect(await adminRemove(s1)).toMatchObject({ status: "error", links: [{ id: ofB.id }] });
    expect(await adminDelete(s2)).toMatchObject({ status: "error", links: [{ id: ofB.id }] });
    expect((await screenRow(s1)).clientId).toBe(f.ids.A);

    // 3. La tâche de suppression passe : passages retirés de Xibo, campagne partie.
    await runAll();
    expect(await failedJobs()).toEqual([]);
    expect(campaignEventsOn(groupA)).toEqual([]);
    expect(campaignEventsOn(groupFree)).toEqual([]);
    expect(await db().select().from(campaigns).where(eq(campaigns.id, ofB.id))).toEqual([]);

    // 4. Retrait de l'écran de A et suppression de l'écran sans client : acceptés.
    expect(await adminRemove(s1)).toBe(`→ /admin/ecrans/${s1}?demande=retrait`);
    expect(await adminDelete(s2)).toBe(`→ /admin/ecrans/${s2}?demande=suppression`);
    await runAll();
    expect(await failedJobs()).toEqual([]);
    expect((await screenRow(s1)).clientId).toBeNull();
    expect(await db().select().from(screens).where(eq(screens.id, s2))).toEqual([]);
  }, 60_000);
});

