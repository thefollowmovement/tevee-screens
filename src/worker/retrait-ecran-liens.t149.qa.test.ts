// T149 QA : liens du refus « l'écran fait encore partie de ces campagnes »
// (T108a), de bout en bout : action serveur « Retirer du client » (ou
// « changer de client ») → garde → session better-auth → base PGlite ;
// écrans préparés et campagnes publiées par le worker contre le Xibo simulé.
// Chaque lien porte l'identifiant de SA campagne (deux campagnes peuvent avoir
// le même nom), une adresse vers la fiche du client actuel, jamais rien d'un
// autre client ; une campagne terminée n'apparaît pas, une en pause oui ;
// changements d'heure (Europe/Paris). Seuls `next/headers`, `next/navigation`
// et `next/cache` sont simulés. Dates fixes, `Date` figée (règle T38 : la base
// suit) : vert aussi avec TEST_AVANCE_JOURS=366.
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
import { createCampaign, deleteCampaign, pauseCampaign, type CampaignFormInput } from "@/server/campaigns/service";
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

/** Campagne écrite directement en base (dates passées ou de changement d'heure), liée à un écran. */
async function rawCampaign(values: Partial<typeof campaigns.$inferInsert> & { name: string }, screenId: string, clientId = f.ids.A) {
  const [row] = await db()
    .insert(campaigns)
    .values({ clientId, frequency: "once", allDay: true, startDate: "2026-12-10", mode: "replace", ...values })
    .returning();
  await db().insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}

const campaignEventsOn = (groupId: number) =>
  [...mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId) && e.eventTypeId === XIBO_EVENT_TYPE.campaign);

const ficheA = () => `/admin/clients/${encodeURIComponent(f.ids.A)}`;
const linkLabel = (name: string) => `Fiche du client de la campagne «\u00a0${name}\u00a0»`;
const message = (names: string) =>
  `Cet écran fait encore partie de campagnes de son client actuel\u00a0: ${names}. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.`;
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Admin global connecté à l'instant courant, tente « Retirer du client ». */
async function adminRemove(screenId: string) {
  await as("admin");
  const a = await actions();
  return attempt(async () => a.retirerEcran(idle, await screenForm(screenId)));
}

type Refusal = { status: "error"; message: string; links?: { id: string; href: string; label: string }[] };
const asRefusal = (r: unknown) => {
  expect(r).toMatchObject({ status: "error" });
  return r as Refusal;
};

// --- Parcours ---------------------------------------------------------------

describe("T149 QA : parcours « Retirer du client » contre le Xibo simulé", () => {
  it("deux campagnes du même nom (dont une en pause) + une autre + une terminée : trois liens, ids distincts et justes, fiche de A, rien de B ; puis réponses suivantes et retrait final", async () => {
    const s1 = screenOf[1]!;
    const s2 = screenOf[2]!;
    const s3 = screenOf[3]!;
    const mA = await makeMedia("Promo A", f.ids.A);
    const mB = await makeMedia("Promo B", f.ids.B);

    // Client A : deux « Soldes » non terminées, « Happy hour », et une « Soldes » qui se termine le 12.
    const soldes1 = (await createCampaign(ctxOf("a"), campaignForm("Soldes", mA.id, [s1, s2]), { data, now: NOW })).campaign;
    const soldes2 = (await createCampaign(ctxOf("a"), campaignForm("Soldes", mA.id, [s1], { endDate: "2027-02-28" }), { data, now: NOW })).campaign;
    const happy = (await createCampaign(ctxOf("a"), campaignForm("Happy hour", mA.id, [s1], { endDate: "2026-12-31" }), { data, now: NOW })).campaign;
    const ended = (await createCampaign(ctxOf("a"), campaignForm("Soldes", mA.id, [s1], { endDate: "2026-12-12" }), { data, now: NOW })).campaign;
    // Client B : des campagnes du même nom, sur son propre écran.
    const soldesB = (await createCampaign(ctxOf("b"), campaignForm("Soldes", mB.id, [s3]), { data, now: NOW })).campaign;
    const happyB = (await createCampaign(ctxOf("b"), campaignForm("Happy hour", mB.id, [s3]), { data, now: NOW })).campaign;
    await runAll();
    await pauseCampaign(ctxOf("a"), soldes2.id, { data, now: NOW });
    await runAll();
    expect(await failedJobs()).toEqual([]);
    const s1Row = await screenRow(s1);
    // Publiées dans le Xibo simulé : la pause a retiré les passages de soldes2.
    expect(campaignEventsOn(s1Row.xiboDisplayGroupId!).length).toBeGreaterThanOrEqual(3);

    // Le 20 décembre : `ended` est terminée (fin le 12), les trois autres bloquent.
    at("2026-12-20T10:00:00Z");
    const refused = asRefusal(await adminRemove(s1));
    const soldesIds = [soldes1.id, soldes2.id].sort(byId);
    expect(refused).toEqual({
      status: "error",
      message: message("Happy hour, Soldes, Soldes"),
      links: [
        { id: happy.id, href: ficheA(), label: linkLabel("Happy hour") },
        { id: soldesIds[0], href: ficheA(), label: linkLabel("Soldes") },
        { id: soldesIds[1], href: ficheA(), label: linkLabel("Soldes") },
      ],
    });
    const ids = refused.links!.map((l) => l.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids).not.toContain(ended.id);
    const leaked = JSON.stringify(refused);
    for (const foreign of [soldesB.id, happyB.id, f.ids.B]) expect(leaked).not.toContain(foreign);
    expect((await screenRow(s1)).clientId).toBe(f.ids.A);

    // « Changer de client » vers B : même refus, mêmes liens.
    const a = await actions();
    expect(await a.attribuerEcran(idle, await screenForm(s1, { clientId: f.ids.B, nom: "Four" }))).toEqual(refused);

    // Xibo en panne : le refus ne dépend pas de Xibo, liens identiques.
    const fault = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({ type: "http", path: "/api/*", status: 500, times: 100_000 }),
    });
    expect(fault.ok).toBe(true);
    expect(await adminRemove(s1)).toEqual(refused);
    await fetch(`${mock.url}/__control/fault`, { method: "DELETE" });

    // A supprime une des deux « Soldes » : la réponse suivante n'a plus que deux liens.
    await deleteCampaign(ctxOf("a"), soldes1.id, { data, now: new Date() });
    await runAll();
    expect(await failedJobs()).toEqual([]);
    expect(await adminRemove(s1)).toEqual({
      status: "error",
      message: message("Happy hour, Soldes"),
      links: [
        { id: happy.id, href: ficheA(), label: linkLabel("Happy hour") },
        { id: soldes2.id, href: ficheA(), label: linkLabel("Soldes") },
      ],
    });

    // 1er janvier 2027 : « Happy hour » terminée, la « Soldes » en pause bloque encore seule.
    at("2027-01-01T10:00:00Z");
    expect(await adminRemove(s1)).toEqual({
      status: "error",
      message: message("Soldes"),
      links: [{ id: soldes2.id, href: ficheA(), label: linkLabel("Soldes") }],
    });

    // 1er mars 2027 : la campagne en pause est terminée aussi, le retrait passe.
    at("2027-03-01T10:00:00Z");
    expect(await adminRemove(s1)).toBe(`→ /admin/ecrans/${s1}?demande=retrait`);
    expect((await screenRow(s1)).clientId).toBeNull();
    await runAll();
    expect(await failedJobs()).toEqual([]);
    // Les campagnes de B n'ont pas bougé.
    expect((await db().select().from(campaignScreens).where(eq(campaignScreens.screenId, s3))).map((l) => l.campaignId).sort(byId)).toEqual(
      [soldesB.id, happyB.id].sort(byId),
    );
  }, 120_000);

  it("un utilisateur client (A ou B), ou l'admin dans l'espace de A : 404, jamais de liens, rien ne change", async () => {
    const s1 = screenOf[1]!;
    const blocking = await rawCampaign({ name: "Soldes", frequency: "daily", startDate: "2026-12-01", endDate: null }, s1);
    await rawCampaign({ name: "Soldes", frequency: "daily", startDate: "2026-12-01", endDate: null }, s1);
    const forged = await screenForm(s1);
    for (const who of ["a", "b"] as const) {
      await as(who);
      const a = await actions();
      expect(await attempt(() => a.retirerEcran(idle, forged))).toBe("404");
      expect(await attempt(async () => a.attribuerEcran(idle, await screenForm(s1, { clientId: f.ids.B, nom: "Four" })))).toBe("404");
    }
    await asAdminIn(f.ids.A);
    const a = await actions();
    expect(await attempt(() => a.retirerEcran(idle, forged))).toBe("404");
    await as("anonyme");
    expect(await attempt(() => a.retirerEcran(idle, forged))).toBe("→ /connexion");
    expect((await screenRow(s1)).clientId).toBe(f.ids.A);
    expect((await db().select().from(campaignScreens).where(eq(campaignScreens.campaignId, blocking))).length).toBe(1);
    // L'admin global, lui, reçoit bien les deux liens.
    expect(asRefusal(await adminRemove(s1)).links).toHaveLength(2);
  }, 60_000);

  // T150 (règle changée) : un lien vers une campagne de B sans passage enregistré
  // sur cet écran ne force plus le refus générique ; seule la campagne de A qui
  // bloque est nommée (un seul lien, vers la fiche de A), jamais celle de B.
  it("lien incohérent vers une campagne de B sur l'écran de A : seule la campagne de A est nommée, rien de B (même nom), rien modifié", async () => {
    const s1 = screenOf[1]!;
    const own = await rawCampaign({ name: "Soldes", frequency: "daily", startDate: "2026-12-01", endDate: null }, s1);
    const foreign = await rawCampaign({ name: "Soldes", frequency: "daily", startDate: "2026-12-01", endDate: null }, s1, f.ids.B);
    const refused = asRefusal(await adminRemove(s1));
    expect(refused.message).toBe(message("Soldes"));
    expect(refused.links).toEqual([{ id: own, href: ficheA(), label: linkLabel("Soldes") }]);
    const text = JSON.stringify(refused);
    for (const hidden of [foreign, f.ids.B]) expect(text).not.toContain(hidden);
    expect((await screenRow(s1)).clientId).toBe(f.ids.A);
    // Refus : le lien de la campagne de B n'est pas retiré non plus.
    const linked = await db().select().from(campaignScreens).where(eq(campaignScreens.screenId, s1));
    expect(linked.map((l) => l.campaignId).sort(byId)).toEqual([own, foreign].sort(byId));
  }, 60_000);

  it("six campagnes du même nom et un nom dangereux : un lien par campagne, ids tous distincts, nom brut", async () => {
    const s1 = screenOf[1]!;
    const same: string[] = [];
    for (let i = 0; i < 6; i++) same.push(await rawCampaign({ name: "Soldes", startDate: "2027-01-10" }, s1));
    const danger = `<script>alert("x")</script> "Promo"\u00a0d'été & co`;
    const dangerId = await rawCampaign({ name: danger, startDate: "2027-01-10" }, s1);
    const refused = asRefusal(await adminRemove(s1));
    // Tri par nom (« < » avant « S »), puis par identifiant.
    expect(refused.links).toEqual([
      { id: dangerId, href: ficheA(), label: linkLabel(danger) },
      ...same.sort(byId).map((id) => ({ id, href: ficheA(), label: linkLabel("Soldes") })),
    ]);
    expect(new Set(refused.links!.map((l) => l.id)).size).toBe(7);
  }, 60_000);
});

describe("T149 QA : fin de campagne le jour d'un changement d'heure (Europe/Paris)", () => {
  // Deux campagnes « Printemps » du même nom : une de toute la journée (fin à minuit),
  // une avec un créneau 18:00-23:30. Les instants testés séparent la bonne
  // heure de Paris d'un décalage fixe (+1 ou +2) appliqué par erreur.
  async function twoSameName(day: string) {
    const s1 = screenOf[1]!;
    const allDay = await rawCampaign({ name: "Printemps", startDate: day }, s1);
    const evening = await rawCampaign(
      { name: "Printemps", frequency: "daily", startDate: "2026-12-10", endDate: day, allDay: false, startTime: "18:00", endTime: "23:30" },
      s1,
    );
    return { s1, allDay, evening };
  }

  it("dimanche 28 mars 2027 (passage à l'heure d'été, UTC+2) : deux liens à 23:00, un seul à 23:45, retrait à minuit", async () => {
    const { s1, allDay, evening } = await twoSameName("2027-03-28");
    at("2027-03-28T21:00:00Z"); // 23:00 à Paris
    expect(asRefusal(await adminRemove(s1)).links).toEqual(
      [allDay, evening].sort(byId).map((id) => ({ id, href: ficheA(), label: linkLabel("Printemps") })),
    );
    at("2027-03-28T21:45:00Z"); // 23:45 à Paris : le créneau du soir est fini
    expect(asRefusal(await adminRemove(s1)).links).toEqual([{ id: allDay, href: ficheA(), label: linkLabel("Printemps") }]);
    at("2027-03-28T21:59:59.999Z");
    expect(asRefusal(await adminRemove(s1)).links).toEqual([{ id: allDay, href: ficheA(), label: linkLabel("Printemps") }]);
    at("2027-03-28T22:00:00Z"); // minuit à Paris
    expect(await adminRemove(s1)).toBe(`→ /admin/ecrans/${s1}?demande=retrait`);
  }, 60_000);

  it("dimanche 31 octobre 2027 (retour à l'heure d'hiver, UTC+1) : deux liens à 23:15, un seul à 23:45, retrait à minuit", async () => {
    const { s1, allDay, evening } = await twoSameName("2027-10-31");
    at("2027-10-31T22:15:00Z"); // 23:15 à Paris
    expect(asRefusal(await adminRemove(s1)).links).toEqual(
      [allDay, evening].sort(byId).map((id) => ({ id, href: ficheA(), label: linkLabel("Printemps") })),
    );
    at("2027-10-31T22:45:00Z"); // 23:45 à Paris
    expect(asRefusal(await adminRemove(s1)).links).toEqual([{ id: allDay, href: ficheA(), label: linkLabel("Printemps") }]);
    at("2027-10-31T22:59:59.999Z");
    expect(asRefusal(await adminRemove(s1)).links).toEqual([{ id: allDay, href: ficheA(), label: linkLabel("Printemps") }]);
    at("2027-10-31T23:00:00Z"); // minuit à Paris
    expect(await adminRemove(s1)).toBe(`→ /admin/ecrans/${s1}?demande=retrait`);
  }, 60_000);
});
