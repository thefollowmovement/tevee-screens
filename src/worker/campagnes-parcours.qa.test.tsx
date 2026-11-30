// QA T09c : parcours de bout en bout « Campagnes » contre le Xibo simulé.
// Formulaire (action serveur) → base → tâche sync_campaign exécutée par le
// worker contre le Xibo simulé → page « Campagnes » (état de la mise à jour).
// Pannes injectées : erreur 500, jeton expiré, délai. Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { auditLog, campaigns, jobs, media, screens, sessions } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { ACTION_IDLE, FORM_IDLE, type CampaignActionState, type CampaignFormState } from "@/app/(client)/campagnes/campaign-state";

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
  usePathname: () => "/campagnes",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/|\b[45]\d\d\b|token|tâche|http/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
const ids = { vitrine: "", caisse: "", menu: "", happy: "" };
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-campagnes-parcours-"));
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
  const data = createDataAccess(db);
  const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
  for (const [key, displayId, name] of [
    ["vitrine", 1, "Vitrine"],
    ["caisse", 3, "Caisse"],
  ] as const) {
    const [s] = await db.insert(screens).values({ clientId: null, name, xiboDisplayId: displayId }).returning();
    await assignScreen(admin, s!.id, f.ids.A, name, { data, storageDir });
    ids[key] = s!.id;
  }
  await runAll();
  const prepared = await db.select().from(jobs).where(eq(jobs.type, "prepare_screen"));
  expect(prepared.map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
  ids.menu = await addXiboMedia("Menu du midi", f.ids.A);
  ids.happy = await addXiboMedia("Happy hour", f.ids.A);
});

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
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function save(values: Record<string, string | string[]>): Promise<CampaignFormState | string> {
  const actions = await import("@/app/(client)/campagnes/actions");
  try {
    return await actions.enregistrerCampagne(FORM_IDLE, formData(values));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function act(name: "mettreEnPause" | "reprendre" | "dupliquer" | "supprimer", campaignId: string) {
  const actions = await import("@/app/(client)/campagnes/actions");
  return actions[name](ACTION_IDLE, formData({ campaignId, espaceClientId: f.ids.A })) as Promise<CampaignActionState>;
}

async function listPage(): Promise<string> {
  const { default: Page } = await import("@/app/(client)/campagnes/page");
  const html = renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function line(html: string, name: string): string {
  for (const part of html.split('<li data-testid="campagne"').slice(1)) {
    if (new RegExp(`<h2[^>]*>${name}</h2>`).test(part)) return part;
  }
  return "";
}

const form = (name: string) => ({
  espaceClientId: f.ids.A,
  name,
  mediaIds: [ids.happy, ids.menu],
  screenIds: [ids.vitrine, ids.caisse],
  frequency: "weekdays",
  weekdays: ["5", "6"],
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2037-01-02",
  endDate: "2037-03-27",
  mode: "rotation",
});

const campaignByName = async (name: string) => (await f.handle.db.select().from(campaigns).where(eq(campaigns.name, name)))[0];
const eventsOf = (xiboCampaignId: number | null) => [...mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
const lastSync = async (campaignId: string) =>
  (await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign")))
    .filter((j) => j.payload.campaignId === campaignId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
    .at(-1)!;

describe("QA — parcours Campagnes de bout en bout (Xibo simulé)", () => {
  it("créer → écrans mis à jour → pause → reprendre → dupliquer → supprimer", async () => {
    expect(await save(form("Happy hour du week-end"))).toBe("→ /campagnes?enregistree=creee");
    let c = (await campaignByName("Happy hour du week-end"))!;
    expect(line(await listPage(), "Happy hour du week-end")).toContain("Mise à jour des écrans en cours…");

    await runAll();
    expect((await lastSync(c.id)).status).toBe("succeeded");
    c = (await campaignByName("Happy hour du week-end"))!;
    expect(c.xiboCampaignId).not.toBeNull();
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(2);
    let l = line(await listPage(), "Happy hour du week-end");
    expect(l).not.toContain('data-testid="maj-ecrans"');
    expect(l.startsWith(' data-etat="next"')).toBe(true);

    // Pause : passages retirés des écrans.
    expect((await act("mettreEnPause", c.id)).status).toBe("ok");
    await runAll();
    expect((await lastSync(c.id)).status).toBe("succeeded");
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(0);
    l = line(await listPage(), "Happy hour du week-end");
    expect(l).toContain(">Reprendre<");

    // Reprendre : passages remis.
    expect((await act("reprendre", c.id)).status).toBe("ok");
    await runAll();
    expect(eventsOf((await campaignByName("Happy hour du week-end"))!.xiboCampaignId)).toHaveLength(2);

    // Dupliquer : copie en pause, rien de nouveau dans Xibo.
    const before = mock.state.events.size;
    expect((await act("dupliquer", c.id)).status).toBe("ok");
    await runAll();
    expect(mock.state.events.size).toBe(before);
    const copy = (await campaignByName("Copie de Happy hour du week-end"))!;
    expect(copy.status).toBe("paused");

    // Supprimer : retirée des écrans puis effacée.
    c = (await campaignByName("Happy hour du week-end"))!;
    expect((await act("supprimer", c.id)).status).toBe("ok");
    expect(line(await listPage(), "Happy hour du week-end")).toContain("Retrait de vos écrans en cours…");
    await runAll();
    expect(await campaignByName("Happy hour du week-end")).toBeUndefined();
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(0);
    expect(line(await listPage(), "Happy hour du week-end")).toBe("");
  });

  it("Xibo répond 500 sur la planification : échec lisible sans jargon, « Réessayer » réussit une fois la panne finie", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500 });
    expect(await save(form("Promo panne"))).toBe("→ /campagnes?enregistree=creee");
    const c = (await campaignByName("Promo panne"))!;
    await runAll();
    expect((await lastSync(c.id)).status).toBe("failed");
    let l = line(await listPage(), "Promo panne");
    expect(l).toContain('data-etat="failed"');
    expect(l).toContain(CAMPAIGN_MESSAGES.failed);
    expect(l.replace(/<[^>]+>/g, " ")).not.toMatch(JARGON);
    expect(l).toContain("Réessayer la mise à jour");

    mock.clearFaults();
    // Réessayer (campagne active) = Reprendre.
    expect((await act("reprendre", c.id)).status).toBe("ok");
    await runAll();
    expect((await lastSync(c.id)).status).toBe("succeeded");
    l = line(await listPage(), "Promo panne");
    expect(l).not.toContain('data-testid="maj-ecrans"');
    expect(eventsOf((await campaignByName("Promo panne"))!.xiboCampaignId)).toHaveLength(2);
  });

  it("jeton expiré pendant la mise à jour : la campagne est quand même mise en place", async () => {
    expect(await save(form("Promo jeton"))).toBe("→ /campagnes?enregistree=creee");
    mock.control({ type: "expireTokens" });
    await runAll();
    const c = (await campaignByName("Promo jeton"))!;
    expect((await lastSync(c.id)).status).toBe("succeeded");
    expect(eventsOf(c.xiboCampaignId)).toHaveLength(2);
  });

  it("Xibo lent (délai > délai d'attente, une fois) : la tâche réessaie et aboutit, la page reste lisible", async () => {
    mock.control({ type: "http", path: "/api/schedule", method: "POST", delayMs: 1500, times: 1 });
    expect(await save(form("Promo lente"))).toBe("→ /campagnes?enregistree=creee");
    await runAll();
    const c = (await campaignByName("Promo lente"))!;
    const last = await lastSync(c.id);
    expect(last.status).toBe("succeeded");
    // Pas de doublon d'événement malgré la réponse perdue.
    expect(eventsOf(c.xiboCampaignId).length).toBeLessThanOrEqual(2);
    expect(line(await listPage(), "Promo lente")).not.toContain('data-etat="failed"');
  });
});
