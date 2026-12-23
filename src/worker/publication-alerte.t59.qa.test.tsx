// QA T59 : pour chaque façon dont une publication s'arrête pour de bon, la
// vraie page de l'écran (français et anglais) ne dit « l'équipe Tevee est
// prévenue » que si une alerte est ouverte en base pour cette publication ;
// puis « Réessayer ». Vrai worker, base PGlite, Xibo simulé. Seules la session
// et la navigation de Next sont simulées. Aucune date fixe.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown, session: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/ecrans",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
vi.mock("@/server/auth/next", async (importOriginal) => {
  const session = async () => state.session;
  return {
    ...(await importOriginal<typeof import("@/server/auth/next")>()),
    getCurrentSession: session,
    requireSession: session,
    requireClientSpace: session,
  };
});

const MIN = 60_000;
const RECHECK = 10_000;
const INTERRUPTED = {
  fr: "La publication a été interrompue par une intervention de l'équipe Tevee. Vous pouvez réessayer avec « Publier sur l'écran ».",
  en: "Publishing was interrupted by a change the Tevee team made. You can try again with “Publish to screen”.",
};
const NOTIFIED = { fr: /l'équipe Tevee est prévenue/i, en: /the Tevee team has been notified/i };
const JARGON = /xibo|widget|playlist|layout|\/api\/|\bhttp\b|\b[45]\d\d\b|désactivé|deactivated|attribution/i;

let b: Bench;
let data: DataAccess;
let offset = 0;
const db = () => b.handle.db;
const advance = (ms: number) => b.shift((offset += ms));
const storage = () => ({ data, storageDir: b.deps.config.storageDir });

beforeEach(async () => {
  offset = 0;
  b = await createBench({
    jobRetryBaseMs: 0,
    publishPollMs: 1,
    publishInlineWaitMs: 3,
    publishRecheckMs: RECHECK,
    publishDownloadTimeoutMs: 15 * MIN,
    screenshotWaitMs: 200,
    offlineAfterMinutes: 24 * 60,
  });
  state.handle = b.handle;
  data = createDataAccess(db());
  await db().update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage());
  await runDue();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runDue(handlers: JobHandlers = JOB_HANDLERS) {
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, handlers))) return;
  throw new Error("La file de tâches ne se vide pas.");
}
const setActive = (active: boolean) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now: b.deps.now() });
const job = async (id: string) => (await db().select().from(jobs).where(eq(jobs.id, id)))[0]!;
const openAlerts = async (id: string) =>
  (await db().select().from(alerts).where(eq(alerts.targetId, id))).filter((a) => a.resolvedAt === null);
const hold = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 2, hold: true });
const release = () => b.mock.control({ type: "mediaInventoryStatus", displayId: 1, status: 1, hold: false });

async function makeImage(name: string) {
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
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
  const [row] = await db()
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}
/** Une image dans la liste de l'écran, « Publier » demandé, rien d'exécuté. */
async function ask(name = "Ardoise") {
  const image = await makeImage(name);
  await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: image.id }, data);
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  return { image, jobId: j.id };
}

const visible = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/[^\S\u00a0]+/g, " ");
async function screenPage(locale: "fr" | "en" = "fr", ctx: AccessContext = b.ctx.a, clientId = b.ids.A) {
  state.session = {
    sessionId: "qa",
    user: { id: ctx.userId, email: "qa@example.com", name: "QA", role: ctx.role, locale },
    ctx,
    client: { id: clientId, name: "Espace" },
    actingAs: false,
  };
  const Page = (await import("@/app/(client)/ecrans/[id]/page")).default;
  const props = { params: Promise.resolve({ id: b.ids.screen1 }), searchParams: Promise.resolve({}) };
  return visible(renderToStaticMarkup((await Page(props as never)) as ReactElement));
}

/** La règle du ticket, lue sur la vraie page dans les deux langues. */
async function expectHonest(jobId: string, expected: "alerte" | "interrompue" | "refus expliqué") {
  expect((await job(jobId)).status).toBe("failed");
  const alerted = (await openAlerts(jobId)).length;
  expect(alerted, "alertes ouvertes pour cette publication").toBe(expected === "interrompue" ? 0 : 1);
  // T75b : « prévenue » seulement une fois l'e-mail de cette alerte parti.
  for (const locale of ["fr", "en"] as const) expect(await screenPage(locale)).not.toMatch(NOTIFIED[locale]);
  await db().update(alerts).set({ notifiedAt: b.deps.now() }).where(eq(alerts.targetId, jobId));
  for (const locale of ["fr", "en"] as const) {
    const page = await screenPage(locale);
    expect(NOTIFIED[locale].test(page), `« prévenue » affiché (${locale})`).toBe(expected === "alerte");
    expect(page.includes(INTERRUPTED[locale]), `« interrompue » affiché (${locale})`).toBe(expected === "interrompue");
  }
  const shown = await getPublicationState(b.ctx.a, b.ids.screen1, data);
  expect(shown).toMatchObject({ status: "failed", canRetry: true, jobId });
  expect(shown.message).not.toMatch(JARGON);
}
async function expectPublishedAfterRetry(failedJobId: string) {
  release();
  b.mock.clearFaults();
  const { job: next } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  b.deps.config.publishInlineWaitMs = 2_000;
  b.deps.config.publishPollMs = 20;
  await runDue();
  expect((await job(next.id)).status).toBe("succeeded");
  const page = await screenPage();
  expect(page).toContain("Publié\u00a0: l'affichage est confirmé");
  expect(page).not.toMatch(NOTIFIED.fr);
  expect(page).not.toContain(INTERRUPTED.fr);
  expect(await openAlerts(failedJobId)).toEqual([]);
}

/** Chaque échec définitif : renvoie la tâche arrêtée. */
const REAL_FAILURES: [string, () => Promise<string>][] = [
  [
    "serveur des écrans en erreur 500 à chaque essai",
    async () => {
      const { jobId } = await ask();
      b.mock.control({ type: "http", path: "/api/*", status: 500 });
      await runDue();
      return jobId;
    },
  ],
  [
    "refus net du serveur des écrans (sans nouvel essai)",
    async () => {
      const { jobId } = await ask();
      b.mock.control({ type: "http", path: "/api/playlist", status: 422 });
      await runDue();
      return jobId;
    },
  ],
  [
    "téléchargement jamais fini",
    async () => {
      hold();
      const { jobId } = await ask();
      for (let i = 0; i < 3; i++) {
        await runDue();
        advance(16 * MIN);
      }
      await runDue();
      return jobId;
    },
  ],
  [
    "capture impossible",
    async () => {
      b.deps.config.publishInlineWaitMs = 2_000;
      b.deps.config.publishPollMs = 20;
      const { jobId } = await ask();
      b.mock.control({ type: "http", path: "/api/display/requestscreenshot/*", status: 500 });
      await runDue();
      return jobId;
    },
  ],
  [
    "erreur interne de l'application",
    async () => {
      const { jobId } = await ask();
      await runDue({
        ...JOB_HANDLERS,
        publish: {
          run: async () => {
            throw new TypeError("bug");
          },
        },
      });
      return jobId;
    },
  ],
  [
    "worker coupé trop souvent",
    async () => {
      const { jobId } = await ask();
      await db().update(jobs).set({ attempts: b.deps.config.jobMaxAttempts }).where(eq(jobs.id, jobId));
      await runDue();
      return jobId;
    },
  ],
];

describe("QA T59 : vraie panne → alerte ouverte, et la page le dit", () => {
  it.each(REAL_FAILURES)("%s ; puis « Réessayer » publie et ferme l'alerte", async (_case, fail) => {
    const jobId = await fail();
    await expectHonest(jobId, "alerte");
    await expectPublishedAfterRetry(jobId);
  });

  it("visuel refusé (pas prêt) : la raison est dite, sans « prévenue »", async () => {
    const { image, jobId } = await ask("Menu");
    await db().update(media).set({ xiboMediaId: null }).where(eq(media.id, image.id));
    await runDue();
    await expectHonest(jobId, "refus expliqué");
    expect(await screenPage()).toContain("Menu");
  });
});

/** Arrêts voulus par l'équipe Tevee, à différents moments. */
const prepareAgain = () => assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage());
const STOPS: [string, () => Promise<string>][] = [
  [
    "client désactivé pendant le téléchargement",
    async () => {
      hold();
      const { jobId } = await ask();
      await runDue();
      expect((await job(jobId)).status).toBe("waiting");
      await setActive(false);
      advance(RECHECK);
      await runDue();
      await setActive(true);
      await runDue();
      return jobId;
    },
  ],
  [
    "écran préparé de nouveau avant le départ de la publication",
    async () => {
      const { jobId } = await ask();
      await prepareAgain();
      await runDue();
      return jobId;
    },
  ],
  [
    "écran préparé de nouveau entre deux essais, après une première erreur 500",
    async () => {
      const { jobId } = await ask();
      b.mock.control({ type: "http", path: "/api/*", status: 500 });
      await runNextJob(b.deps, JOB_HANDLERS);
      expect(await job(jobId)).toMatchObject({ status: "pending", attempts: 1 });
      b.mock.clearFaults();
      await prepareAgain();
      await runDue();
      return jobId;
    },
  ],
  [
    "écran hors ligne, préparé de nouveau pendant l'attente",
    async () => {
      b.mock.control({ type: "displayOffline", displayId: 1 });
      const { jobId } = await ask();
      await runDue();
      expect((await job(jobId)).status).toBe("waiting");
      await prepareAgain();
      await runDue();
      b.mock.control({ type: "displayOnline", displayId: 1 });
      return jobId;
    },
  ],
];

describe("QA T59 : arrêt par l'équipe Tevee → aucune alerte, et la page n'en promet pas", () => {
  it.each(STOPS)("%s ; puis « Réessayer » publie", async (_case, stop) => {
    const jobId = await stop();
    await expectHonest(jobId, "interrompue");
    await expectPublishedAfterRetry(jobId);
  });

  it("« Réessayer » après un arrêt, et cette fois une vraie panne → alerte et « prévenue »", async () => {
    const [, stop] = STOPS[0]!;
    await expectHonest(await stop(), "interrompue");
    release();
    b.mock.control({ type: "http", path: "/api/*", status: 500 });
    const { job: next } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await runDue();
    await expectHonest(next.id, "alerte");
  });

  it("panne avec alerte, « Réessayer », puis arrêt par l'équipe → le nouvel état ne reprend pas l'ancienne promesse", async () => {
    const [, fail] = REAL_FAILURES[0]!;
    await expectHonest(await fail(), "alerte");
    b.mock.clearFaults();
    const { job: next } = await requestPublish(b.ctx.a, b.ids.screen1, data);
    await prepareAgain();
    await runDue();
    await expectHonest(next.id, "interrompue");
  });

  it("écran donné à un autre client pendant l'attente : ni l'ancien ni le nouveau client ne voient la publication arrêtée", async () => {
    hold();
    const { jobId } = await ask();
    await runDue();
    await unassignScreen(b.ctx.admin, b.ids.screen1, storage());
    await runDue();
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", storage());
    await runDue();
    expect((await job(jobId)).status).toBe("failed");
    expect(await openAlerts(jobId)).toEqual([]);
    await expect(screenPage("fr", b.ctx.a)).rejects.toThrow("404");
    await expect(getPublicationState(b.ctx.a, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
    expect(await screenPage("fr", b.ctx.b, b.ids.B)).not.toContain(INTERRUPTED.fr);
    expect((await getPublicationState(b.ctx.b, b.ids.screen1, data)).status).toBe("none");
  });
});
