// QA T08a (tour 3) : le fuseau du client Xibo est désormais une propriété
// d'instance (plus un accesseur sur le prototype). On vérifie qu'il traverse
// bien l'enveloppe `guardXiboWrites` (sans déclencher la vérification ni être
// transformé en fonction) et que la comparaison des périodes reste stable avec
// un fuseau configuré différent de Europe/Paris (CMS simulé à New York).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatParisDate, nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { createXiboClient, type XiboClient } from "@/server/xibo";
import { formatXiboDate } from "@/server/xibo/dates";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { guardXiboWrites } from "./jobs/screen-guard";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NY = "America/New_York";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 12) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
}

async function makeImage(name: string) {
  const s = b.mock.state;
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
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

const widgetsOf = (playlistId: number) =>
  [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).sort((x, y) => x.displayOrder - y.displayOrder);
const playlistWrites = (since: number) =>
  b.mock
    .requests()
    .slice(since)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/playlist"));

async function publishAndRun() {
  const { job: j } = await requestPublish(b.ctx.a, b.ids.screen1, data);
  return runUntilDone(j.id);
}

/** « Y-m-d H:i:s » lu dans `timeZone` → secondes Unix (1re occurrence si ambigu). */
function zonedToEpoch(value: string, timeZone: string): number {
  const naive = Date.parse(`${value.replace(" ", "T")}Z`);
  for (let h = -14; h <= 14; h += 1) {
    const candidate = naive + h * 3600_000;
    if (formatXiboDate(new Date(candidate), timeZone) === value) return Math.floor(candidate / 1000);
  }
  throw new Error(`date introuvable ${value} (${timeZone})`);
}

/**
 * Client Xibo configuré en America/New_York ; les lectures de widgets sont
 * réinterprétées comme le ferait un CMS réglé sur New York (le mock, lui,
 * raisonne toujours en heure de Paris).
 */
function newYorkClient(): XiboClient {
  const client = createXiboClient({
    url: b.mock.url,
    clientId: "exemple",
    clientSecret: MOCK_XIBO_CLIENT_SECRET,
    retries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
    timeZone: NY,
  });
  const real = client.listPlaylists.bind(client);
  const toNy = (epoch: number | null | undefined) =>
    epoch === null || epoch === undefined ? epoch : zonedToEpoch(formatParisDate(epoch * 1000), NY);
  client.listPlaylists = async (filter) =>
    (await real(filter)).map((p) => ({
      ...p,
      widgets: p.widgets?.map((w) => ({ ...w, fromDt: toNy(w.fromDt), toDt: toNy(w.toDt) })),
    }));
  return client;
}

describe("QA tour 3 — fuseau du client Xibo à travers guardXiboWrites", () => {
  it("le fuseau traverse l'enveloppe sans déclencher la vérification d'écriture", () => {
    let checks = 0;
    const check = async () => {
      checks += 1;
    };
    expect(guardXiboWrites(b.xibo, check).timeZone).toBe("Europe/Paris");
    const ny = createXiboClient({ url: b.mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, timeZone: NY });
    const guarded = guardXiboWrites(ny, check);
    expect(guarded.timeZone).toBe(NY);
    expect(typeof guarded.timeZone).toBe("string");
    expect(checks).toBe(0);
    // Propriété d'instance en lecture seule côté TypeScript, pas un accesseur du prototype.
    expect(Object.getOwnPropertyDescriptor(ny, "timeZone")?.value).toBe(NY);
    expect(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ny), "timeZone")).toBeUndefined();
  });

  it("fuseau New York : heure ambiguë du 1er novembre 2026 (1re et 2e occurrence) envoyée une fois, jamais réécrite", async () => {
    const s1 = await prepareScreen1();
    b.deps.xibo = newYorkClient();
    const img = await makeImage("a.png");
    const img2 = await makeImage("b.png");
    // 05:30Z = 01:30 EDT (1re occurrence) ; 06:30Z = 01:30 EST (2e occurrence).
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, fromAt: new Date("2026-11-01T05:30:00Z"), toAt: new Date("2026-11-01T12:00:00Z") },
      data,
    );
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img2.id, fromAt: new Date("2026-11-01T06:30:00Z"), toAt: new Date("2026-11-01T12:00:00Z") },
      data,
    );
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w1, w2] = widgetsOf(s1.xiboPlaylistId!);
    // Dates envoyées dans le fuseau configuré (et non en heure de Paris).
    expect([w1!.fromDt, w1!.toDt]).toEqual(["2026-11-01 01:30:00", "2026-11-01 07:00:00"]);
    expect([w2!.fromDt, w2!.toDt]).toEqual(["2026-11-01 01:30:00", "2026-11-01 07:00:00"]);

    for (let i = 0; i < 2; i += 1) {
      const since = b.mock.requests().length;
      expect((await publishAndRun()).status).toBe("succeeded");
      expect(playlistWrites(since).map((r) => `${r.method} ${r.path}`)).toEqual([]);
    }
  });

  it("fuseau New York : 25 octobre 2026 02:30 (ambigu à Paris, pas à New York) stable à la republication", async () => {
    const s1 = await prepareScreen1();
    b.deps.xibo = newYorkClient();
    const img = await makeImage("a.png");
    await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, fromAt: new Date("2026-10-25T00:30:00Z"), toAt: new Date("2026-10-25T01:30:00Z") },
      data,
    );
    expect((await publishAndRun()).status).toBe("succeeded");
    const [w] = widgetsOf(s1.xiboPlaylistId!);
    expect([w!.fromDt, w!.toDt]).toEqual(["2026-10-24 20:30:00", "2026-10-24 21:30:00"]);
    const since = b.mock.requests().length;
    expect((await publishAndRun()).status).toBe("succeeded");
    expect(playlistWrites(since)).toEqual([]);
  });
});
