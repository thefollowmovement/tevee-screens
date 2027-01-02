// QA T42 : alertes « tâche en échec » de bout en bout contre le Xibo simulé.
// Chaque type de tâche échoue vraiment (500, jeton refusé, délai, connexion
// coupée, erreur interne), puis : alerte en base, pages de l'équipe Tevee en
// français et en anglais, e-mail, pages du commerçant (jamais le détail).
// Puis alertes d'avant T42 (texte piégé, dédoublonnage, fermeture) et heure
// répétée d'octobre. Adresses example.com, faux transport d'e-mail.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq, ne } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { startMockXibo, type MockControlCommand, type MockXibo } from "../../mock-xibo/server";
import { nextId } from "../../mock-xibo/state";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { JOB_FAILED_ALERT, jobTypeLabel, SCREEN_OFFLINE_ALERT, teamAlertMessage } from "@/server/alerts/types";
import { loadAdminAlerts, loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createCampaign } from "@/server/campaigns/service";
import {
  alerts, campaigns, campaignXiboEvents, expressBroadcasts, JOB_TYPES, jobs, media, screenItems, screens, sessions, users, type JobType,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { mediaFilePath } from "@/server/media/paths";
import { requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { requestScreenshotOnce } from "@/server/screens/screenshot";
import { resolveInStorage } from "@/server/storage";
import { createXiboClient } from "@/server/xibo";
import { refreshScreenAlerts } from "./alerts";
import { DEFAULT_WORKER_CONFIG } from "./config";
import type { WorkerDeps } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { raiseAdminAlert } from "./jobs/screen-guard";
import { createAlertNotifier, type AlertMail } from "./notify";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const INTERNAL_NAME = new RegExp(`(?<![\\w-])(?:${JOB_TYPES.join("|")})(?![\\w-])`);
/** En anglais, « sync » ou « publish » sont aussi des mots ordinaires (« last sync ») : nom à soulignement, entre guillemets ou après « Task ». */
const INTERNAL_NAME_EN = new RegExp(`\\b\\w+_(?:screen|media|campaign|express)\\b|(?:[“«"]\\s?|Task )(?:${JOB_TYPES.join("|")})(?![\\w-])`);
const internalName = (locale: "fr" | "en") => (locale === "fr" ? INTERNAL_NAME : INTERNAL_NAME_EN);
/** Types dont l'échec face à Xibo ouvre une alerte (capture et « Revérifier » : affichés ailleurs). */
const ALERTED: JobType[] = ["prepare_screen", "upload_media", "delete_media", "publish", "sync_campaign", "sync_express", "sync"];
const TEAM_ONLY: JobType[] = ["prepare_screen", "sync", "reconcile"];
const LEAK = "SQLSTATE-42S02 fuite";

let f: AuthFixture;
let mock: MockXibo;
let deps: WorkerDeps;
let storageDir: string;
let admin: AccessContext;
let ctx: AccessContext;
let screenId: string;
/** Préparation réussie de l'écran : gardée entre deux tests. */
let preparedJobId: string;
const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

async function runAll(handlers: JobHandlers = JOB_HANDLERS) {
  for (let i = 0; i < 80; i++) if (!(await runNextJob(deps, handlers))) return;
}

async function addXiboMedia(name: string) {
  const s = mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${xiboMediaId}.bin`,
    fileName: name, fileSize: 10, duration: 10, retired: 0, folderId: 1, tags: null,
    contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const [m] = await f.handle.db
    .insert(media)
    .values({ clientId: f.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!.id;
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  mock = await startMockXibo({ port: 0, collectDelayMs: 10 });
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t42-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  const { db } = f.handle;
  deps = {
    db,
    xibo: createXiboClient({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs: 150 }),
    config: { ...DEFAULT_WORKER_CONFIG, storageDir, jobRetryBaseMs: 0, screenshotWaitMs: 100, screenshotPollMs: 10 },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  ctx = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
  const [s] = await db.insert(screens).values({ clientId: null, name: "Vitrine", xiboDisplayId: 1 }).returning();
  screenId = s!.id;
  await assignScreen(admin, screenId, f.ids.A, "Vitrine", { data: createDataAccess(db), storageDir });
  await runAll();
  const [prepared] = await db.select().from(jobs);
  expect(prepared).toMatchObject({ type: "prepare_screen", status: "succeeded" });
  preparedJobId = prepared!.id;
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
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(alerts);
  await db.delete(expressBroadcasts);
  await db.delete(campaignXiboEvents);
  await db.delete(campaigns);
  await db.delete(screenItems);
  await db.delete(jobs).where(ne(jobs.id, preparedJobId));
  await db.delete(media).where(eq(media.clientId, f.ids.A));
});

/** Une tâche de chaque type, en base comme le font les pages. */
async function askEverything() {
  const { db } = f.handle;
  const data = createDataAccess(db);
  const ready = await addXiboMedia("Photo 1");
  const [fresh] = await db
    .insert(media)
    .values({ clientId: f.ids.A, name: "Photo 2", type: "image", sizeBytes: 4, mimeType: "image/png" })
    .returning();
  const file = resolveInStorage(storageDir, mediaFilePath(fresh!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await data.jobs.create(ctx, { type: "upload_media", clientId: f.ids.A, payload: { mediaId: fresh!.id } });
  const doomed = await addXiboMedia("Photo 3");
  await db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, doomed));
  await data.jobs.create(ctx, { type: "delete_media", clientId: f.ids.A, payload: { mediaId: doomed } });
  await db.insert(screenItems).values({ screenId, mediaId: ready, position: 0 });
  await requestPublish(ctx, screenId, data);
  await createCampaign(
    ctx,
    { name: "Promo 1", frequency: "daily", allDay: true, startDate: "2026-01-01", endDate: null, mode: "replace", mediaIds: [ready], screenIds: [screenId] },
    { data },
  );
  await createExpressBroadcast(ctx, { mediaId: ready, screenIds: [screenId], endsAt: new Date(Date.now() + 2 * 3_600_000) }, { data });
  await requestScreenshotOnce(ctx, screenId, data);
  await db.insert(jobs).values([
    { type: "prepare_screen", clientId: f.ids.A, payload: { screenId }, createdByRole: "admin" },
    { type: "reconcile", clientId: f.ids.A, payload: { screenId }, createdByRole: "admin" },
    { type: "sync", clientId: null, payload: {}, createdByRole: "admin" },
  ]);
}

const openAlerts = () => f.handle.db.select().from(alerts).where(and(eq(alerts.type, JOB_FAILED_ALERT), eq(alerts.resolved, false)));
const jobTypesOf = (rows: { details: Record<string, unknown> }[]) => rows.map((r) => String(r.details.jobType)).sort();

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** Texte montré et attributs lus ; `technical: false` : sans la zone repliée « détail technique ». */
function shown(html: string, options: { technical?: boolean } = {}): string {
  const kept = options.technical === false ? html.replace(/<details[\s\S]*?<\/details>/g, " ") : html;
  const attributes = [...kept.matchAll(/ (?:aria-label|alt|title|placeholder)="([^"]*)"/g)].map((m) => m[1]!);
  return decode([kept.replace(/<[^>]*>/g, " "), ...attributes].join(" ")).replace(/\s+/g, " ");
}
type Page = (props: never) => Promise<ReactElement>;
const render = async (Page: Page, params: Record<string, string> = {}) =>
  renderToStaticMarkup(await Page({ params: Promise.resolve(params), searchParams: Promise.resolve({}) } as never));

/** Pages de l'équipe Tevee qui parlent des alertes (le journal d'audit montre exprès ses données brutes : hors de T42). */
async function adminPages(locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
  return {
    dashboard: await render((await import("@/app/admin/page")).default as never),
    client: await render((await import("@/app/admin/clients/[id]/page")).default as never, { id: f.ids.A }),
    screen: await render((await import("@/app/admin/ecrans/[id]/page")).default as never, { id: screenId }),
    drifts: await render((await import("@/app/admin/ecarts/page")).default as never),
  };
}

async function merchantPages(locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
  state.headers = await f.login("a");
  return [
    await render((await import("@/app/(client)/alertes/page")).default as never),
    await render((await import("@/app/(client)/ecrans/page")).default as never),
  ].join("\n");
}

async function sendMail(): Promise<AlertMail> {
  const sent: AlertMail[] = [];
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtps://alertes%40example.com:mot-de-passe-factice@smtp.example.com:465",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee-screens@example.com",
  });
  const notifier = createAlertNotifier({ config, mailer: { send: async (mail) => void sent.push(mail) } });
  expect((await notifier.run(deps)).sent).toBeGreaterThan(0);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

/** Contrôles communs : pages de l'équipe Tevee (fr, en), e-mail, pages du commerçant (fr, en). */
async function checkEverywhere(types: JobType[]) {
  const rows = await openAlerts();
  expect(jobTypesOf(rows)).toEqual([...types].sort());
  for (const locale of ["fr", "en"] as const) {
    const pages = await adminPages(locale);
    for (const [name, html] of Object.entries(pages)) {
      expect(shown(html, { technical: false }), `${locale} ${name}`).not.toMatch(internalName(locale));
    }
    const visible = shown(pages.dashboard, { technical: false });
    const messages = [...pages.dashboard.matchAll(/data-testid="detail-technique"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => decode(m[1]!)).filter((m) => m.startsWith("[tâche "));
    expect(messages).toHaveLength(types.length);
    for (const row of rows) {
      const type = row.details.jobType as JobType;
      const label = jobTypeLabel(type, locale);
      expect(visible).toContain(locale === "fr" ? `Tâche « ${label} » ${row.targetId}` : `Task “${label}” ${row.targetId}`);
      const message = messages.find((m) => m.includes(row.targetId!))!;
      expect(message).toBe(teamAlertMessage(row.message));
      // Première phrase (avant le détail technique) : nom lisible, pas de nom interne.
      const first = message.slice(0, message.indexOf("\u00a0: "));
      expect(first).toContain(`Tâche « ${jobTypeLabel(type)} » en échec`);
      expect(first).not.toMatch(INTERNAL_NAME);
      expect(first).not.toContain("worker");
    }
  }
  const mail = await sendMail();
  expect(mail.subject).not.toMatch(INTERNAL_NAME);
  for (const line of mail.text.split("\n").filter((l) => l.startsWith("  [tâche"))) {
    expect(line.slice(0, line.indexOf("\u00a0: "))).not.toMatch(INTERNAL_NAME);
  }
  for (const type of types) expect(mail.text).toContain(`] Tâche « ${jobTypeLabel(type)} » en échec`);

  for (const locale of ["fr", "en"] as const) {
    const html = await merchantPages(locale);
    for (const secret of [LEAK, "Xibo", "[tâche", "/api/", "jobType", ...types.map((t) => `« ${jobTypeLabel(t)} »`), ...rows.map((r) => r.targetId!)]) {
      expect(html, `${locale} : ${secret}`).not.toContain(secret);
    }
    expect(shown(html)).not.toMatch(internalName(locale));
  }
  // Données rendues au commerçant : ni message, ni alertes réservées, ni rien pour le client d'à côté.
  const data = createDataAccess(f.handle.db);
  const mine = await loadClientAlerts(ctx, new Date(), { data, emailConfigured: false });
  expect(mine.open).toHaveLength(types.filter((t) => !TEAM_ONLY.includes(t)).length);
  for (const view of mine.open) expect(Object.keys(view)).not.toEqual(expect.arrayContaining(["message"]));
  const other = await loadClientAlerts({ userId: f.ids.userB, role: "client", clientId: f.ids.B }, new Date(), { data, emailConfigured: false });
  expect([...other.open, ...other.recent]).toEqual([]);
  await expect(loadAdminAlerts(ctx, { data })).rejects.toThrow();
}

const PANNES: [string, MockControlCommand][] = [
  ["erreur 500", { type: "http", path: "/api/*", status: 500, contentType: "application/json", body: JSON.stringify({ error: { message: LEAK } }) }],
  ["jeton refusé 401", { type: "http", path: "/api/*", status: 401, contentType: "application/json", body: JSON.stringify({ message: LEAK }) }],
  ["réponse trop lente", { type: "http", path: "/api/*", delayMs: 400 }],
  ["connexion coupée", { type: "http", path: "/api/*", network: true }],
];

describe("QA T42 — chaque type de tâche en échec, de bout en bout", () => {
  it.each(PANNES)("%s : nom lisible partout chez l'équipe Tevee, rien de technique chez le commerçant", async (_name, fault) => {
    await askEverything();
    mock.control(fault);
    await runAll();
    mock.clearFaults();
    await checkEverywhere(ALERTED);
  }, 60_000);

  it("erreur interne de chaque type (« Revérifier » compris, capture sans alerte) : « de l'application », jamais « du worker »", async () => {
    await askEverything();
    const broken = Object.fromEntries(
      JOB_TYPES.map((type) => [type, { verifyUncertain: async () => "retry" as const, run: async () => { throw new TypeError(`${LEAK} ${type}`); } }]),
    ) as JobHandlers;
    await runAll(broken);
    for (const row of await openAlerts()) {
      const type = row.details.jobType as JobType;
      expect(row.level).toBe("critical");
      expect(row.message).toMatch(new RegExp(`^\\[tâche ${row.targetId}\\] Tâche « ${jobTypeLabel(type)} » en échec sur une erreur interne de l'application\u00a0: .*${LEAK} ${type}`));
    }
    await checkEverywhere([...ALERTED, "reconcile"]);
  }, 60_000);

  it("alertes remises à l'ancien texte : pages et e-mail corrects, pas de doublon au nouvel échec, fermées à la réussite", async () => {
    const { db } = f.handle;
    await askEverything();
    const fault: MockControlCommand = { type: "http", path: "/api/*", status: 500 };
    mock.control(fault);
    await runAll();
    const before = await openAlerts();
    for (const row of before) {
      const type = row.details.jobType as JobType;
      const old = row.message.replace(`« ${jobTypeLabel(type)} »`, `« ${type} »`);
      expect(old).not.toBe(row.message);
      await db.update(alerts).set({ message: old }).where(eq(alerts.id, row.id));
      expect(teamAlertMessage(old)).toBe(row.message);
    }
    await checkEverywhere(ALERTED);

    // Les mêmes tâches échouent encore : aucune deuxième alerte, l'ancien texte reste en base.
    const restart = () =>
      db.update(jobs).set({ status: "pending", attempts: 0, runAfter: null, finishedAt: null, resultUncertain: false }).where(and(ne(jobs.type, "screenshot"), eq(jobs.status, "failed")));
    await restart();
    await runAll();
    const again = await openAlerts();
    expect(again.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort());
    expect(again.every((r) => INTERNAL_NAME.test(r.message))).toBe(true);

    // Xibo revient : une NOUVELLE tâche du même sujet ferme l'ancienne alerte.
    mock.clearFaults();
    const retried: JobType[] = ["prepare_screen", "publish", "sync_campaign", "delete_media"];
    const olds = await db.select().from(jobs);
    for (const old of olds.filter((j) => j.status === "failed" && retried.includes(j.type))) {
      await db.insert(jobs).values({ type: old.type, clientId: old.clientId, payload: old.payload, createdByRole: old.createdByRole });
    }
    await runAll();
    expect(jobTypesOf(await openAlerts())).toEqual(["sync", "sync_express", "upload_media"]);
    // « Mise à jour de l'état des écrans » n'a pas de sujet : seule la même tâche relancée la ferme.
    await db.update(jobs).set({ status: "pending", attempts: 0, runAfter: null }).where(eq(jobs.type, "sync"));
    await runAll();
    expect(jobTypesOf(await openAlerts())).toEqual(["sync_express", "upload_media"]);
  }, 60_000);
});

describe("QA T42 — anciennes alertes piégées", () => {
  const insert = (message: string, extra: Partial<typeof alerts.$inferInsert> = {}) =>
    f.handle.db.insert(alerts).values({ clientId: f.ids.A, type: JOB_FAILED_ALERT, message, ...extra });
  const messages = async (locale: "fr" | "en" = "fr") =>
    (await loadAdminAlerts(admin, { data: createDataAccess(f.handle.db), locale })).alerts;

  it.each([
    ["faux début juste après le vrai", "[tâche j1] Tâche « publish » en échec : [tâche j2] Tâche « sync » en échec sur une erreur interne du worker : x",
      "[tâche j1] Tâche « Publication d'un écran » en échec : [tâche j2] Tâche « sync » en échec sur une erreur interne du worker : x"],
    ["faux début sur la deuxième ligne", "Panne\n[tâche j1] Tâche « publish » en échec : x", "Panne\n[tâche j1] Tâche « publish » en échec : x"],
    ["texte actuel suivi d'un faux début", "[tâche j1] Tâche « Envoi d'un média » en échec : [tâche j1] Tâche « publish » en échec : x",
      "[tâche j1] Tâche « Envoi d'un média » en échec : [tâche j1] Tâche « publish » en échec : x"],
    ["motifs de remplacement et balises", "[tâche $1] Tâche « sync » en échec : $& $1 $$ <b>x</b>\n  fin", "[tâche $1] Tâche « Mise à jour de l'état des écrans » en échec : $& $1 $$ <b>x</b>\n  fin"],
    ["détail vide", "[tâche j1] Tâche « reconcile » en échec : ", "[tâche j1] Tâche « Vérification d'un écran » en échec : "],
    ["type retiré depuis", "[tâche j1] Tâche « purge » en échec : x", "[tâche j1] Tâche « purge » en échec : x"],
    ["nom hérité d'un objet", "[tâche j1] Tâche « constructor » en échec : x", "[tâche j1] Tâche « constructor » en échec : x"],
    ["début coupé", "[tâche j1] Tâche « publish » en éch", "[tâche j1] Tâche « publish » en éch"],
    ["message vide", "", ""],
  ])("%s : seul le vrai début change, deux passages donnent le même texte", async (_name, stored, expected) => {
    await insert(stored);
    for (const locale of ["fr", "en"] as const) expect((await messages(locale)).map((a) => a.message)).toEqual([expected]);
    expect(teamAlertMessage(expected)).toBe(expected);
    expect((await sendMail()).text).toContain(expected.replace(/\s+/g, " ").trim());
    expect((await f.handle.db.select().from(alerts))[0]!.message).toBe(stored);
  });

  it("alerte d'erreur interne d'avant T12 (autre type, sans cible) : lisible aussi", async () => {
    await insert("[tâche j1] Tâche « sync_express » en échec sur une erreur interne du worker : TypeError", { type: "job_internal_error", clientId: null });
    const [a] = await messages();
    expect(a).toMatchObject({
      target: null,
      message: "[tâche j1] Tâche « Lancement ou arrêt d'une diffusion express » en échec sur une erreur interne de l'application : TypeError",
    });
  });

  it("type absent, inconnu ou abîmé dans les détails : « Type inconnu » / « Unknown type », la page s'affiche", async () => {
    const values = [undefined, null, 42, "", "purge", "toString", "__proto__", ["publish"], { a: 1 }];
    for (const [i, jobType] of values.entries()) await insert("x", { targetType: "job", targetId: `j${i}`, details: { jobType } });
    const targets = async (locale: "fr" | "en") => (await messages(locale)).map((a) => a.target).sort();
    expect(await targets("fr")).toEqual(values.map((_, i) => `Tâche « Type inconnu » j${i}`));
    expect(await targets("en")).toEqual(values.map((_, i) => `Task “Unknown type” j${i}`));
    expect(shown((await adminPages("en")).dashboard, { technical: false })).not.toMatch(/purge|toString|__proto__/);
  });

  it("intervention à la main (seule alerte reconnue à son texte) : pas de doublon avec une alerte déjà en base, texte non touché", async () => {
    const run = { deps, job: { id: "j1" } } as Parameters<typeof raiseAdminAlert>[0];
    await raiseAdminAlert(run, "publish_manual", "Écran « publish » (écran Xibo n° 1) : à reprendre");
    await raiseAdminAlert(run, "publish_manual", "Autre texte");
    await raiseAdminAlert({ ...run, job: { id: "j2" } } as typeof run, "publish_manual", "Autre tâche");
    expect((await messages()).map((a) => a.message).sort()).toEqual(["[tâche j1] Écran « publish » (écran Xibo n° 1) : à reprendre", "[tâche j2] Autre tâche"]);
  });
});

describe("QA T42 — heure répétée d'octobre", () => {
  const at = async (lastSeen: string, name = "Vitrine") => {
    const { db } = f.handle;
    await db.delete(alerts);
    await db.update(screens).set({ name, online: false, lastSeenAt: new Date(lastSeen), xiboMissingAt: null }).where(eq(screens.id, screenId));
    const later = { ...deps, now: () => new Date(new Date(lastSeen).getTime() + 5 * 3_600_000) };
    await refreshScreenAlerts(later, [screenId]);
    await refreshScreenAlerts(later, [screenId]);
    const rows = await db.select().from(alerts).where(eq(alerts.type, SCREEN_OFFLINE_ALERT));
    expect(rows).toHaveLength(1);
    return rows[0]!.message;
  };

  it.each([
    ["2026-10-24T23:59:59.999Z", "25/10/2026 01:59 (heure de Paris)"],
    ["2026-10-25T00:00:00Z", "25/10/2026 02:00 (heure d'été, heure de Paris)"],
    ["2026-10-25T00:59:59.999Z", "25/10/2026 02:59 (heure d'été, heure de Paris)"],
    ["2026-10-25T01:00:00Z", "25/10/2026 02:00 (heure d'hiver, heure de Paris)"],
    ["2026-10-25T01:59:59.999Z", "25/10/2026 02:59 (heure d'hiver, heure de Paris)"],
    ["2026-10-25T02:00:00Z", "25/10/2026 03:00 (heure de Paris)"],
    ["2027-10-31T00:30:00Z", "31/10/2027 02:30 (heure d'été, heure de Paris)"],
    ["2026-03-29T00:59:59Z", "29/03/2026 01:59 (heure de Paris)"],
    ["2026-03-29T01:00:00Z", "29/03/2026 03:00 (heure de Paris)"],
    ["2026-12-31T23:00:00Z", "01/01/2027 00:00 (heure de Paris)"],
  ])("%s → %s", async (instant, text) => {
    expect(await at(instant)).toBe(`L'écran « Vitrine » (Xibo) ne répond plus depuis le ${text}.`);
  });

  it("nom d'écran qui contient déjà « (heure d'été) » : gardé tel quel", async () => {
    expect(await at("2026-10-25T01:30:00Z", "Bar (heure d'été)")).toBe(
      "L'écran « Bar (heure d'été) » (Xibo) ne répond plus depuis le 25/10/2026 02:30 (heure d'hiver, heure de Paris).",
    );
  });

  it("ancienne alerte à double parenthèse : affichée telle quelle, pas de doublon pour la même coupure, fermée au retour de l'écran", async () => {
    const { db } = f.handle;
    const lastSeen = new Date("2026-10-25T00:30:00Z");
    await db.update(screens).set({ name: "Vitrine", online: false, lastSeenAt: lastSeen, xiboMissingAt: null }).where(eq(screens.id, screenId));
    const old = "L'écran « Vitrine » (Xibo) ne répond plus depuis le 25/10/2026 02:30 (heure d'été) (heure de Paris).";
    await db.insert(alerts).values({
      clientId: f.ids.A, type: SCREEN_OFFLINE_ALERT, targetType: "screen", targetId: screenId,
      episode: `${f.ids.A}:${lastSeen.toISOString()}`, details: { screenId, lastSeenAt: lastSeen.toISOString() }, message: old,
    });
    let now = new Date("2026-10-25T06:00:00Z");
    const then = { ...deps, now: () => now };
    expect(await refreshScreenAlerts(then, [screenId])).toEqual({ opened: 0, resolved: 0 });
    expect((await loadAdminAlerts(admin, { data: createDataAccess(db) })).alerts.map((a) => a.message)).toEqual([old]);
    now = new Date("2026-10-25T06:05:00Z");
    await db.update(screens).set({ online: true, lastSeenAt: now }).where(eq(screens.id, screenId));
    expect(await refreshScreenAlerts(then, [screenId])).toEqual({ opened: 0, resolved: 1 });
  });
});
