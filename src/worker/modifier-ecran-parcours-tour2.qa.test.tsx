// QA T08b (tour 2) : parcours contre le Xibo simulé et le vrai worker, pour
// les corrections du tour 2 — saisie refusée puis corrigée jusqu'à la
// publication (Xibo reçoit la valeur corrigée, jamais la refusée) ;
// confirmation d'« Annuler » pendant une publication en cours (texte
// d'avertissement) puis en attente de l'écran hors ligne (texte « exactement »,
// qui doit rester vrai : à la reconnexion, l'écran reçoit la liste remise).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { isValidElement, type ReactElement } from "react";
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
import { DISCARDED, EDITOR_IDLE, type EditorActionState } from "@/app/(client)/ecrans/[id]/editor-state";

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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-parcours-t08b-tour2-"));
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
const counter = (html: string) => /data-testid="compteur-modifications"[^>]*>([^<]+)</.exec(html)?.[1];
const playlistWidgets = async (screenId: string) => {
  const [s] = await f.handle.db.select().from(screens).where(eq(screens.id, screenId));
  return [...mock.state.widgets.values()]
    .filter((w) => w.playlistId === s!.xiboPlaylistId)
    .sort((a, b) => Number(a.displayOrder) - Number(b.displayOrder));
};
const xiboMediaOf = async (mediaId: string) => (await f.handle.db.select().from(media).where(eq(media.id, mediaId)))[0]!.xiboMediaId!;
/** Rien de technique visible par le commerçant. */
const JARGON = /xibo|widget|playlist|layout|display ?group|\/api\/|\b[45]\d\d\b|Internal Server Error|panne simulée/i;

async function publishNow(screenId: string) {
  const r = await act("publierEcran", { screenId });
  expect(r.status, r.message ?? "").toBe("ok");
  return runUntilDone((await latestPublishJob()).id);
}


async function publishBarProps(id: string): Promise<Record<string, unknown> | null> {
  const { default: Page } = await import("@/app/(client)/ecrans/[id]/page");
  const { PublishBar } = await import("@/app/(client)/ecrans/[id]/editor");
  const find = (node: unknown): Record<string, unknown> | null => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    }
    if (!isValidElement(node)) return null;
    const props = node.props as Record<string, unknown>;
    return node.type === PublishBar ? props : find(props.children);
  };
  return find(await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never));
}

describe("QA T08b tour 2 — parcours contre le Xibo simulé", () => {
  it("saisie refusée (heure sautée, année 0026, 2038) puis corrigée → publiée : Xibo reçoit la valeur corrigée", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo });
    const [promo] = await itemsOf(ids.vitrine);
    for (const [debut, fin, attendu] of [
      ["2026-03-29T02:30", "", "pour le début de la période"],
      ["", "2026-03-29T02:00:00", "pour la fin de la période"],
      ["0026-04-01T10:00", "", "n'est pas valide"],
      ["", "2038-02-01T10:00", "31 décembre 2037"],
    ] as const) {
      const r = await act("modifierElement", { itemId: promo!.id, duree: "20", debut, fin });
      expect(r.status).toBe("error");
      expect(r.message).toContain(attendu);
      expect(r.message).not.toMatch(JARGON);
    }
    expect(await act("modifierElement", { itemId: promo!.id, duree: "20", debut: "2026-03-29T03:00:00", fin: "2037-12-31T23:59" })).toMatchObject({ status: "ok" });
    const done = await publishNow(ids.vitrine);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const [w] = await playlistWidgets(ids.vitrine);
    expect(w).toMatchObject({ duration: 20, fromDt: "2026-03-29 03:00:00", toDt: "2037-12-31 23:59:00" });
    expect(counter(await page(ids.vitrine))).toBe("Aucune modification à publier");
  });

  it("publication demandée puis en cours : la barre reçoit `publishing` vrai ; terminée : faux", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo });
    expect((await act("publierEcran", { screenId: ids.vitrine })).status).toBe("ok");
    // T08c : demandée mais pas encore prise par le worker → pas d'avertissement « peut quand même recevoir ».
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: false, pendingChanges: 1 });
    // Pendant que le worker lit l'écran (délai simulé).
    mock.control({ type: "http", path: "/api/display", method: "GET", delayMs: 300, times: 1 });
    const before = mock.requests().filter((r) => r.path === "/api/display").length;
    const running = runUntilDone((await latestPublishJob()).id);
    for (let i = 0; i < 200 && mock.requests().filter((r) => r.path === "/api/display").length === before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: true });
    expect((await running).status).toBe("succeeded");
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: false, pendingChanges: 0 });
  });

  it("écran hors ligne (publication en attente) : modifications puis Annuler (« exactement ») → la liste revient au contenu envoyé ; à la reconnexion l'écran reçoit exactement ce contenu", async () => {
    await act("ajouterMedia", { screenId: ids.terrasse, mediaId: ids.menu });
    const r = await act("publierEcran", { screenId: ids.terrasse });
    expect(r.status).toBe("ok");
    const waiting = await runUntilDone((await latestPublishJob()).id);
    expect(waiting.status).toBe("waiting");
    expect(await publishBarProps(ids.terrasse)).toMatchObject({ publishing: false, pendingChanges: 0 });
    const sent = (await itemsOf(ids.terrasse)).map((i) => ({ id: i.id, mediaId: i.mediaId, d: i.durationSeconds }));

    // Modifications pendant l'attente, puis Annuler (texte « exactement » : publishing faux).
    await act("ajouterMedia", { screenId: ids.terrasse, mediaId: ids.film });
    const [menu] = await itemsOf(ids.terrasse);
    expect((await act("modifierElement", { itemId: menu!.id, duree: "33", debut: "", fin: "" })).status).toBe("ok");
    expect(await publishBarProps(ids.terrasse)).toMatchObject({ publishing: false, pendingChanges: 2 });
    expect(await act("annulerModifications", { screenId: ids.terrasse })).toEqual({ status: "ok", message: DISCARDED });
    expect((await itemsOf(ids.terrasse)).map((i) => ({ id: i.id, mediaId: i.mediaId, d: i.durationSeconds }))).toEqual(sent);

    // L'écran revient : la tâche reprend et l'écran reçoit exactement la liste remise.
    mock.control({ type: "displayOnline", displayId: 2 });
    offset = deps.config.waitingRecheckMs + 1000;
    expect(await runNextJob(deps, JOB_HANDLERS)).toBeTruthy();
    const done = await runUntilDone(waiting.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    const widgets = await playlistWidgets(ids.terrasse);
    expect(widgets.map((w) => w.mediaIds.map(Number))).toEqual([[await xiboMediaOf(ids.menu)]]);
    expect(widgets[0]).toMatchObject({ duration: 10 });
    expect(counter(await page(ids.terrasse))).toBe("Aucune modification à publier");
    mock.control({ type: "displayOffline", displayId: 2 });
  });

  it("Annuler pendant une publication en cours puis republier : l'écran finit avec la liste remise (le texte d'avertissement dit vrai)", async () => {
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.promo });
    expect((await publishNow(ids.vitrine)).status).toBe("succeeded");
    await act("ajouterMedia", { screenId: ids.vitrine, mediaId: ids.film });
    expect((await act("publierEcran", { screenId: ids.vitrine })).status).toBe("ok");
    // T08c : pas encore prise par le worker → texte « exactement » (Annuler serait sans risque).
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: false });
    mock.control({ type: "http", path: "/api/display", method: "GET", delayMs: 300, times: 1 });
    const before = mock.requests().filter((r) => r.path === "/api/display").length;
    const running = runUntilDone((await latestPublishJob()).id);
    for (let i = 0; i < 200 && mock.requests().filter((r) => r.path === "/api/display").length === before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // Partie : l'avertissement « peut quand même recevoir » s'affiche.
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: true });
    expect((await act("annulerModifications", { screenId: ids.vitrine })).status).toBe("ok");
    expect((await running).status).toBe("succeeded");
    // « l'écran peut quand même recevoir vos modifications » : c'est le cas…
    expect((await playlistWidgets(ids.vitrine)).length).toBe(2);
    // … et le compteur invite à republier.
    expect(counter(await page(ids.vitrine))).not.toBe("Aucune modification à publier");
    expect((await publishNow(ids.vitrine)).status).toBe("succeeded");
    expect((await playlistWidgets(ids.vitrine)).map((w) => w.mediaIds.map(Number))).toEqual([[await xiboMediaOf(ids.promo)]]);
  });
});
