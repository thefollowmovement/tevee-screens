// QA T94 (point 2) : préparation d'un écran, quelles diffusions comptent dans
// la limite de 20 ? Seules celles dont une tâche porte la marque `eventMaybe`
// (T72) sans tâche réussie depuis, du client de l'écran, sur cet écran.
//
// Méthode : un vrai passage perdu (lancement « en échec », réponse perdue,
// retrait raté) sur l'écran, puis 20 diffusions PLUS RÉCENTES d'un même genre.
// Si ce genre compte, les 20 places sont prises : le passage perdu n'est plus
// reconnu et la préparation est bloquée (sans rien supprimer). Sinon, la
// préparation réussit et laisse le passage au retrait automatique.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;

let b: Bench;
let data: DataAccess;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 300) throw new Error("boucle ?");
  return n;
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    if ((await runAll()) === 0 && created === 0) return;
  }
  throw new Error("boucle ?");
}

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  for (const key of ["A", "B"] as const) {
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id,
      name: `tevee-media-${key}`,
      mediaType: "image",
      storedAs: `${id}.bin`,
      fileName: "promo.png",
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
      .values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
      .returning();
    visuel[key] = row!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
async function flashOn(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
async function flashDown() {
  for (const e of await flashOn(b.ids.screen1, b.ids.screen3, b.ids.screen2)) {
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${e.eventId}`, status: 500, times: 1_000_000 });
  }
}
const launch = (key: "A" | "B", screenIds: string[], hours = 6) =>
  createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds, endsAt: new Date(now().getTime() + hours * HOUR) },
    { data, now: now() },
  );
/** Lancement en échec définitif dont le dernier essai a créé le passage (réponse perdue). */
async function lostLaunch(key: "A" | "B", screenIds: string[]) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast } = await launch(key, screenIds);
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  return broadcast.id;
}
async function lastPrepare(screenId: string) {
  const [j] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return j!;
}
const playlistReads = () => b.mock.requests().filter((r) => r.method === "GET" && r.path === "/api/playlist").length;

type JobStatus = "pending" | "running" | "waiting" | "succeeded" | "failed";
interface JobSpec {
  status: JobStatus;
  /** Décalage en ms après la création de la diffusion (createdAt distincts sauf exprès). */
  ms: number;
  maybe?: boolean | string;
  afterFailure?: boolean;
  /** Client de la tâche (par défaut celui de la diffusion). */
  client?: "A" | "B";
  /** Identifiant imposé (pour départager deux tâches au même createdAt). */
  id?: string;
}
type BroadcastStatus = "pending" | "active" | "ended" | "cancelled" | "failed";

let seq = 0;
/** Diffusion ancienne sur l'écran, sans rien dans Xibo, avec ses tâches. */
async function seed(
  owner: "A" | "B",
  screenId: string,
  at: Date,
  specs: JobSpec[],
  status: BroadcastStatus = "failed",
): Promise<string> {
  const [bc] = await db()
    .insert(expressBroadcasts)
    .values({
      clientId: b.ids[owner],
      mediaId: visuel[owner],
      startsAt: new Date(at.getTime() - 2 * HOUR),
      endsAt: status === "pending" || status === "active" ? new Date(at.getTime() + 10 * HOUR) : new Date(at.getTime() - HOUR),
      status,
      createdAt: at,
    })
    .returning();
  await db().insert(expressBroadcastScreens).values({ broadcastId: bc!.id, screenId });
  const rows = specs.map((s) => ({
    ...(s.id !== undefined && { id: s.id }),
    type: "sync_express" as const,
    clientId: b.ids[s.client ?? owner],
    createdByRole: "system" as const,
    status: s.status,
    error: s.status === "failed" ? EXPRESS_MESSAGES.mediaNotReady : null,
    payload: {
      broadcastId: bc!.id,
      syncRequests: 0,
      ...(s.maybe !== undefined && { eventMaybe: s.maybe }),
      ...(s.afterFailure && { afterFailure: true }),
    },
    createdAt: new Date(at.getTime() + s.ms),
    finishedAt: s.status === "failed" || s.status === "succeeded" ? now() : null,
  }));
  await db().insert(jobs).values(rows);
  seq++;
  return bc!.id;
}

/** Passage perdu de A sur screen1 et screen3, retrait raté ; renvoie le passage. */
async function lostOnScreen1() {
  await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
  const [lost] = await flashOn(b.ids.screen1);
  expect(lost).toBeDefined();
  await flashDown();
  await settle();
  return lost!;
}
/** Préparation relancée (même client) ; renvoie la tâche et le nombre de lectures de playlists. */
async function reprepare() {
  const reads = playlistReads();
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return { prep: await lastPrepare(b.ids.screen1), reads: playlistReads() - reads };
}
/**
 * `checkReads` : faux quand les diffusions semées ont une tâche active (le
 * worker la traite aussi pendant `runAll`, avec ses propres lectures).
 */
async function expectOutcome(counted: boolean, lostEventId: number, checkReads = true) {
  const { prep, reads } = await reprepare();
  if (counted) {
    expect(prep).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    if (checkReads) expect(reads).toBeLessThanOrEqual(20 + 3);
  } else {
    expect(prep.error).not.toBe(PREPARATION_BLOCKED);
    expect(prep).toMatchObject({ status: "succeeded", clientId: b.ids.A });
    if (checkReads) expect(reads).toBeLessThanOrEqual(3);
  }
  // Jamais rien supprimé : le passage perdu reste au retrait automatique.
  expect(b.mock.state.events.has(lostEventId)).toBe(true);
}
const later = (i: number) => new Date(now().getTime() + (i + 1) * 10_000);

describe("QA T94 (2) : combinaisons de tâches (20 diffusions plus récentes du même genre)", () => {
  it.each<[string, JobSpec[], boolean]>([
    ["eventMaybe puis échec", [{ status: "failed", ms: 1, maybe: true }], true],
    ["eventMaybe, puis retrait échoué", [{ status: "failed", ms: 1, maybe: true }, { status: "failed", ms: 2, afterFailure: true }], true],
    ["réussite, puis eventMaybe en échec", [{ status: "succeeded", ms: 1 }, { status: "failed", ms: 2, maybe: true }], true],
    [
      "eventMaybe, réussite, puis échec",
      [{ status: "failed", ms: 1, maybe: true }, { status: "succeeded", ms: 2, afterFailure: true }, { status: "failed", ms: 3, afterFailure: true }],
      false,
    ],
    ["eventMaybe puis tâche active (attente d'un nouvel essai)", [{ status: "failed", ms: 1, maybe: true }, { status: "waiting", ms: 2 }], true],
    ["tâche active elle-même marquée eventMaybe", [{ status: "waiting", ms: 1, maybe: true }], true],
    ["échec sans marque, puis tâche à faire", [{ status: "failed", ms: 1 }, { status: "pending", ms: 2 }], false],
    ["échec sans marque seulement", [{ status: "failed", ms: 1 }, { status: "failed", ms: 2, afterFailure: true }], false],
    ["marque explicitement fausse", [{ status: "failed", ms: 1, maybe: false }], false],
    ["eventMaybe sur une tâche réussie, puis échec", [{ status: "succeeded", ms: 1, maybe: true }, { status: "failed", ms: 2 }], false],
    [
      "eventMaybe, réussite, eventMaybe de nouveau en échec",
      [{ status: "failed", ms: 1, maybe: true }, { status: "succeeded", ms: 2 }, { status: "failed", ms: 3, maybe: true }],
      true,
    ],
  ])("%s", async (_, specs, counted) => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) await seed("A", b.ids.screen1, later(i), specs);
    const active = specs.some((s) => s.status === "pending" || s.status === "waiting" || s.status === "running");
    await expectOutcome(counted, lost.eventId, !active);
  });

  it.each<BroadcastStatus>(["failed", "cancelled", "ended", "active", "pending"])(
    "statut de la diffusion « %s » avec eventMaybe en échec : compte (le statut n'y change rien)",
    async (status) => {
      const lost = await lostOnScreen1();
      for (let i = 0; i < 20; i++) await seed("A", b.ids.screen1, later(i), [{ status: "failed", ms: 1, maybe: true }], status);
      await expectOutcome(true, lost.eventId);
    },
  );

  it.each<BroadcastStatus>(["failed", "cancelled", "ended"])(
    "statut « %s », passage retiré avec succès après la marque : ne compte pas",
    async (status) => {
      const lost = await lostOnScreen1();
      for (let i = 0; i < 20; i++) {
        await seed("A", b.ids.screen1, later(i), [
          { status: "failed", ms: 1, maybe: true },
          { status: "succeeded", ms: 2 },
          { status: "failed", ms: 3 },
        ], status);
      }
      await expectOutcome(false, lost.eventId);
    },
  );
});

describe("QA T94 (2) : tâches au même instant (départagées par l'identifiant, comme l'affichage)", () => {
  it("eventMaybe et réussite au même createdAt, réussite classée après : ne compte pas", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) {
      await seed("A", b.ids.screen1, later(i), [
        { status: "failed", ms: 1, maybe: true, id: `qa94-${i}-a` },
        { status: "succeeded", ms: 1, id: `qa94-${i}-b` },
        { status: "failed", ms: 5 },
      ]);
    }
    await expectOutcome(false, lost.eventId);
  });

  it("eventMaybe et réussite au même createdAt, réussite classée avant : compte", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) {
      await seed("A", b.ids.screen1, later(i), [
        { status: "succeeded", ms: 1, id: `qa94-${i}-a` },
        { status: "failed", ms: 1, maybe: true, id: `qa94-${i}-b` },
        { status: "failed", ms: 5 },
      ]);
    }
    await expectOutcome(true, lost.eventId);
  });
});

describe("QA T94 (2) : plafond, mélange de vraies et fausses candidates", () => {
  it("19 vraies candidates + 30 sans marque, toutes plus récentes : la perdue est la 20e, reconnue", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 49; i++) {
      const real = i < 38 && i % 2 === 0;
      await seed("A", b.ids.screen1, later(i), real ? [{ status: "failed", ms: 1, maybe: true }] : [{ status: "failed", ms: 1 }]);
    }
    const real = (await db().select().from(jobs).where(sql`${jobs.payload} ->> 'eventMaybe' = 'true'`)).length;
    // 19 diffusions semées avec la marque, plus le lancement perdu lui-même.
    expect(real).toBe(20);
    const { prep, reads } = await reprepare();
    expect(prep).toMatchObject({ status: "succeeded", clientId: b.ids.A });
    expect(reads).toBeLessThanOrEqual(20 + 3);
    expect(b.mock.state.events.has(lost.eventId)).toBe(true);
  });

  it("20 vraies candidates sur un AUTRE écran du client : ne prennent pas la place de celles de cet écran", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) await seed("A", b.ids.screen3, later(i), [{ status: "failed", ms: 1, maybe: true }]);
    await expectOutcome(false, lost.eventId);
  });
});

describe("QA T94 (2) : isolation entre clients", () => {
  it("20 diffusions marquées d'un AUTRE client liées à l'écran : ne comptent pas pour A", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) await seed("B", b.ids.screen1, later(i), [{ status: "failed", ms: 1, maybe: true }]);
    await expectOutcome(false, lost.eventId);
  });

  it("réussite d'une tâche d'un autre client pour la même diffusion : n'efface pas la marque de A", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) {
      await seed("A", b.ids.screen1, later(i), [
        { status: "failed", ms: 1, maybe: true },
        { status: "succeeded", ms: 2, client: "B" },
      ]);
    }
    await expectOutcome(true, lost.eventId);
  });

  it("marque posée par une tâche d'un autre client sur une diffusion de A : ne compte pas", async () => {
    const lost = await lostOnScreen1();
    for (let i = 0; i < 20; i++) {
      await seed("A", b.ids.screen1, later(i), [
        { status: "failed", ms: 1 },
        { status: "failed", ms: 2, maybe: true, client: "B" },
      ]);
    }
    await expectOutcome(false, lost.eventId);
  });
});
