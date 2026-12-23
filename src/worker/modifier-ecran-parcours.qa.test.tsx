// QA T08b (tour 1) : parcours complet « Modifier un écran » contre le Xibo
// simulé, par les actions serveur de la page (session better-auth, garde) et
// le vrai worker : ajout → réordonnancement → durée/période (changements
// d'heure) → Publier (double clic) → worker → 3 étapes → Annuler → republier
// (aucune écriture dans la playlist). Puis : Annuler pendant une publication,
// écran hors ligne (« en attente », jamais en échec), Xibo en panne (500,
// délai), token expiré. Seuls `next/headers`, `next/navigation` et
// `next/cache` sont simulés.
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
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient } from "@/server/xibo";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import { syncScreens } from "@/worker/sync";
import { DISCARDED, EDITOR_IDLE, PUBLISH_ALREADY, PUBLISH_REQUESTED, type EditorActionState } from "@/app/(client)/ecrans/[id]/editor-state";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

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
  usePathname: () => "/ecrans",
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
let offset = 0;
const ids = { vitrine: "", terrasse: "", promo: "", film: "", menu: "" };
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

async function runUntilDone(jobId: string, maxRuns = 15) {
  const read = async () => (await f.handle.db.select().from(jobs).where(eq(jobs.id, jobId)))[0]!;
  for (let i = 0; i < maxRuns; i++) {
    const current = await read();
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(deps, JOB_HANDLERS))) break;
  }
  return read();
}

async function makeMedia(clientId: string, type: "image" | "video", name: string) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: type,
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: type === "video" ? 30 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: type === "video" ? "video/mp4" : "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await f.handle.db
    .insert(media)
    .values({ clientId, name, type, sizeBytes: 10, mimeType: type === "video" ? "video/mp4" : "image/png", xiboMediaId })
    .returning();
  return row!;
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 20 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-parcours-t08b-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 1500 }),
    config: {
      ...DEFAULT_WORKER_CONFIG,
      storageDir,
      jobRetryBaseMs: 0,
      screenshotWaitMs: 2000,
      screenshotPollMs: 20,
      publishDownloadTimeoutMs: 600,
      publishPollMs: 20,
    },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(Date.now() + offset),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  // Écrans libres (1 = en ligne, 2 = hors ligne dans le Xibo simulé), attribués et préparés par l'admin.
  const [s1] = await db.insert(screens).values({ name: "Écran 1", xiboDisplayId: 1 }).returning();
  const [s2] = await db.insert(screens).values({ name: "Écran 2", xiboDisplayId: 2 }).returning();
  expect(await syncScreens(deps)).toMatchObject({ ok: true });
  const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
  const data = createDataAccess(db);
  for (const [s, name] of [
    [s1!, "Vitrine"],
    [s2!, "Terrasse"],
  ] as const) {
    const { job } = await assignScreen(admin, s.id, f.ids.A, name, { data, storageDir });
    expect((await runUntilDone(job.id)).status, name).toBe("succeeded");
  }
  ids.vitrine = s1!.id;
  ids.terrasse = s2!.id;
  ids.promo = (await makeMedia(f.ids.A, "image", "Promo croissant")).id;
  ids.film = (await makeMedia(f.ids.A, "video", "Film happy hour")).id;
  ids.menu = (await makeMedia(f.ids.A, "image", "Menu du midi")).id;
}, 120_000);

afterAll(async () => {
  consoleError.mockRestore();
  vi.unstubAllEnvs();
  await mock?.stop();
  await f?.close();
  if (storageDir) await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  offset = 0;
  mock.clearFaults();
  mock.control({ type: "displayOnline", displayId: 1 });
  mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  await f.handle.db.delete(jobs).where(eq(jobs.type, "publish"));
  await f.handle.db.delete(screenItems);
  await f.handle.db.update(screens).set({ publishedItems: null, publishedAt: null });
  // La playlist simulée de chaque écran repart vide.
  for (const s of await f.handle.db.select().from(screens)) {
    const playlist = mock.state.playlists.get(s.xiboPlaylistId!);
    if (playlist) {
      for (const w of [...mock.state.widgets.values()].filter((x) => x.playlistId === s.xiboPlaylistId)) mock.state.widgets.delete(w.widgetId);
    }
  }
  state.headers = await f.login("a");
});

async function page(id: string): Promise<string> {
  const { default: Page } = await import("@/app/(client)/ecrans/[id]/page");
  try {
    const result = await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);
    return renderToStaticMarkup(result as ReactElement)
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

type ActionName = "ajouterMedia" | "modifierElement" | "retirerElement" | "reordonnerElements" | "annulerModifications" | "publierEcran";
async function act(name: ActionName, values: Record<string, string | string[]>): Promise<EditorActionState> {
  const actions = await import("@/app/(client)/ecrans/[id]/actions");
  const fd = new FormData();
  fd.set("espaceClientId", f.ids.A);
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return actions[name](EDITOR_IDLE, fd);
}

const itemsOf = async (screenId: string) =>
  f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, screenId)).orderBy(screenItems.position, screenItems.createdAt);
const latestPublishJob = async () =>
  (await f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
const steps = (html: string) => [...html.matchAll(/data-testid="etape-publication" data-etat="([a-z_]+)"/g)].map((m) => m[1]);
const counter = (html: string) => /data-testid="compteur-modifications"[^>]*>([^<]+)</.exec(html)?.[1];
const pubMessage = (html: string) => /data-testid="message-publication"[^>]*>([^<]+)</.exec(html)?.[1];
const playlistWidgets = async (screenId: string) => {
  const [s] = await f.handle.db.select().from(screens).where(eq(screens.id, screenId));
  return [...mock.state.widgets.values()]
    .filter((w) => w.playlistId === s!.xiboPlaylistId)
    .sort((a, b) => Number(a.displayOrder) - Number(b.displayOrder));
};
const xiboMediaOf = async (mediaId: string) => (await f.handle.db.select().from(media).where(eq(media.id, mediaId)))[0]!.xiboMediaId!;
const playlistWrites = (since: number) =>
  mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));
/** Rien de technique visible par le commerçant. */
const JARGON = /xibo|widget|playlist|layout|display ?group|\/api\/|\b[45]\d\d\b|Internal Server Error|panne simulée/i;

async function publishNow(screenId: string) {
  const r = await act("publierEcran", { screenId });
  expect(r.status, r.message ?? "").toBe("ok");
  return runUntilDone((await latestPublishJob()).id);
}

describe("QA T08b — parcours complet contre le Xibo simulé", () => {
  it("ajout → réordonner → durée/période → Publier (double clic) → worker → 3 étapes → modifications → Annuler → republier sans écriture", async () => {
    let html = await page(ids.vitrine);
    expect(html).toContain("Rien ne passe encore sur cet écran.");
    expect(counter(html)).toBe("Aucune modification à publier");

    // 1. Ajout depuis la mini médiathèque.
    for (const id of [ids.promo, ids.film, ids.menu]) {
      expect((await act("ajouterMedia", { screenId: ids.vitrine, mediaId: id })).status).toBe("ok");
    }
    let items = await itemsOf(ids.vitrine);
    const [promo, film, menu] = items;
    // 2. Réordonner : Menu, Promo, Film.
    expect(await act("reordonnerElements", { screenId: ids.vitrine, itemIds: [menu!.id, promo!.id, film!.id] })).toMatchObject({ status: "ok" });
    // 3. Durée et période autour des changements d'heure.
    expect(
      await act("modifierElement", { itemId: promo!.id, duree: "12", debut: "2026-10-25T02:30", fin: "2027-03-28T03:00" }),
    ).toMatchObject({ status: "ok" });
    expect(await act("modifierElement", { itemId: film!.id, duree: "", debut: "", fin: "2026-12-31T23:59" })).toMatchObject({ status: "ok" });

    html = await page(ids.vitrine);
    expect(counter(html)).toBe("3 modifications pas encore publiées");
    expect(html).toContain("Période\u00a0: Du 25/10/2026 02:30 (heure d'été) au 28/03/2027 03:00");
    expect(html).toContain("Période\u00a0: Jusqu'au 31/12/2026 23:59");
    expect(html.indexOf("Menu du midi</h3>")).toBeLessThan(html.indexOf("Promo croissant</h3>"));
    expect(html.indexOf("Promo croissant</h3>")).toBeLessThan(html.indexOf("Film happy hour</h3>"));

    // 4. Publier, double clic : une seule tâche, jamais « publié » avant le worker.
    expect(await act("publierEcran", { screenId: ids.vitrine })).toEqual({ status: "ok", message: PUBLISH_REQUESTED });
    expect(await act("publierEcran", { screenId: ids.vitrine })).toEqual({ status: "ok", message: PUBLISH_ALREADY });
    expect(await f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"))).toHaveLength(1);
    html = await page(ids.vitrine);
    expect(pubMessage(html)).toBe("Publication en cours…");
    expect(html).not.toContain("Publié");
    expect(counter(html)).toBe("3 modifications pas encore publiées");

    // 5. Worker.
    const done = await runUntilDone((await latestPublishJob()).id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    html = await page(ids.vitrine);
    expect(steps(html)).toEqual(["done", "done", "done"]);
    expect(pubMessage(html)).toBe("Publié\u00a0: l'affichage est confirmé par une capture de l'écran.");
    expect(counter(html)).toBe("Aucune modification à publier");
    expect(html).toMatch(/<img src="[^"]+" alt="Dernière capture de l'écran Vitrine"/);
    expect(html).not.toMatch(JARGON);

    // Ce que le Xibo simulé a reçu : ordre, durées, période en heure de Paris.
    const widgets = await playlistWidgets(ids.vitrine);
    expect(widgets.map((w) => w.mediaIds.map(Number))).toEqual([[await xiboMediaOf(ids.menu)], [await xiboMediaOf(ids.promo)], [await xiboMediaOf(ids.film)]]);
    expect(widgets[1]).toMatchObject({ duration: 12, useDuration: 1, fromDt: "2026-10-25 02:30:00", toDt: "2027-03-28 03:00:00" });
    expect(widgets[0]).toMatchObject({ duration: 10, fromDt: null, toDt: null });
    expect(widgets[2]).toMatchObject({ toDt: "2026-12-31 23:59:00" });
    const published = (await itemsOf(ids.vitrine)).map((i) => ({ id: i.id, mediaId: i.mediaId, d: i.durationSeconds, from: i.fromAt?.toISOString(), to: i.toAt?.toISOString() }));

    // 6. Toutes sortes de modifications, puis Annuler.
    expect((await act("retirerElement", { itemId: film!.id })).status).toBe("ok");
    expect((await act("modifierElement", { itemId: menu!.id, duree: "99", debut: "2026-03-29T03:00", fin: "" })).status).toBe("ok");
    expect((await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo })).status).toBe("ok");
    items = await itemsOf(ids.vitrine);
    expect(await act("reordonnerElements", { screenId: ids.vitrine, itemIds: items.map((i) => i.id).reverse() })).toMatchObject({ status: "ok" });
    html = await page(ids.vitrine);
    expect(counter(html)).toMatch(/^\d+ modifications pas encore publiées$/);

    expect(await act("annulerModifications", { screenId: ids.vitrine })).toEqual({ status: "ok", message: DISCARDED });
    html = await page(ids.vitrine);
    expect(counter(html)).toBe("Aucune modification à publier");
    expect((await itemsOf(ids.vitrine)).map((i) => ({ id: i.id, mediaId: i.mediaId, d: i.durationSeconds, from: i.fromAt?.toISOString(), to: i.toAt?.toISOString() }))).toEqual(
      published,
    );

    // 7. Republier : aucune écriture dans la playlist ; 3 étapes refaites.
    const since = mock.requests().length;
    const again = await publishNow(ids.vitrine);
    expect(again.status, again.error ?? "").toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
    expect(steps(await page(ids.vitrine))).toEqual(["done", "done", "done"]);
  });

  it("Annuler pendant une publication en cours : rien de cassé, le compteur dit la vérité, une nouvelle publication remet l'écran d'accord avec la liste", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo });
    expect((await publishNow(ids.vitrine)).status).toBe("succeeded");
    // Nouvelle modification puis publication ; Annuler pendant que le worker travaille.
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.film });
    expect((await act("publierEcran", { screenId: ids.vitrine })).status).toBe("ok");
    mock.control({ type: "http", path: "/api/display", method: "GET", delayMs: 400, times: 1 });
    const before = mock.requests().filter((r) => r.path === "/api/display").length;
    const running = runUntilDone((await latestPublishJob()).id);
    // Attendre que le worker ait envoyé la playlist et lise l'écran.
    for (let i = 0; i < 200 && mock.requests().filter((r) => r.path === "/api/display").length === before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const discard = await act("annulerModifications", { screenId: ids.vitrine });
    expect(discard.status).toBe("ok");
    const finished = await running;
    expect(finished.status, finished.error ?? "").toBe("succeeded");

    // État final cohérent : liste = Promo seul ; Xibo a Promo + Film (publication en cours) ; le compteur le dit.
    const list = await itemsOf(ids.vitrine);
    expect(list.map((i) => i.mediaId)).toEqual([ids.promo]);
    const html = await page(ids.vitrine);
    expect(counter(html)).not.toBe("Aucune modification à publier");
    expect(html).not.toMatch(JARGON);
    // Republier : Xibo revient à la liste.
    expect((await publishNow(ids.vitrine)).status).toBe("succeeded");
    expect((await playlistWidgets(ids.vitrine)).map((w) => w.mediaIds.map(Number))).toEqual([[await xiboMediaOf(ids.promo)]]);
    expect(counter(await page(ids.vitrine))).toBe("Aucune modification à publier");
  });

  it("écran hors ligne : étape « en attente », jamais en échec, rafraîchissement actif ; reprend tout seul à la reconnexion", async () => {
    await act("ajouterMedia", { screenId: ids.terrasse, mediaId: ids.menu });
    const r = await act("publierEcran", { screenId: ids.terrasse });
    expect(r).toEqual({ status: "ok", message: PUBLISH_REQUESTED });
    const waiting = await runUntilDone((await latestPublishJob()).id);
    expect(waiting.status).toBe("waiting");
    let html = await page(ids.terrasse);
    expect(steps(html)).toEqual(["done", "waiting", "todo"]);
    expect(html).toContain("En attente\u00a0: écran éteint ou hors ligne");
    expect(pubMessage(html)).toBe("L'écran est hors ligne\u00a0: la publication reprendra toute seule dès qu'il se reconnecte.");
    expect(html).not.toContain("Échec");
    // L'écran revient.
    mock.control({ type: "displayOnline", displayId: 2 });
    offset = deps.config.waitingRecheckMs + 1000;
    expect(await runNextJob(deps, JOB_HANDLERS)).toBeTruthy();
    const done = await runUntilDone(waiting.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    html = await page(ids.terrasse);
    expect(steps(html)).toEqual(["done", "done", "done"]);
    mock.control({ type: "displayOffline", displayId: 2 });
  });

  it("Xibo répond 500 sur la playlist à chaque essai : échec lisible, sans jargon, le compteur reste > 0 (pas de faux « publié »)", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu });
    mock.control({ type: "http", path: "/api/playlist*", status: 500, times: 100 });
    const failed = await publishNow(ids.vitrine);
    expect(failed.status).toBe("failed");
    const html = await page(ids.vitrine);
    expect(steps(html)[0]).toBe("failed");
    expect(pubMessage(html)).toContain("n'a pas pu être envoyé");
    expect(counter(html)).toBe("1 modification pas encore publiée");
    expect(html).not.toMatch(JARGON);
    // Xibo revient : republier fonctionne.
    mock.clearFaults();
    expect((await publishNow(ids.vitrine)).status).toBe("succeeded");
    expect(counter(await page(ids.vitrine))).toBe("Aucune modification à publier");
  });

  it("Xibo lent (délai > délai d'attente) une fois, puis token expiré : la publication aboutit quand même", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo });
    mock.control({ type: "http", path: "/api/playlist", method: "GET", delayMs: 2500, times: 1 });
    mock.control({ type: "expireTokens" });
    const done = await publishNow(ids.vitrine);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(steps(await page(ids.vitrine))).toEqual(["done", "done", "done"]);
  });

  it("écran qui reste « en téléchargement » : échec après délai, message clair, jamais « publié »", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.film });
    mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
    const done = await publishNow(ids.vitrine);
    expect(done.status).toBe("failed");
    const html = await page(ids.vitrine);
    expect(steps(html)).toEqual(["done", "failed", "todo"]);
    expect(pubMessage(html)).toContain("l'écran ne l'a pas téléchargé à temps");
    expect(html).not.toMatch(JARGON);
  });
});
