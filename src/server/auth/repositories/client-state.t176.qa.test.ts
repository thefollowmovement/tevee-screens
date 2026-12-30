// T176 (QA) : cas limites de `withLaterRemovals` réécrite avec une table par
// type (`REMOVAL_KINDS`). Le comportement doit être STRICTEMENT celui de T126.
//   1. Jeux tirés au hasard (graine fixe) : la lecture de T176 rend exactement
//      les mêmes tâches que celle de T126 (copiée ci-dessous telle quelle), y
//      compris avec des identifiants partagés entre campagnes et diffusions,
//      entre clients, des payloads portant les deux clés, d'autres types de
//      tâche et des valeurs qui ne sont pas du texte ; et les mêmes lectures
//      (une par genre seulement s'il y a un objet de ce genre en échec).
//   2. Cas écrits à la main : plusieurs échecs sur le même objet, la tâche est
//      elle-même la dernière, dernière tâche active, objet encore dans Xibo
//      (passages, événement, diffusion `pending` / `active` sans événement),
//      objet absent de notre base, dernière tâche d'un autre type, payload
//      sans clé ou avec les deux clés, mélange de tous les types dans un même
//      suivi (ordre et objets non touchés conservés), isolation stricte.
// Dates : seulement des écarts entre tâches ; rien ne dépend de l'heure.
import { and, desc, eq, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import type { Executor } from "@/server/auth/context";
import { campaignXiboEvents, campaigns, clients, expressBroadcasts, jobs } from "@/server/db/schema";
import type { Database } from "@/server/db";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import type { Job } from "./jobs";
import { CLIENT_STATE_AT_KEY, CLIENT_STATE_KEY, latestClientStateJobs } from "./client-state";

const AT = "2026-12-01T10:00:00.000Z";
const T0 = Date.parse(AT);
const MIN = 60_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN);

/** Lecture de T126 (develop avant T176), copiée telle quelle : la référence. */
async function t126WithLaterRemovals(tx: Executor, clientId: string, rows: readonly Job[]): Promise<Job[]> {
  const idsOf = (type: "sync_campaign" | "sync_express", key: "campaignId" | "broadcastId") => [
    ...new Set(
      rows.flatMap((j) => {
        const id = j.payload[key];
        return j.status === "failed" && j.type === type && typeof id === "string" ? [id] : [];
      }),
    ),
  ];
  const campaignIds = idsOf("sync_campaign", "campaignId");
  const broadcastIds = idsOf("sync_express", "broadcastId");
  if (campaignIds.length + broadcastIds.length === 0) return [...rows];
  const lastOfType = async (type: "sync_campaign" | "sync_express", key: "campaignId" | "broadcastId", ids: string[]) => {
    if (ids.length === 0) return new Map<string, { id: string; status: Job["status"] }>();
    const objectKey = key === "broadcastId" ? sql<string>`${jobs.payload} ->> 'broadcastId'` : sql<string>`${jobs.payload} ->> 'campaignId'`;
    const last = await tx
      .selectDistinctOn([objectKey], { id: jobs.id, status: jobs.status, objectId: objectKey })
      .from(jobs)
      .where(and(eq(jobs.clientId, clientId), inArray(objectKey, ids), eq(jobs.type, type)))
      .orderBy(objectKey, desc(jobs.createdAt), desc(jobs.id));
    return new Map(last.map((l) => [l.objectId, { id: l.id, status: l.status }]));
  };
  const lastCampaignJob = await lastOfType("sync_campaign", "campaignId", campaignIds);
  const lastBroadcastJob = await lastOfType("sync_express", "broadcastId", broadcastIds);
  const liveBroadcasts =
    broadcastIds.length === 0
      ? []
      : await tx
          .select({ id: expressBroadcasts.id })
          .from(expressBroadcasts)
          .where(
            and(
              eq(expressBroadcasts.clientId, clientId),
              inArray(expressBroadcasts.id, broadcastIds),
              or(inArray(expressBroadcasts.status, ["pending", "active"]), isNotNull(expressBroadcasts.xiboEventId)),
            ),
          );
  const liveCampaigns =
    campaignIds.length === 0
      ? []
      : await tx
          .selectDistinct({ id: campaigns.id })
          .from(campaigns)
          .innerJoin(campaignXiboEvents, eq(campaignXiboEvents.campaignId, campaigns.id))
          .where(and(eq(campaigns.clientId, clientId), inArray(campaigns.id, campaignIds)));
  const broadcastsInXibo = new Set(liveBroadcasts.map((r) => r.id));
  const campaignsInXibo = new Set(liveCampaigns.map((r) => r.id));
  return rows.map((j): Job => {
    if (j.status !== "failed") return j;
    const [id, lastOf, inXibo] =
      j.type === "sync_campaign"
        ? [j.payload.campaignId, lastCampaignJob, campaignsInXibo]
        : j.type === "sync_express"
          ? [j.payload.broadcastId, lastBroadcastJob, broadcastsInXibo]
          : [null, null, null];
    if (typeof id !== "string" || !lastOf || !inXibo) return j;
    const latest = lastOf.get(id);
    const removed = latest !== undefined && latest.id !== j.id && latest.status === "succeeded" && !inXibo.has(id);
    return removed ? { ...j, status: "succeeded" } : j;
  });
}

type Status = "pending" | "running" | "succeeded" | "failed" | "waiting";
type JobKind = "sync_campaign" | "sync_express" | "publish" | "prepare_screen" | "reconcile";
interface Seed {
  id: string;
  clientId: string;
  type: JobKind;
  status: Status;
  payload: Record<string, unknown>;
  createdAt: Date;
}

const tracked = (payload: Record<string, unknown>) => ({ ...payload, [CLIENT_STATE_KEY]: "inactive", [CLIENT_STATE_AT_KEY]: AT });

const campaignBase = {
  frequency: "daily" as const,
  allDay: false,
  startTime: "08:00",
  endTime: "11:00",
  startDate: "2026-11-23",
  mode: "replace" as const,
};
const period = { startsAt: at(-120), endsAt: at(-60) };

async function insertJobs(db: Database, seeds: Seed[]) {
  if (seeds.length > 0) await db.insert(jobs).values(seeds);
}

/** Tâches du dernier suivi « inactif » du client, triées comme la fiche (aucune n'a d'écran). */
async function trackedRows(db: Database, clientId: string) {
  return db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.clientId, clientId),
        sql`${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text = ${AT}`,
        sql`${jobs.payload} ->> ${CLIENT_STATE_KEY}::text = 'inactive'`,
      ),
    )
    .orderBy(jobs.createdAt, jobs.id);
}

const statuses = (list: readonly Job[]) => Object.fromEntries(list.map((j) => [j.id, j.status]));

/** Lectures propres à `withLaterRemovals`, nommées, dans l'ordre d'envoi. */
function removalReads(logged: readonly LoggedQuery[]) {
  return logged.flatMap(({ query, params }) => {
    if (/^select distinct on/i.test(query) && query.includes("->> 'campaignId'")) return [{ name: "dernière campagne", params }];
    if (/^select distinct on/i.test(query) && query.includes("->> 'broadcastId'")) return [{ name: "dernière diffusion", params }];
    if (/^select\b[\s\S]*\bfrom "express_broadcasts"/i.test(query) && /"xibo_event_id" is not null/i.test(query)) {
      return [{ name: "diffusions dans Xibo", params }];
    }
    if (/^select distinct\b[\s\S]*\bfrom "campaigns" inner join "campaign_xibo_events"/i.test(query)) return [{ name: "campagnes dans Xibo", params }];
    return [];
  });
}

/** Générateur pseudo-aléatoire à graine fixe (mulberry32). */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("T176 (QA) : jeux tirés au hasard, identique à la lecture de T126", () => {
  let f: Fixture;
  const logged: LoggedQuery[] = [];
  let logDb: Database;
  const db = () => f.handle.db;

  beforeAll(async () => {
    f = await createFixture();
    logDb = withQueryLog(db(), logged).db;
    await db().update(clients).set({ active: false }).where(inArray(clients.id, [f.ids.A, f.ids.B]));
  });
  afterAll(() => f.handle.close());

  async function clean() {
    await db().delete(jobs).where(like(jobs.id, "r-%"));
    await db().delete(campaignXiboEvents).where(like(campaignXiboEvents.campaignId, "r-%"));
    await db().delete(campaigns).where(like(campaigns.id, "r-%"));
    await db().delete(expressBroadcasts).where(like(expressBroadcasts.id, "r-%"));
  }

  const TRIALS = 120;

  it(`${TRIALS} jeux (identifiants partagés entre genres et entre clients) : mêmes tâches, mêmes lectures`, async () => {
    const rnd = seeded(176_2026);
    const int = (n: number) => Math.floor(rnd() * n);
    const pick = <T,>(arr: readonly T[]): T => arr[int(arr.length)]!;
    const statusPool: Status[] = ["failed", "failed", "failed", "succeeded", "succeeded", "pending", "running", "waiting"];
    const laterPool: Status[] = ["succeeded", "succeeded", "succeeded", "failed", "failed", "pending", "running", "waiting"];
    const expressPool = ["pending", "active", "ended", "ended", "ended", "cancelled", "failed"] as const;
    const oddValues: unknown[] = [42, null, true, ["x"], { id: "x" }];
    const kinds: JobKind[] = ["sync_campaign", "sync_campaign", "sync_express", "sync_express", "publish", "prepare_screen", "reconcile"];
    let eventId = 9_500_000;
    let flipped = 0;
    let keptFailed = 0;
    let sharedFlips = 0;

    for (let t = 0; t < TRIALS; t++) {
      await clean();
      const { A, B, mediaA, mediaB } = f.ids;
      // Réserve commune d'identifiants : chacun peut être une campagne, une
      // diffusion, les deux (avec deux propriétaires éventuellement différents),
      // ou rien du tout dans notre base.
      const pool = Array.from({ length: 2 + int(6) }, (_, i) => `r-${t}-o${i}`);
      const campRows: { id: string; clientId: string }[] = [];
      const bcRows: { id: string; clientId: string }[] = [];
      for (const id of pool) {
        const r = rnd();
        if (r < 0.7) campRows.push({ id, clientId: rnd() < 0.7 ? A : B });
        if (rnd() < 0.7) bcRows.push({ id, clientId: rnd() < 0.7 ? A : B });
      }
      if (campRows.length > 0) {
        await db().insert(campaigns).values(campRows.map((c) => ({ ...campaignBase, ...c, name: c.id })));
        const events = campRows.flatMap((c) =>
          rnd() < 0.3 ? Array.from({ length: 1 + int(2) }, () => ({ campaignId: c.id, xiboEventId: eventId++, displayGroupId: 1 })) : [],
        );
        if (events.length > 0) await db().insert(campaignXiboEvents).values(events);
      }
      if (bcRows.length > 0) {
        await db()
          .insert(expressBroadcasts)
          .values(
            bcRows.map((b) => ({
              ...period,
              ...b,
              mediaId: b.clientId === A ? mediaA : mediaB,
              status: pick(expressPool),
              xiboEventId: rnd() < 0.25 ? eventId++ : null,
            })),
          );
      }

      const seeds: Seed[] = [];
      let n = 0;
      const jobId = () => `r-${t}-${pick(["a", "m", "z", "0", "9"])}${pick(["", "x", "-"])}${n++}`;
      // Une seule tâche active par objet, par client et par type (index uniques
      // T09b / T10a) : un second tirage « actif » devient terminé.
      const active = new Set<string>();
      const statusFor = (clientId: string, type: JobKind, payload: Record<string, unknown>, from: Status[]): Status => {
        const s = pick(from);
        if (s === "failed" || s === "succeeded") return s;
        const key = type === "sync_campaign" ? "campaignId" : type === "sync_express" ? "broadcastId" : null;
        if (key === null || payload[key] === undefined) return s;
        // `->>` rend 42 et "42" égaux : la clé de l'index est le texte.
        const slot = `${clientId}|${type}|${JSON.stringify(payload[key]).replace(/^"|"$/g, "")}`;
        if (active.has(slot)) return pick(["failed", "succeeded"] as const);
        active.add(slot);
        return s;
      };
      const payloadFor = (): Record<string, unknown> => {
        const p: Record<string, unknown> = {};
        const r = rnd();
        // Clé de campagne, de diffusion, les deux, aucune ; parfois une valeur qui n'est pas du texte.
        if (r < 0.45 || r >= 0.8) p.campaignId = rnd() < 0.9 ? pick(pool) : pick(oddValues);
        if (r >= 0.4 && r < 0.95) p.broadcastId = rnd() < 0.9 ? pick(pool) : pick(oddValues);
        return p;
      };
      for (const owner of [A, B]) {
        const nTracked = 2 + int(8);
        for (let k = 0; k < nTracked; k++) {
          const type = pick(kinds);
          const payload = payloadFor();
          seeds.push({ id: jobId(), clientId: owner, type, status: statusFor(owner, type, payload, statusPool), payload: tracked(payload), createdAt: at(pick([0, 0, 1, 2, 3])) });
        }
      }
      // Essais suivants sur les objets suivis : surtout du même client, du même
      // type et par la même clé (pour que les deux issues arrivent), parfois
      // de l'autre client, de l'autre genre ou d'un autre type.
      for (const s of [...seeds]) {
        if (rnd() < 0.35) continue;
        const key = s.type === "sync_campaign" ? "campaignId" : s.type === "sync_express" ? "broadcastId" : pick(["campaignId", "broadcastId"]);
        const value = s.payload[key];
        if (typeof value !== "string") continue;
        const r = rnd();
        const clientId = r < 0.8 ? s.clientId : s.clientId === A ? B : A;
        const type: JobKind = r < 0.7 ? s.type : pick(kinds);
        const payload = rnd() < 0.8 ? { [key]: value } : { campaignId: value, broadcastId: value };
        seeds.push({ id: jobId(), clientId, type, status: statusFor(clientId, type, payload, laterPool), payload, createdAt: at(pick([0, 3, 5, 5, 8])) });
      }
      const nLater = int(8);
      for (let k = 0; k < nLater; k++) {
        const clientId = rnd() < 0.5 ? A : B;
        const type = pick(kinds);
        const payload = payloadFor();
        seeds.push({ id: jobId(), clientId, type, status: statusFor(clientId, type, payload, laterPool), payload, createdAt: at(pick([0, 1, 2, 3, 5, 5, 8])) });
      }
      await insertJobs(db(), seeds);

      const sharedIds = new Set(campRows.map((c) => c.id).filter((id) => bcRows.some((b) => b.id === id)));
      for (const owner of [A, B]) {
        const rows = await trackedRows(db(), owner);
        logged.length = 0;
        const reference = await t126WithLaterRemovals(logDb, owner, rows);
        const refReads = removalReads(logged).map((r) => ({ name: r.name, params: r.params }));
        logged.length = 0;
        const latest = await latestClientStateJobs(logDb, f.ctx.admin, owner);
        const nowReads = removalReads(logged).map((r) => ({ name: r.name, params: r.params }));
        const label = `jeu ${t}, client ${owner === A ? "A" : "B"}`;
        expect(latest?.marker, label).toBe("inactive");
        // Même ordre que la fiche : les tâches complètes, à l'identique.
        expect(latest!.jobs, label).toEqual(reference);
        // Mêmes lectures, mêmes paramètres, même ordre.
        expect(nowReads, label).toEqual(refReads);
        for (const { params } of nowReads) {
          expect(params, label).toContain(owner);
          expect(params, label).not.toContain(owner === A ? B : A);
        }
        const orig = new Map(rows.map((j) => [j.id, j.status]));
        for (const j of reference) {
          if (orig.get(j.id) === "failed" && j.status === "succeeded") {
            flipped++;
            const id = j.type === "sync_campaign" ? j.payload.campaignId : j.payload.broadcastId;
            if (typeof id === "string" && sharedIds.has(id)) sharedFlips++;
          } else if (j.status === "failed" && (j.type === "sync_campaign" || j.type === "sync_express")) keptFailed++;
        }
      }
    }
    await clean();
    // Le tirage couvre les deux issues, y compris sur des identifiants communs
    // à une campagne et à une diffusion (mesuré à l'écriture : 18 tâches
    // rendues réussies dont 9 sur un identifiant commun, 239 restées en échec).
    const seen = JSON.stringify({ flipped, keptFailed, sharedFlips });
    expect(flipped, seen).toBeGreaterThan(12);
    expect(keptFailed, seen).toBeGreaterThan(200);
    expect(sharedFlips, seen).toBeGreaterThan(5);
  }, 240_000);
});

describe("T176 (QA) : cas limites écrits à la main", () => {
  let f: Fixture;
  const logged: LoggedQuery[] = [];
  let logDb: Database;
  const db = () => f.handle.db;

  beforeAll(async () => {
    f = await createFixture();
    logDb = withQueryLog(db(), logged).db;
    await db().update(clients).set({ active: false }).where(inArray(clients.id, [f.ids.A, f.ids.B]));
  });
  afterAll(() => f.handle.close());

  async function reset() {
    await db().delete(jobs).where(like(jobs.id, "k-%"));
    await db().delete(campaignXiboEvents).where(like(campaignXiboEvents.campaignId, "k-%"));
    await db().delete(campaigns).where(like(campaigns.id, "k-%"));
    await db().delete(expressBroadcasts).where(like(expressBroadcasts.id, "k-%"));
  }

  const job = (id: string, clientId: string, type: JobKind, status: Status, minutes: number, payload: Record<string, unknown>): Seed => ({
    id,
    clientId,
    type,
    status,
    payload,
    createdAt: at(minutes),
  });

  /** Fiche (T176) et référence T126 sur les mêmes tâches ; rend la fiche. */
  async function check(clientId: string) {
    const latest = await latestClientStateJobs(db(), f.ctx.admin, clientId);
    expect(latest?.marker).toBe("inactive");
    const reference = await t126WithLaterRemovals(db(), clientId, await trackedRows(db(), clientId));
    expect(latest!.jobs).toEqual(reference);
    return latest!.jobs;
  }

  it("plusieurs échecs du suivi sur le même objet : tous réussis si la dernière tâche est une réussite, tous en échec si c'est l'un d'eux", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      // Objet c1 : trois échecs du suivi, une réussite ensuite.
      job("k-c1-a", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-c1" })),
      job("k-c1-b", A, "sync_campaign", "failed", 1, tracked({ campaignId: "k-c1" })),
      job("k-c1-c", A, "sync_campaign", "failed", 2, tracked({ campaignId: "k-c1" })),
      job("k-c1-ok", A, "sync_campaign", "succeeded", 5, { campaignId: "k-c1" }),
      // Objet b1 : réussite au milieu, le dernier échec du suivi est la dernière tâche.
      job("k-b1-a", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-b1" })),
      job("k-b1-ok", A, "sync_express", "succeeded", 1, { broadcastId: "k-b1" }),
      job("k-b1-b", A, "sync_express", "failed", 2, tracked({ broadcastId: "k-b1" })),
    ]);
    const s = statuses(await check(A));
    expect(s).toEqual({ "k-c1-a": "succeeded", "k-c1-b": "succeeded", "k-c1-c": "succeeded", "k-b1-a": "failed", "k-b1-b": "failed" });
  });

  it("la tâche est elle-même la dernière (seule, ou après une réussite plus ancienne) : laissée en échec", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      job("k-seule-c", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-seule-c" })),
      job("k-seule-e", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-seule-e" })),
      job("k-old-ok", A, "sync_campaign", "succeeded", -30, { campaignId: "k-old" }),
      job("k-old-f", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-old" })),
      job("k-olde-ok", A, "sync_express", "succeeded", -30, { broadcastId: "k-olde" }),
      job("k-olde-f", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-olde" })),
    ]);
    const s = statuses(await check(A));
    expect(s).toEqual({ "k-seule-c": "failed", "k-seule-e": "failed", "k-old-f": "failed", "k-olde-f": "failed" });
  });

  it("dernière tâche active (en attente, en cours, différée) : laissée en échec, y compris pendant un nouvel essai", async () => {
    await reset();
    const { A } = f.ids;
    const seeds: Seed[] = [];
    for (const s of ["pending", "running", "waiting"] as const) {
      seeds.push(job(`k-act-c-${s}-0`, A, "sync_campaign", "failed", 0, tracked({ campaignId: `k-act-c-${s}` })));
      seeds.push(job(`k-act-c-${s}-1`, A, "sync_campaign", "succeeded", 3, { campaignId: `k-act-c-${s}` }));
      seeds.push(job(`k-act-c-${s}-2`, A, "sync_campaign", s, 5, { campaignId: `k-act-c-${s}` }));
      seeds.push(job(`k-act-e-${s}-0`, A, "sync_express", "failed", 0, tracked({ broadcastId: `k-act-e-${s}` })));
      seeds.push(job(`k-act-e-${s}-1`, A, "sync_express", "succeeded", 3, { broadcastId: `k-act-e-${s}` }));
      seeds.push(job(`k-act-e-${s}-2`, A, "sync_express", s, 5, { broadcastId: `k-act-e-${s}` }));
    }
    await insertJobs(db(), seeds);
    const s = statuses(await check(A));
    expect(Object.values(s)).toHaveLength(6);
    expect(Object.values(s).every((v) => v === "failed")).toBe(true);
  });

  it("dernière tâche réussie mais encore dans Xibo : passages de campagne, événement de diffusion, diffusion « à venir » ou « en cours »", async () => {
    await reset();
    const { A, mediaA } = f.ids;
    await db().insert(campaigns).values(
      ["k-x-c-2ev", "k-x-c-1ev", "k-x-c-0ev"].map((id) => ({ ...campaignBase, id, clientId: A, name: id })),
    );
    await db().insert(campaignXiboEvents).values([
      { campaignId: "k-x-c-2ev", xiboEventId: 9_600_001, displayGroupId: 1 },
      { campaignId: "k-x-c-2ev", xiboEventId: 9_600_002, displayGroupId: 2 },
      { campaignId: "k-x-c-1ev", xiboEventId: 9_600_003, displayGroupId: 1 },
    ]);
    const broadcasts: [string, "pending" | "active" | "ended" | "cancelled" | "failed", number | null][] = [
      ["k-x-e-pending", "pending", null],
      ["k-x-e-active", "active", null],
      ["k-x-e-ended-ev", "ended", 9_600_010],
      ["k-x-e-cancelled-ev", "cancelled", 9_600_011],
      ["k-x-e-failed-ev", "failed", 9_600_012],
      ["k-x-e-ended", "ended", null],
      ["k-x-e-cancelled", "cancelled", null],
      ["k-x-e-failed", "failed", null],
    ];
    await db()
      .insert(expressBroadcasts)
      .values(broadcasts.map(([id, status, xiboEventId]) => ({ ...period, id, clientId: A, mediaId: mediaA, status, xiboEventId })));
    const seeds: Seed[] = [];
    // Objets absents de notre base (campagne ou diffusion supprimée) : rien d'enregistré → retirés.
    const campaignIds = ["k-x-c-2ev", "k-x-c-1ev", "k-x-c-0ev", "k-x-c-absente"];
    const broadcastIds = [...broadcasts.map(([id]) => id), "k-x-e-absente"];
    for (const id of campaignIds) {
      seeds.push(job(`${id}-0`, A, "sync_campaign", "failed", 0, tracked({ campaignId: id })));
      seeds.push(job(`${id}-1`, A, "sync_campaign", "succeeded", 5, { campaignId: id }));
    }
    for (const id of broadcastIds) {
      seeds.push(job(`${id}-0`, A, "sync_express", "failed", 0, tracked({ broadcastId: id })));
      seeds.push(job(`${id}-1`, A, "sync_express", "succeeded", 5, { broadcastId: id }));
    }
    await insertJobs(db(), seeds);
    const s = statuses(await check(A));
    expect(s).toEqual({
      "k-x-c-2ev-0": "failed",
      "k-x-c-1ev-0": "failed",
      "k-x-c-0ev-0": "succeeded",
      "k-x-c-absente-0": "succeeded",
      "k-x-e-pending-0": "failed",
      "k-x-e-active-0": "failed",
      "k-x-e-ended-ev-0": "failed",
      "k-x-e-cancelled-ev-0": "failed",
      "k-x-e-failed-ev-0": "failed",
      "k-x-e-ended-0": "succeeded",
      "k-x-e-cancelled-0": "succeeded",
      "k-x-e-failed-0": "succeeded",
      "k-x-e-absente-0": "succeeded",
    });
  });

  it("dernière tâche d'un autre type sur l'objet (publication, diffusion portant la clé de campagne) : ne compte pas", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      job("k-ot-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-ot" })),
      job("k-ot-pub", A, "publish", "succeeded", 5, { campaignId: "k-ot", broadcastId: "k-ot" }),
      job("k-ot-e", A, "sync_express", "succeeded", 6, { campaignId: "k-ot" }),
      job("k-ot-e0", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-ot2" })),
      job("k-ot-c", A, "sync_campaign", "succeeded", 6, { broadcastId: "k-ot2", campaignId: "k-ot2" }),
      job("k-ot-rec", A, "reconcile", "succeeded", 7, { broadcastId: "k-ot2" }),
    ]);
    const s = statuses(await check(A));
    expect(s).toEqual({ "k-ot-c0": "failed", "k-ot-e0": "failed" });
  });

  it("payload sans clé, ou avec les deux clés : seule la clé du type compte, y compris pour « encore dans Xibo »", async () => {
    await reset();
    const { A, mediaA } = f.ids;
    // « k-2k-live » est une diffusion en cours ET une campagne avec passage ; « k-2k-gone » n'est rien.
    await db().insert(campaigns).values({ ...campaignBase, id: "k-2k-live", clientId: A, name: "live" });
    await db().insert(campaignXiboEvents).values({ campaignId: "k-2k-live", xiboEventId: 9_600_100, displayGroupId: 1 });
    await db().insert(expressBroadcasts).values({ ...period, id: "k-2k-live", clientId: A, mediaId: mediaA, status: "active" });
    await insertJobs(db(), [
      job("k-vide-c", A, "sync_campaign", "failed", 0, tracked({})),
      job("k-vide-e", A, "sync_express", "failed", 0, tracked({})),
      // Campagne retirée, mais son payload désigne aussi une diffusion encore en cours : retirée quand même.
      job("k-2k-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-2k-gone", broadcastId: "k-2k-live" })),
      job("k-2k-c1", A, "sync_campaign", "succeeded", 5, { campaignId: "k-2k-gone", broadcastId: "k-2k-live" }),
      // Diffusion retirée, son payload désigne aussi une campagne avec passage : retirée quand même.
      job("k-2k-e0", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-2k-gone", campaignId: "k-2k-live" })),
      job("k-2k-e1", A, "sync_express", "succeeded", 5, { broadcastId: "k-2k-gone", campaignId: "k-2k-live" }),
      // Inverse : la clé du type désigne l'objet encore dans Xibo → en échec.
      job("k-2k-c2", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-2k-live", broadcastId: "k-2k-gone" })),
      job("k-2k-c3", A, "sync_campaign", "succeeded", 5, { campaignId: "k-2k-live" }),
      job("k-2k-e2", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-2k-live", campaignId: "k-2k-gone" })),
      job("k-2k-e3", A, "sync_express", "succeeded", 5, { broadcastId: "k-2k-live" }),
    ]);
    const s = statuses(await check(A));
    expect(s).toEqual({
      "k-vide-c": "failed",
      "k-vide-e": "failed",
      "k-2k-c0": "succeeded",
      "k-2k-e0": "succeeded",
      "k-2k-c2": "failed",
      "k-2k-e2": "failed",
    });
  });

  it("mélange campagnes, diffusions et autres types dans un même suivi : ordre conservé, tâches non touchées à l'identique, quatre lectures", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      job("k-mx-01", A, "publish", "failed", 0, tracked({ campaignId: "k-mx-c", broadcastId: "k-mx-e" })),
      job("k-mx-02", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-mx-c" })),
      job("k-mx-03", A, "prepare_screen", "failed", 1, tracked({ broadcastId: "k-mx-e" })),
      job("k-mx-04", A, "sync_express", "failed", 1, tracked({ broadcastId: "k-mx-e" })),
      job("k-mx-05", A, "sync_campaign", "succeeded", 2, tracked({ campaignId: "k-mx-c2" })),
      job("k-mx-06", A, "sync_express", "pending", 2, tracked({ broadcastId: "k-mx-e2" })),
      job("k-mx-07", A, "reconcile", "failed", 3, tracked({ campaignId: "k-mx-c" })),
      job("k-mx-08", A, "sync_campaign", "failed", 3, tracked({ campaignId: "k-mx-c3" })),
      job("k-mx-l1", A, "sync_campaign", "succeeded", 9, { campaignId: "k-mx-c" }),
      job("k-mx-l2", A, "sync_express", "succeeded", 9, { broadcastId: "k-mx-e" }),
      job("k-mx-l3", A, "sync_campaign", "succeeded", 9, { campaignId: "k-mx-c2" }),
      job("k-mx-l4", A, "sync_express", "succeeded", 9, { broadcastId: "k-mx-e2" }),
    ]);
    const rows = await trackedRows(db(), A);
    logged.length = 0;
    const latest = await latestClientStateJobs(logDb, f.ctx.admin, A);
    const reads = removalReads(logged);
    const out = latest!.jobs;
    expect(out.map((j) => j.id)).toEqual(rows.map((j) => j.id));
    expect(statuses(out)).toEqual({
      "k-mx-01": "failed",
      "k-mx-02": "succeeded",
      "k-mx-03": "failed",
      "k-mx-04": "succeeded",
      "k-mx-05": "succeeded",
      "k-mx-06": "pending",
      "k-mx-07": "failed",
      "k-mx-08": "failed",
    });
    // Seul le statut change ; le reste de chaque tâche est rendu tel quel.
    const original = new Map(rows.map((j) => [j.id, j]));
    for (const j of out) expect({ ...j, status: original.get(j.id)!.status }).toEqual(original.get(j.id));
    expect(reads.map((r) => r.name)).toEqual(["dernière campagne", "dernière diffusion", "diffusions dans Xibo", "campagnes dans Xibo"]);
    // Les identifiants lus : seulement ceux des tâches de campagne / diffusion en échec, une fois chacun.
    const idsIn = (name: string) => reads.find((r) => r.name === name)!.params.filter((p) => typeof p === "string" && p.startsWith("k-mx"));
    expect([...idsIn("dernière campagne")].sort()).toEqual(["k-mx-c", "k-mx-c3"]);
    expect(idsIn("dernière diffusion")).toEqual(["k-mx-e"]);
    expect(idsIn("diffusions dans Xibo")).toEqual(["k-mx-e"]);
    expect([...idsIn("campagnes dans Xibo")].sort()).toEqual(["k-mx-c", "k-mx-c3"]);
    expect(out).toEqual(await t126WithLaterRemovals(db(), A, rows));
  });

  it("isolation stricte : un autre client avec les mêmes identifiants d'objet (tâches, campagne, diffusion) ne change rien", async () => {
    await reset();
    const { A, B, mediaB } = f.ids;
    // Les objets « k-iso » appartiennent à B et sont encore dans Xibo chez B.
    await db().insert(campaigns).values({ ...campaignBase, id: "k-iso", clientId: B, name: "iso" });
    await db().insert(campaignXiboEvents).values({ campaignId: "k-iso", xiboEventId: 9_600_200, displayGroupId: 1 });
    await db().insert(expressBroadcasts).values({ ...period, id: "k-iso", clientId: B, mediaId: mediaB, status: "active", xiboEventId: 9_600_201 });
    await insertJobs(db(), [
      // A : échecs du suivi, réussite ensuite chez A ; B a des échecs plus récents sur les mêmes identifiants.
      job("k-iso-A-c0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-iso" })),
      job("k-iso-A-c1", A, "sync_campaign", "succeeded", 5, { campaignId: "k-iso" }),
      job("k-iso-A-e0", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-iso" })),
      job("k-iso-A-e1", A, "sync_express", "succeeded", 5, { broadcastId: "k-iso" }),
      job("k-iso-B-c9", B, "sync_campaign", "failed", 9, tracked({ campaignId: "k-iso" })),
      job("k-iso-B-e9", B, "sync_express", "failed", 9, tracked({ broadcastId: "k-iso" })),
      // A : échec du suivi sans réussite chez A, mais réussite plus récente chez B.
      job("k-iso-A-c2-0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "k-iso-2" })),
      job("k-iso-B-c2-1", B, "sync_campaign", "succeeded", 9, { campaignId: "k-iso-2" }),
      job("k-iso-A-e2-0", A, "sync_express", "failed", 0, tracked({ broadcastId: "k-iso-2" })),
      job("k-iso-B-e2-1", B, "sync_express", "succeeded", 9, { broadcastId: "k-iso-2" }),
    ]);
    logged.length = 0;
    const a = await latestClientStateJobs(logDb, f.ctx.admin, A);
    const readsA = removalReads(logged);
    logged.length = 0;
    const b = await latestClientStateJobs(logDb, f.ctx.admin, B);
    const readsB = removalReads(logged);
    // A : la campagne et la diffusion « k-iso » sont à B : rien n'est enregistré chez A → retirées.
    expect(statuses(a!.jobs)).toEqual({
      "k-iso-A-c0": "succeeded",
      "k-iso-A-e0": "succeeded",
      "k-iso-A-c2-0": "failed",
      "k-iso-A-e2-0": "failed",
    });
    // B : ses propres échecs sont les dernières tâches chez B → en échec.
    expect(statuses(b!.jobs)).toEqual({ "k-iso-B-c9": "failed", "k-iso-B-e9": "failed" });
    expect(a!.jobs.every((j) => j.clientId === A)).toBe(true);
    expect(b!.jobs.every((j) => j.clientId === B)).toBe(true);
    for (const [reads, me, other] of [
      [readsA, A, B],
      [readsB, B, A],
    ] as const) {
      expect(reads).toHaveLength(4);
      for (const { params } of reads) {
        expect(params).toContain(me);
        expect(params).not.toContain(other);
      }
    }
    expect(a!.jobs).toEqual(await t126WithLaterRemovals(db(), A, await trackedRows(db(), A)));
    expect(b!.jobs).toEqual(await t126WithLaterRemovals(db(), B, await trackedRows(db(), B)));
  });
});
