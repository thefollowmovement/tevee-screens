// QA T161 (tour 1) : `hasLiveExpress` (départ ou changement de client d'un
// écran) et la suppression d'un média (`findMediaUsage`, T112) lisent la même
// règle `expressNotRemoved`. Matrice : chaque état de diffusion, avec ou sans
// événement enregistré, et toutes les suites d'au plus deux tâches de retrait
// (en attente, en cours, en pause, réussie, en échec ; passage « peut-être
// créé » ou non ; tâche du client de la diffusion ou d'un autre client),
// comparée à une règle écrite ici en clair. Puis des parcours de départ d'écran
// (refus, puis accepté après un retrait réussi) et l'isolation entre clients.
// Base PGlite, dates tirées de l'horloge réelle (règle T38).
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminFr } from "@/i18n/admin/fr";
import { auditLog, campaignScreens, expressBroadcastScreens, expressBroadcasts, jobs, screens } from "@/server/db/schema";
import { EXPRESS_EVENT_MAYBE_KEY } from "./express-job-keys";
import { ValidationError } from "./index";
import { hasLiveExpress } from "./repositories/express-release";
import { findMediaUsage } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const HOUR = 3_600_000;
const IN_EXPRESS = adminFr["admin.error.screenInExpress"];

type BroadcastStatus = "pending" | "active" | "ended" | "cancelled" | "failed";
type JobStatus = "pending" | "running" | "waiting" | "succeeded" | "failed";
interface Step {
  status: JobStatus;
  maybe: boolean;
  /** Tâche écrite au nom d'un autre client que celui de la diffusion. */
  foreign: boolean;
}

const ACTIVE: JobStatus[] = ["pending", "running", "waiting"];
const BROADCAST_STATUSES: BroadcastStatus[] = ["pending", "active", "ended", "cancelled", "failed"];

/** La règle, écrite en clair : la diffusion n'est pas encore finie ET retirée de Xibo. */
function expectedLive(status: BroadcastStatus, event: boolean, steps: Step[]): boolean {
  const own = steps.filter((s) => !s.foreign);
  if (status === "pending" || status === "active") return true;
  if (event) return true;
  if (own.some((s) => ACTIVE.includes(s.status))) return true;
  if (own.length > 0 && own[own.length - 1]!.status === "failed") return true;
  return own.some((s, i) => s.maybe && !own.slice(i).some((k) => k.status === "succeeded"));
}

const TOKENS: Step[] = [
  ...(["pending", "running", "waiting", "succeeded", "failed"] as const).flatMap((status) => [
    { status, maybe: false, foreign: false },
    { status, maybe: true, foreign: false },
  ]),
  { status: "failed", maybe: true, foreign: true },
  { status: "pending", maybe: false, foreign: true },
  { status: "failed", maybe: false, foreign: true },
];

/** Suites d'au plus deux tâches (au plus une tâche active par diffusion et par client : index unique). */
function sequences(): Step[][] {
  const out: Step[][] = [[]];
  for (const a of TOKENS) {
    out.push([a]);
    for (const b of TOKENS) {
      const activeOwn = [a, b].filter((s) => !s.foreign && ACTIVE.includes(s.status)).length;
      const activeForeign = [a, b].filter((s) => s.foreign && ACTIVE.includes(s.status)).length;
      if (activeOwn <= 1 && activeForeign <= 1) out.push([a, b]);
    }
  }
  return out;
}

const describeSteps = (steps: Step[]) =>
  steps.length === 0 ? "aucune tâche" : steps.map((s) => `${s.status}${s.maybe ? "+peut-être" : ""}${s.foreign ? "(autre client)" : ""}`).join(" → ");

let f: Fixture;
let now: number;

beforeEach(async () => {
  now = Date.now();
  f = await createFixture();
  const { db } = f.handle;
  await db.delete(expressBroadcasts);
  await db.delete(campaignScreens);
  await db.delete(auditLog);
});
afterEach(async () => {
  await f?.handle.close();
});

let eventSeq = 70_000;

/** Diffusion de `owner` sur `screenId`, avec ses tâches dans l'ordre (une minute d'écart). */
async function broadcast(
  status: BroadcastStatus,
  event: boolean,
  steps: Step[],
  { owner = "A" as "A" | "B", screenId = f.ids.screenA } = {},
): Promise<string> {
  const { db } = f.handle;
  const clientId = owner === "A" ? f.ids.A : f.ids.B;
  const other = owner === "A" ? f.ids.B : f.ids.A;
  const endsAt = new Date(status === "pending" ? now + 5 * HOUR : status === "active" ? now + HOUR : now - HOUR);
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId,
      mediaId: owner === "A" ? f.ids.mediaA : f.ids.mediaB,
      status,
      startsAt: new Date(endsAt.getTime() - 2 * HOUR),
      endsAt,
      xiboEventId: event ? eventSeq++ : null,
    })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId });
  let order = 0;
  for (const s of steps) {
    await db.insert(jobs).values({
      type: "sync_express",
      clientId: s.foreign ? other : clientId,
      status: s.status,
      createdByRole: "system",
      payload: { broadcastId: b!.id, syncRequests: 0, ...(s.maybe ? { [EXPRESS_EVENT_MAYBE_KEY]: true } : {}) },
      createdAt: new Date(endsAt.getTime() + ++order * 60_000),
    });
  }
  return b!.id;
}

const live = (screenId = f.ids.screenA) => f.handle.db.transaction((tx) => hasLiveExpress(tx, screenId));
const blocksMedia = async (broadcastId: string, owner: "A" | "B" = "A") =>
  (
    await f.handle.db.transaction((tx) =>
      findMediaUsage(tx, owner === "A" ? f.ctx.a : f.ctx.b, owner === "A" ? f.ids.mediaA : f.ids.mediaB),
    )
  ).some((u) => u.kind === "express" && u.id === broadcastId);
const owner = async () => (await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId;
const release = () => f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenA, null);
const giveToB = () => f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenA, f.ids.B, { name: "Four" });
const linksOf = async (broadcastId: string) =>
  (await f.handle.db.select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, broadcastId))).map(
    (l) => l.screenId,
  );

async function expectRefused(run: () => Promise<unknown>) {
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toBe(IN_EXPRESS);
}

async function reset() {
  await f.handle.db.delete(jobs).where(eq(jobs.type, "sync_express"));
  await f.handle.db.delete(expressBroadcasts);
}

describe("QA T161 (2) — matrice : départ d'écran et suppression de média, même règle", () => {
  it("chaque état × toutes les suites de deux tâches au plus, sans événement", async () => {
    const all = sequences();
    expect(all.length).toBe(1 + 13 + 13 * 13 - 6 * 6 - 1);
    const mismatches: string[] = [];
    for (const status of BROADCAST_STATUSES) {
      for (const steps of all) {
        await reset();
        const id = await broadcast(status, false, steps);
        const expected = expectedLive(status, false, steps);
        const screen = await live();
        const mediaBlocked = await blocksMedia(id);
        if (screen !== expected || mediaBlocked !== expected) {
          mismatches.push(`${status}, ${describeSteps(steps)} : attendu ${expected}, écran ${screen}, média ${mediaBlocked}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  }, 120_000);

  it("événement encore enregistré : toujours vivante, quel que soit l'état ou la tâche", async () => {
    const mismatches: string[] = [];
    for (const status of BROADCAST_STATUSES) {
      for (const steps of [[], [{ status: "succeeded", maybe: false, foreign: false }], [{ status: "failed", maybe: true, foreign: true }]] as Step[][]) {
        await reset();
        const id = await broadcast(status, true, steps);
        if (!(await live()) || !(await blocksMedia(id))) mismatches.push(`${status}, ${describeSteps(steps)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("deux tâches à la même date : départage par identifiant, identique pour l'écran et le média", async () => {
    for (let round = 0; round < 6; round++) {
      await reset();
      const id = await broadcast("ended", false, []);
      const at = new Date(now - 10 * 60_000);
      await f.handle.db.insert(jobs).values([
        { type: "sync_express", clientId: f.ids.A, status: "failed", createdByRole: "system", createdAt: at, payload: { broadcastId: id, syncRequests: 0, [EXPRESS_EVENT_MAYBE_KEY]: true } },
        { type: "sync_express", clientId: f.ids.A, status: "succeeded", createdByRole: "system", createdAt: at, payload: { broadcastId: id, syncRequests: 0 } },
      ]);
      const rows = await f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
      const last = [...rows].sort((x, y) => (x.id < y.id ? -1 : 1)).at(-1)!;
      const expected = last.status === "failed";
      expect(await live()).toBe(expected);
      expect(await blocksMedia(id)).toBe(expected);
    }
  });
});

describe("QA T161 (2) — parcours : retrait de l'écran", () => {
  it("diffusion en échec, nettoyage en échec : retrait et changement de client refusés ; retrait réussi ensuite : l'écran part", async () => {
    const id = await broadcast("failed", false, [{ status: "failed", maybe: true, foreign: false }]);
    await expectRefused(release);
    await expectRefused(giveToB);
    expect(await owner()).toBe(f.ids.A);
    expect(await linksOf(id)).toEqual([f.ids.screenA]);
    // Un nouvel essai en attente bloque toujours.
    await f.handle.db.insert(jobs).values({
      type: "sync_express", clientId: f.ids.A, status: "pending", createdByRole: "system",
      createdAt: new Date(now - 30 * 60_000), payload: { broadcastId: id, syncRequests: 0 },
    });
    await expectRefused(giveToB);
    // Il réussit : l'écran peut changer de client, le lien de A est supprimé, B ne voit rien de la diffusion de A.
    await f.handle.db.update(jobs).set({ status: "succeeded" }).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "pending")));
    await giveToB();
    expect(await owner()).toBe(f.ids.B);
    expect(await linksOf(id)).toEqual([]);
    const ofB = await f.data.expressBroadcasts.list(f.ctx.b);
    expect(ofB.map((x) => x.id)).not.toContain(id);
    // A garde sa diffusion dans son historique (sans l'écran parti).
    expect((await f.data.expressBroadcasts.list(f.ctx.a)).map((x) => x.id)).toContain(id);
  });

  it("deux diffusions sur l'écran : une retirée, une en échec pas retirée → refus ; la seconde retirée → accepté", async () => {
    const done = await broadcast("ended", false, [{ status: "succeeded", maybe: false, foreign: false }]);
    const failed = await broadcast("failed", false, [{ status: "failed", maybe: false, foreign: false }]);
    await expectRefused(release);
    await f.handle.db.insert(jobs).values({
      type: "sync_express", clientId: f.ids.A, status: "succeeded", createdByRole: "system",
      createdAt: new Date(now), payload: { broadcastId: failed, syncRequests: 0 },
    });
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(done)).toEqual([]);
    expect(await linksOf(failed)).toEqual([]);
  });

  it("diffusion d'un ANCIEN client (B) restée liée à l'écran de A : sa règle se lit avec les tâches de B, pas celles de A", async () => {
    // Tâche de B en échec : vivante, l'écran de A ne part pas.
    await broadcast("ended", false, [{ status: "failed", maybe: true, foreign: false }], { owner: "B" });
    expect(await live()).toBe(true);
    await expectRefused(release);
    await reset();
    // Seule une tâche de A (autre client que la diffusion) en échec : ignorée, l'écran part ; le lien vers la diffusion de B reste.
    const ofB = await broadcast("ended", false, [{ status: "succeeded", maybe: false, foreign: false }, { status: "failed", maybe: true, foreign: true }], {
      owner: "B",
    });
    expect(await live()).toBe(false);
    expect(await blocksMedia(ofB, "B")).toBe(false);
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(ofB)).toEqual([f.ids.screenA]);
  });

  it("diffusion vivante du client B sur l'écran de B : n'empêche pas l'écran de A de partir, et inversement", async () => {
    await broadcast("active", true, [], { owner: "B", screenId: f.ids.screenB });
    expect(await live(f.ids.screenB)).toBe(true);
    expect(await live()).toBe(false);
    await release();
    expect(await owner()).toBeNull();
  });
});
