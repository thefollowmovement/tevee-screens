// QA T10b2a : parcours de bout en bout de la PAGE « Diffusion express » contre
// le Xibo simulé. Données de la page (loadExpressPage) → valeurs par défaut du
// formulaire (visuel choisi + écrans cochés d'office, « 1 heure ») → action
// `lancerDiffusion` → tâche `sync_express` exécutée par le worker (événement
// créé dans le simulé) → page rendue (« En cours », « Arrêter », « Remplacera »)
// → `annulerDiffusion` → retrait. Pannes : 500 à l'arrêt (« Réessayer
// l'arrêt »), jeton expiré. Isolation : B ne voit jamais rien de A (page et
// données envoyées au navigateur). Seuls `next/headers`, `next/navigation`,
// `next/cache` et l'auto-rafraîchissement (pour lire son état) sont simulés.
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
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_CANCEL_REQUESTED,
  EXPRESS_CHOICE_NOT_FOUND,
  EXPRESS_FORM_IDLE,
  EXPRESS_LAUNCH_REQUESTED,
  type ExpressActionState,
  type ExpressFormState,
} from "@/app/(client)/diffusion-express/express-state";
import { DEFAULT_DURATION_MINUTES } from "@/app/(client)/diffusion-express/express-form";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { loadExpressPage, type ExpressPageData } from "@/server/express/page-data";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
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
  usePathname: () => "/diffusion-express",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// L'auto-rafraîchissement ne rend rien : on le remplace par un repère lisible.
vi.mock("@/components/auto-refresh", async () => {
  const { createElement: h } = await import("react");
  return { AutoRefresh: ({ active }: { active: boolean }) => h("span", { "data-auto-refresh": active ? "oui" : "non" }) };
});

const JARGON = /xibo|playlist|widget|layout|display ?group|schedule|\/api\/(?!medias\/)|\b[45]\d\d\b|token|tâche|job|http/i;

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let data: DataAccess;
let storageDir: string;
const ids = { vitrine: "", caisse: "", fourB: "", promo: "", promoB: "" };
const ctx = {} as { a: AccessContext; b: AccessContext; adminAsA: AccessContext };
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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-express-page-qa-"));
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
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  // État des écrans dans NOTRE base (ce que lit la page) : Vitrine et Four en
  // ligne, Caisse hors ligne depuis 3 h.
  const now = new Date();
  await db.update(screens).set({ online: true, lastSeenAt: now, mediaStatus: "up_to_date" }).where(eq(screens.id, ids.vitrine));
  await db.update(screens).set({ online: true, lastSeenAt: now, mediaStatus: "up_to_date" }).where(eq(screens.id, ids.fourB));
  await db
    .update(screens)
    .set({ online: false, lastSeenAt: new Date(now.getTime() - 3 * 3_600_000), mediaStatus: "up_to_date" })
    .where(eq(screens.id, ids.caisse));
  state.headers = await f.login("a");
});

function decode(html: string): string {
  return html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

async function page(): Promise<string> {
  const { default: Page } = await import("@/app/(client)/diffusion-express/page");
  return decode(renderToStaticMarkup((await Page()) as ReactElement));
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  return actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
}

async function cancel(id: string, espaceClientId: string): Promise<ExpressActionState> {
  const actions = await import("@/app/(client)/diffusion-express/actions");
  return actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData({ id, espaceClientId }));
}

/** Ce que le formulaire enverrait sans rien toucher, sauf le choix du visuel (parcours court). */
function defaultForm(pageData: ExpressPageData, espaceClientId: string, mediaId: string) {
  return {
    espaceClientId,
    mediaId,
    screenIds: pageData.screens.filter((s) => s.checkedByDefault).map((s) => s.id),
    fin: "duree",
    dureeMinutes: String(DEFAULT_DURATION_MINUTES),
  };
}

async function lastOf(clientId: string) {
  const rows = await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
  return rows.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id)).at(-1)!;
}
const row = async (id: string) => (await f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const eventsOf = (eventId: number | null) => [...mock.state.events.values()].filter((e) => e.eventId === eventId);
async function groupOf(id: string) {
  return (await f.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!.xiboDisplayGroupId!;
}
const lines = (html: string) => html.split('<li data-testid="diffusion"').slice(1);
const lineOf = (html: string, status: string) => lines(html).filter((l) => l.startsWith(` data-statut="${status}"`));

describe("QA T10b2a — parcours de la page contre le Xibo simulé", () => {
  it("valeurs par défaut de la page → « Diffuser maintenant » → worker → « En cours » → « Arrêter » → retirée des écrans", async () => {
    const before = await loadExpressPage(ctx.a, new Date(), { data });
    // Défauts : Vitrine (en ligne) cochée, Caisse (hors ligne) décochée, rien de B.
    expect(before.screens.map((s) => [s.name, s.checkedByDefault])).toEqual([
      ["Caisse", false],
      ["Vitrine", true],
    ]);
    expect(before.media.map((m) => m.name)).toEqual(["Promo café"]);
    expect(JSON.stringify(before)).not.toMatch(/Croissants|Four à pain/);

    expect(await launch(defaultForm(before, f.ids.A, before.media[0]!.id))).toEqual({
      status: "ok",
      message: EXPRESS_LAUNCH_REQUESTED,
      errors: {},
    });
    const b = await lastOf(f.ids.A);
    expect(b.endsAt.getTime() - b.startsAt.getTime()).toBe(60 * 60_000);

    // Avant le worker : « En préparation », la page se rafraîchit toute seule.
    let html = await page();
    expect(lineOf(html, "preparing")).toHaveLength(1);
    expect(html).toContain('data-auto-refresh="oui"');
    expect(html).not.toMatch(/est diffusée|c'est diffusé/i);

    // Le worker exécute la tâche `sync_express` : événement prioritaire sur le seul groupe de Vitrine.
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    const [event] = eventsOf(live.xiboEventId);
    expect(event).toMatchObject({ isPriority: EXPRESS_PRIORITY });
    expect(event!.displayGroupIds).toEqual([await groupOf(ids.vitrine)]);

    html = await page();
    const [line] = lineOf(html, "live");
    expect(line).toContain("En cours");
    expect(line).toContain("Vitrine");
    expect(line).not.toContain("Caisse");
    expect(line).toMatch(/aria-label="Arrêter « Promo café »"[^>]*>Arrêter<\/button>/);
    expect(html).toContain('data-auto-refresh="non"');
    // Le récapitulatif annonce le remplacement (Vitrine cochée d'office).
    expect(html).toContain("Remplacera la diffusion en cours sur\u00a0: Vitrine (« Promo café »)");
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(JARGON);

    // B : ni la diffusion, ni le remplacement, ni dans la page ni dans les données.
    state.headers = await f.login("b");
    const pageB = await page();
    for (const secret of ["Promo café", "Vitrine", "Caisse", b.id, ids.vitrine]) expect(pageB).not.toContain(secret);
    expect(pageB).not.toContain("Remplacera");
    const dataB = JSON.stringify(await loadExpressPage(ctx.b, new Date(), { data }));
    for (const secret of ["Promo café", "Vitrine", "Caisse", b.id, ids.vitrine, ids.caisse, ids.promo]) expect(dataB).not.toContain(secret);

    // A arrête : « Arrêt en cours » puis retirée.
    state.headers = await f.login("a");
    expect(await cancel(b.id, f.ids.A)).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    html = await page();
    expect(lineOf(html, "stopping")).toHaveLength(1);
    expect(html).toContain('data-auto-refresh="oui"');
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(0);
    html = await page();
    expect(lineOf(html, "cancelled")).toHaveLength(1);
    expect(lineOf(html, "cancelled")[0]).not.toContain("Arrêter");
    expect(html).not.toContain("Remplacera");
    expect(html).toContain('data-auto-refresh="non"');
  });

  it("panne à l'arrêt (500) : « Arrêt en cours » + « Réessayer l'arrêt » ; le nouvel essai retire l'événement", async () => {
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    const live = await row(b.id);
    expect(live.status).toBe("active");
    mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500 });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    let html = await page();
    const [stuck] = lineOf(html, "stopping");
    expect(stuck).toContain("Arrêt en cours");
    expect(stuck).toMatch(/<button type="submit"[^>]*>Réessayer l'arrêt<\/button>/);
    expect(stuck!.replace(/<[^>]*>/g, " ")).not.toMatch(JARGON);
    expect(eventsOf(live.xiboEventId)).toHaveLength(1);
    mock.clearFaults();
    // « Réessayer l'arrêt » envoie le même formulaire (id + espace).
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(eventsOf(live.xiboEventId)).toHaveLength(0);
    html = await page();
    expect(lineOf(html, "stopping")).toHaveLength(0);
  });

  it("jeton expiré pendant le lancement : renouvelé, « En cours »", async () => {
    mock.control({ type: "expireTokens" });
    expect(await launch({ ...defaultForm(await loadExpressPage(ctx.a, new Date(), { data }), f.ids.A, ids.promo) })).toMatchObject({
      status: "ok",
    });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(lineOf(await page(), "live").length).toBeGreaterThanOrEqual(1);
    await cancel(b.id, f.ids.A);
    await runAll();
  });

  it("formulaire forgé : écran de B dans la liste → refusé, rien créé, aucun événement sur l'écran de B", async () => {
    const groupB = await groupOf(ids.fourB);
    const eventsB = () => [...mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY && e.displayGroupIds.includes(groupB));
    const before = eventsB().length;
    const count = async () => (await f.handle.db.select().from(expressBroadcasts)).length;
    const n = await count();
    expect(await launch({ espaceClientId: f.ids.A, mediaId: ids.promo, screenIds: [ids.vitrine, ids.fourB], fin: "duree", dureeMinutes: "60" })).toMatchObject({
      status: "error",
      message: EXPRESS_CHOICE_NOT_FOUND,
    });
    // Visuel de B avec un écran de A : refusé aussi.
    expect(await launch({ espaceClientId: f.ids.A, mediaId: ids.promoB, screenIds: [ids.vitrine], fin: "duree", dureeMinutes: "60" })).toMatchObject({
      status: "error",
    });
    // Espace de B forgé par A : refusé (autre espace).
    expect((await launch({ espaceClientId: f.ids.B, mediaId: ids.promoB, screenIds: [ids.fourB], fin: "duree", dureeMinutes: "60" })).status).toBe("error");
    await runAll();
    expect(await count()).toBe(n);
    expect(eventsB()).toHaveLength(before);
  });

  it("tous les écrans hors ligne : rien coché par défaut ; l'envoi sans écran est refusé sous « écrans »", async () => {
    await f.handle.db.update(screens).set({ online: false, lastSeenAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(screens.id, ids.vitrine));
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(pd.screens.every((s) => !s.checkedByDefault && s.ready)).toBe(true);
    const html = await page();
    expect(html).toContain("0 écran sélectionné");
    expect(html).toContain("0 écran</dd>");
    const n = (await f.handle.db.select().from(expressBroadcasts)).length;
    const result = await launch(defaultForm(pd, f.ids.A, ids.promo));
    expect(result.status).toBe("error");
    expect(Object.keys(result.errors)).toEqual(["screenIds"]);
    expect((await f.handle.db.select().from(expressBroadcasts)).length).toBe(n);
    // Mais un écran hors ligne coché à la main est accepté (il la prendra à sa reconnexion).
    expect(await launch({ ...defaultForm(pd, f.ids.A, ids.promo), screenIds: [ids.caisse] })).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    await cancel(b.id, f.ids.A);
    await runAll();
  });

  it("admin dans l'espace de A : mêmes données que A, et il lance / arrête pour A", async () => {
    const now = new Date();
    const asA = await loadExpressPage(ctx.a, now, { data });
    const asAdmin = await loadExpressPage(ctx.adminAsA, now, { data });
    expect(JSON.stringify(asAdmin)).toBe(JSON.stringify(asA));

    state.headers = await f.login("admin");
    const { getAuthService } = await import("@/server/auth/next");
    const session = (await getAuthService().getSession(state.headers))!;
    await getAuthService().openClientSpace(session, f.ids.A);
    const html = await page();
    expect(html).toContain(`name="espaceClientId" value="${f.ids.A}"`);
    expect(html).not.toContain("Croissants");
    expect(await launch(defaultForm(asA, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    await runAll();
    expect((await row(b.id)).status).toBe("active");
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    await runAll();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });
});

describe("QA T10b2a — remplacement : jamais la diffusion d'un autre client", () => {
  it("écran repris à B pour A alors que B y diffuse encore (base) : A ne voit jamais l'annonce du visuel de B", async () => {
    const { db } = f.handle;
    // Diffusion « En cours » de B sur Four à pain.
    const [bRow] = await db
      .insert(expressBroadcasts)
      .values({
        clientId: f.ids.B,
        mediaId: ids.promoB,
        startsAt: new Date(Date.now() - 60_000),
        endsAt: new Date(Date.now() + 3_600_000),
        status: "active",
        xiboEventId: 99_001,
      })
      .returning();
    const { expressBroadcastScreens } = await import("@/server/db/schema");
    await db.insert(expressBroadcastScreens).values({ broadcastId: bRow!.id, screenId: ids.fourB });
    // A demande l'aperçu de remplacement pour l'écran de B (identifiant forgé) : rien.
    const { expressReplacementPreview } = await import("@/server/express/overview");
    expect(await expressReplacementPreview(ctx.a, [ids.fourB, ids.vitrine], { data })).toEqual([]);
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(JSON.stringify(pd)).not.toContain("Croissants");
    expect(JSON.stringify(pd)).not.toContain(bRow!.id);
    // B, lui, la voit dans son propre aperçu.
    const forB = await loadExpressPage(ctx.b, new Date(), { data });
    expect(forB.replacements.map((r) => r.mediaName)).toEqual(["Croissants secrets"]);
    await db.delete(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, bRow!.id));
    await db.delete(expressBroadcasts).where(eq(expressBroadcasts.id, bRow!.id));
  });
});

describe("QA T10b2a — « Arrêt en cours » sans bouton", () => {
  async function stuckWithoutEvent() {
    const pd = await loadExpressPage(ctx.a, new Date(), { data });
    expect(await launch(defaultForm(pd, f.ids.A, ids.promo))).toMatchObject({ status: "ok" });
    const b = await lastOf(f.ids.A);
    // Le commerçant arrête pendant « En préparation », et le serveur des écrans
    // tombe en panne pendant le retrait (lecture des mises en page en échec).
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    // T23 : la recherche des layouts passe par le rapport d'utilisation du média (GET /layout les cache).
    mock.control({ type: "http", path: "/api/library/usage/layouts/*", method: "GET", status: 500 });
    await runAll();
    mock.clearFaults();
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    return b;
  }

  // Corrigé au tour 2 (était un `it.fails` de la QA) — critère 4 : « Réessayer
  // l'arrêt » sur « Arrêt en cours ». Diffusion arrêtée pendant « En
  // préparation » puis retrait en échec (panne du serveur des écrans) : le
  // bouton est proposé (un événement peut exister si la réponse de création
  // s'est perdue) et l'action d'arrêt relance le retrait.
  it("arrêt pendant « En préparation » + retrait en échec : « Arrêt en cours » propose « Réessayer l'arrêt »", async () => {
    const b = await stuckWithoutEvent();
    const html = await page();
    const line = lines(html).find((l) => l.includes(b.id) || l.includes("Arrêt en cours"))!;
    expect(line).toMatch(/^ data-statut="stopping"/);
    expect(line).toMatch(/<button type="submit"[^>]*>Réessayer l'arrêt<\/button>/);
  });

  it("même cas : « Réessayer l'arrêt » relance le retrait (une seule tâche active), puis « Annulée » ; B ne peut pas le relancer", async () => {
    const n0 = lineOf(await page(), "stopping").length; // le cas précédent en a laissé un
    const b = await stuckWithoutEvent();
    let html = await page();
    const stuck = lineOf(html, "stopping");
    expect(stuck).toHaveLength(n0 + 1);
    for (const l of stuck) expect(l).toContain("Réessayer l'arrêt");
    expect(html).toContain('data-auto-refresh="non"'); // tâche en échec pour de bon : pas de rechargement sans fin
    // Un autre client ne peut pas relancer l'arrêt (introuvable).
    state.headers = await f.login("b");
    expect((await cancel(b.id, f.ids.B)).status).toBe("error");
    state.headers = await f.login("a");
    // Deux clics : le second est refusé tant que le nouvel essai tourne → une seule tâche active.
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "ok" });
    expect(await cancel(b.id, f.ids.A)).toMatchObject({ status: "error" });
    const active = (await f.handle.db.select().from(jobs)).filter(
      (j) => j.type === "sync_express" && j.payload.broadcastId === b.id && ["pending", "running", "waiting"].includes(j.status),
    );
    expect(active).toHaveLength(1);
    html = await page();
    expect(html).toContain('data-auto-refresh="oui"');
    for (const l of lineOf(html, "stopping")) if (l.includes("Réessayer")) expect(l).not.toContain(b.id);
    await runAll();
    html = await page();
    expect(lineOf(html, "stopping")).toHaveLength(n0);
    for (const l of lineOf(html, "stopping")) expect(l).not.toContain(b.id);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(lineOf(html, "cancelled").length).toBeGreaterThanOrEqual(1);
    // Le nettoyage automatique résout aussi celle laissée par le cas précédent quand le serveur revient.
    const { scheduleExpressCleanups } = await import("@/worker/jobs/express");
    await scheduleExpressCleanups(deps);
    await runAll();
    expect(lineOf(await page(), "stopping")).toHaveLength(0);
    expect(await row(b.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
  });
});
