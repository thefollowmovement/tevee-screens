// T126 : fiche d'un client désactivé, « retraits faits depuis l'arrêt »
// (`withLaterRemovals`, T58a). La dernière tâche de chaque campagne et de
// chaque diffusion est lue en deux fois (une lecture par type) pour que la
// base passe par un index au lieu de relire toutes les tâches du client.
//   1. Même résultat que l'ancienne lecture (copiée ci-dessous comme référence)
//      sur un jeu varié, pour deux clients.
//   2. Un identifiant de campagne égal à un identifiant de diffusion ne mélange
//      rien (l'ancienne lecture les mélangeait ; impossible avec de vrais
//      identifiants, tirés au hasard).
//   3. Plan choisi par la base (EXPLAIN) : index T56 pour les diffusions.
//   4. Isolation : un client ne voit jamais les tâches d'un autre.
// Dates : seulement des écarts entre tâches ; rien ne dépend de l'heure.
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import type { Executor } from "@/server/auth/context";
import { AccessDeniedError } from "@/server/auth/errors";
import { campaignXiboEvents, campaigns, clients, expressBroadcasts, jobs } from "@/server/db/schema";
import type { Database } from "@/server/db";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import type { Job } from "./jobs";
import { CLIENT_STATE_AT_KEY, CLIENT_STATE_KEY, latestClientStateJobs } from "./client-state";

const AT = "2026-12-01T10:00:00.000Z";
const T0 = Date.parse(AT);
const MIN = 60_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN);

/** Ancienne lecture (avant T126), copiée telle quelle : la référence. */
async function oldWithLaterRemovals(tx: Executor, clientId: string, rows: readonly Job[]): Promise<Job[]> {
  const objectOf = (j: Pick<Job, "type" | "payload">) => {
    const id = j.type === "sync_campaign" ? j.payload.campaignId : j.type === "sync_express" ? j.payload.broadcastId : null;
    return typeof id === "string" ? id : null;
  };
  const failed = rows.filter((j) => j.status === "failed" && objectOf(j) !== null);
  if (failed.length === 0) return [...rows];
  const ids = [...new Set(failed.map((j) => objectOf(j)!))];
  const objectKey = sql<string>`(CASE ${jobs.type}
    WHEN 'sync_campaign' THEN ${jobs.payload} ->> 'campaignId'
    WHEN 'sync_express' THEN ${jobs.payload} ->> 'broadcastId' END)`;
  const last = await tx
    .selectDistinctOn([objectKey], { id: jobs.id, status: jobs.status, objectId: objectKey })
    .from(jobs)
    .where(and(eq(jobs.clientId, clientId), inArray(objectKey, ids)))
    .orderBy(objectKey, desc(jobs.createdAt), desc(jobs.id));
  const liveBroadcasts = await tx
    .select({ id: expressBroadcasts.id })
    .from(expressBroadcasts)
    .where(
      and(
        eq(expressBroadcasts.clientId, clientId),
        inArray(expressBroadcasts.id, ids),
        or(inArray(expressBroadcasts.status, ["pending", "active"]), isNotNull(expressBroadcasts.xiboEventId)),
      ),
    );
  const liveCampaigns = await tx
    .selectDistinct({ id: campaigns.id })
    .from(campaigns)
    .innerJoin(campaignXiboEvents, eq(campaignXiboEvents.campaignId, campaigns.id))
    .where(and(eq(campaigns.clientId, clientId), inArray(campaigns.id, ids)));
  const stillInXibo = new Set([...liveBroadcasts, ...liveCampaigns].map((r) => r.id));
  const lastOf = new Map(last.map((l) => [l.objectId, l]));
  return rows.map((j): Job => {
    const id = objectOf(j);
    const latest = id !== null ? lastOf.get(id) : undefined;
    const removed =
      j.status === "failed" && latest !== undefined && latest.id !== j.id && latest.status === "succeeded" && !stillInXibo.has(id!);
    return removed ? { ...j, status: "succeeded" } : j;
  });
}

type Status = "failed" | "succeeded" | "pending";
interface Seed {
  id: string;
  clientId: string;
  type: "sync_campaign" | "sync_express" | "publish" | "screenshot";
  status: Status;
  payload: Record<string, unknown>;
  createdAt: Date;
}

/** Tâche du suivi de la désactivation (marqueur « inactive » à `AT`). */
const tracked = (payload: Record<string, unknown>) => ({ ...payload, [CLIENT_STATE_KEY]: "inactive", [CLIENT_STATE_AT_KEY]: AT });

async function insertJobs(db: Database, seeds: Seed[]) {
  await db.insert(jobs).values(seeds.map((s) => ({ ...s, payload: s.payload })));
}

/** Statut de chaque tâche de campagne ou de diffusion du dernier suivi, nouvelle lecture. */
async function statusesNow(f: Fixture, db: Database, clientId: string) {
  const latest = await latestClientStateJobs(db, f.ctx.admin, clientId);
  expect(latest?.marker).toBe("inactive");
  return Object.fromEntries(
    latest!.jobs.filter((j) => j.type === "sync_campaign" || j.type === "sync_express").map((j) => [j.id, j.status]),
  );
}

/** Même chose avec l'ancienne lecture, appliquée aux tâches du même suivi. */
async function statusesBefore(db: Database, clientId: string) {
  const rows = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.clientId, clientId),
        sql`${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text = ${AT}`,
        sql`${jobs.payload} ->> ${CLIENT_STATE_KEY}::text = 'inactive'`,
        inArray(jobs.type, ["sync_campaign", "sync_express"]),
      ),
    )
    .orderBy(jobs.createdAt, jobs.id);
  const result = await oldWithLaterRemovals(db, clientId, rows);
  return Object.fromEntries(result.map((j) => [j.id, j.status]));
}

describe("même résultat que l'ancienne lecture, type par type", () => {
  let f: Fixture;
  const db = () => f.handle.db;

  beforeAll(async () => {
    f = await createFixture();
    const { A, B, mediaA, mediaB } = f.ids;
    await db().update(clients).set({ active: false }).where(inArray(clients.id, [A, B]));
    const campaignBase = {
      frequency: "daily" as const,
      allDay: false,
      startTime: "08:00",
      endTime: "11:00",
      startDate: "2026-11-23",
      mode: "replace" as const,
    };
    const campaignIds = ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "shared-1", "shared-2", "shared-3"];
    await db()
      .insert(campaigns)
      .values([
        ...campaignIds.map((id) => ({ ...campaignBase, id: `t126-${id}`, clientId: A, name: id })),
        { ...campaignBase, id: "t126-cB", clientId: B, name: "cB" },
      ]);
    // Encore dans Xibo : c2 (et shared-3, pour l'essai « identifiant partagé »).
    await db().insert(campaignXiboEvents).values([
      { campaignId: "t126-c2", xiboEventId: 12601, displayGroupId: 1 },
      { campaignId: "t126-shared-3", xiboEventId: 12602, displayGroupId: 1 },
    ]);
    const period = { startsAt: at(-120), endsAt: at(-60) };
    const ended = { ...period, mediaId: mediaA, status: "ended" as const };
    await db()
      .insert(expressBroadcasts)
      .values([
        { ...ended, id: "t126-b1", clientId: A },
        { ...ended, id: "t126-b2", clientId: A, status: "active" },
        { ...ended, id: "t126-b3", clientId: A, xiboEventId: 12603 },
        { ...ended, id: "t126-b4", clientId: A },
        { ...ended, id: "t126-b5", clientId: A },
        { ...ended, id: "t126-b6", clientId: A },
        { ...ended, id: "t126-b7", clientId: A },
        { ...ended, id: "t126-b8", clientId: A },
        { ...ended, id: "t126-b9", clientId: A, status: "failed" },
        { ...ended, id: "t126-b10", clientId: A, status: "pending" },
        { ...ended, id: "t126-shared-1", clientId: A },
        { ...ended, id: "t126-shared-2", clientId: A },
        { ...ended, id: "t126-shared-3", clientId: A },
        { ...ended, id: "t126-bB", clientId: B, mediaId: mediaB },
      ]);

    const c = (id: string, clientId: string, status: Status, minutes: number, payload: Record<string, unknown>): Seed => ({
      id,
      clientId,
      type: "sync_campaign",
      status,
      payload,
      createdAt: at(minutes),
    });
    const e = (id: string, clientId: string, status: Status, minutes: number, payload: Record<string, unknown>): Seed => ({
      id,
      clientId,
      type: "sync_express",
      status,
      payload,
      createdAt: at(minutes),
    });
    await insertJobs(db(), [
      // Campagnes de A.
      // c1 : arrêt raté, réussi ensuite, plus rien dans Xibo → compte comme réussi.
      c("j-c1-0", A, "failed", 0, tracked({ campaignId: "t126-c1" })),
      c("j-c1-1", A, "succeeded", 5, { campaignId: "t126-c1" }),
      // c2 : réussi ensuite mais encore dans Xibo → reste en échec.
      c("j-c2-0", A, "failed", 0, tracked({ campaignId: "t126-c2" })),
      c("j-c2-1", A, "succeeded", 5, { campaignId: "t126-c2" }),
      // c3 : nouvel essai en échec.
      c("j-c3-0", A, "failed", 0, tracked({ campaignId: "t126-c3" })),
      c("j-c3-1", A, "failed", 5, { campaignId: "t126-c3" }),
      // c4 : réussi puis de nouveau en échec (la dernière compte), et un essai en cours.
      c("j-c4-0", A, "failed", 0, tracked({ campaignId: "t126-c4" })),
      c("j-c4-1", A, "succeeded", 5, { campaignId: "t126-c4" }),
      c("j-c4-2", A, "failed", 10, { campaignId: "t126-c4" }),
      // c5 / c6 : même date de création, départagées par l'identifiant (décroissant).
      c("j-c5-0", A, "failed", 0, tracked({ campaignId: "t126-c5" })),
      c("j-c5-z", A, "succeeded", 0, { campaignId: "t126-c5" }),
      c("j-c6-0", A, "failed", 0, tracked({ campaignId: "t126-c6" })),
      c("j-c6-", A, "succeeded", 0, { campaignId: "t126-c6" }),
      // c7 : tâches d'un autre type avec le même identifiant, et une tâche de
      // diffusion dont le payload porte aussi ce `campaignId` → ne comptent pas.
      c("j-c7-0", A, "failed", 0, tracked({ campaignId: "t126-c7" })),
      { id: "j-c7-pub", clientId: A, type: "publish", status: "succeeded", payload: { campaignId: "t126-c7" }, createdAt: at(5) },
      { id: "j-c7-shot", clientId: A, type: "screenshot", status: "succeeded", payload: { campaignId: "t126-c7", broadcastId: "t126-c7" }, createdAt: at(6) },
      e("j-c7-exp", A, "succeeded", 7, { campaignId: "t126-c7", broadcastId: "t126-autre" }),
      // c8 : réussite chez un AUTRE client (payload sans garantie) → ne compte pas.
      c("j-c8-0", A, "failed", 0, tracked({ campaignId: "t126-c8" })),
      c("j-c8-B", B, "succeeded", 5, { campaignId: "t126-c8" }),
      // c9 : déjà réussi dans le suivi, et un essai en attente.
      c("j-c9-0", A, "succeeded", 0, tracked({ campaignId: "t126-c9" })),
      c("j-c9-1", A, "pending", 5, { campaignId: "t126-c9" }),
      // Diffusions de A.
      // b1 : retrait raté puis réussi (essai automatique), finie, plus d'événement → réussi.
      e("j-b1-0", A, "failed", 0, tracked({ broadcastId: "t126-b1" })),
      e("j-b1-1", A, "succeeded", 5, { broadcastId: "t126-b1", afterFailure: true }),
      // b2 : encore « en cours » → reste en échec ; b3 : événement encore enregistré → idem.
      e("j-b2-0", A, "failed", 0, tracked({ broadcastId: "t126-b2" })),
      e("j-b2-1", A, "succeeded", 5, { broadcastId: "t126-b2" }),
      e("j-b3-0", A, "failed", 0, tracked({ broadcastId: "t126-b3" })),
      e("j-b3-1", A, "succeeded", 5, { broadcastId: "t126-b3" }),
      // b4 : nouvel essai en échec, puis un autre en cours.
      e("j-b4-0", A, "failed", 0, tracked({ broadcastId: "t126-b4" })),
      e("j-b4-1", A, "failed", 5, { broadcastId: "t126-b4" }),
      e("j-b4-2", A, "pending", 10, { broadcastId: "t126-b4" }),
      // b5 / b6 : même date de création.
      e("j-b5-0", A, "failed", 0, tracked({ broadcastId: "t126-b5" })),
      e("j-b5-z", A, "succeeded", 0, { broadcastId: "t126-b5" }),
      e("j-b6-0", A, "failed", 0, tracked({ broadcastId: "t126-b6" })),
      e("j-b6-", A, "succeeded", 0, { broadcastId: "t126-b6" }),
      // b7 : autres types avec le même identifiant (dont une tâche de campagne
      // dont le payload porte ce `broadcastId`) → ne comptent pas.
      e("j-b7-0", A, "failed", 0, tracked({ broadcastId: "t126-b7" })),
      { id: "j-b7-pub", clientId: A, type: "publish", status: "succeeded", payload: { broadcastId: "t126-b7" }, createdAt: at(5) },
      c("j-b7-camp", A, "succeeded", 6, { broadcastId: "t126-b7", campaignId: "t126-autre" }),
      // b8 : réussite chez un autre client.
      e("j-b8-0", A, "failed", 0, tracked({ broadcastId: "t126-b8" })),
      e("j-b8-B", B, "succeeded", 5, { broadcastId: "t126-b8" }),
      // b9 : diffusion « en échec » au lancement, retrait raté puis réussi → réussi (T89).
      e("j-b9-0", A, "failed", 0, tracked({ broadcastId: "t126-b9", afterFailure: true })),
      e("j-b9-1", A, "succeeded", 5, { broadcastId: "t126-b9", afterFailure: true }),
      // b10 : « à venir » chez nous → encore dans Xibo, reste en échec.
      e("j-b10-0", A, "failed", 0, tracked({ broadcastId: "t126-b10" })),
      e("j-b10-1", A, "succeeded", 5, { broadcastId: "t126-b10" }),
      // shared-1 : campagne et diffusion de même identifiant, sans désaccord
      // possible (chacune a sa propre réussite après l'échec).
      c("j-s1-c0", A, "failed", 0, tracked({ campaignId: "t126-shared-1" })),
      e("j-s1-e0", A, "failed", 1, tracked({ broadcastId: "t126-shared-1" })),
      e("j-s1-e1", A, "succeeded", 5, { broadcastId: "t126-shared-1" }),
      c("j-s1-c1", A, "succeeded", 6, { campaignId: "t126-shared-1" }),
      // Une tâche du suivi sans identifiant exploitable : laissée telle quelle.
      c("j-sans-id", A, "failed", 0, tracked({ campaignId: 42 })),
      // Client B : son suivi à lui ; les réussites de A sur ses objets ne comptent pas.
      c("j-cB-0", B, "failed", 0, tracked({ campaignId: "t126-cB" })),
      c("j-cB-A", A, "succeeded", 5, { campaignId: "t126-cB" }),
      e("j-bB-0", B, "failed", 0, tracked({ broadcastId: "t126-bB" })),
      e("j-bB-1", B, "succeeded", 5, { broadcastId: "t126-bB" }),
    ]);
  });
  afterAll(() => f.handle.close());

  it("client A : chaque tâche a le même statut qu'avec l'ancienne lecture", async () => {
    const now = await statusesNow(f, db(), f.ids.A);
    expect(now).toEqual(await statusesBefore(db(), f.ids.A));
    // Le jeu couvre bien les deux issues, pour les deux genres d'objets.
    expect(now).toMatchObject({
      "j-c1-0": "succeeded",
      "j-c2-0": "failed",
      "j-c3-0": "failed",
      "j-c4-0": "failed",
      "j-c5-0": "succeeded",
      "j-c6-0": "failed",
      "j-c7-0": "failed",
      "j-c8-0": "failed",
      "j-c9-0": "succeeded",
      "j-b1-0": "succeeded",
      "j-b2-0": "failed",
      "j-b3-0": "failed",
      "j-b4-0": "failed",
      "j-b5-0": "succeeded",
      "j-b6-0": "failed",
      "j-b7-0": "failed",
      "j-b8-0": "failed",
      "j-b9-0": "succeeded",
      "j-b10-0": "failed",
      "j-s1-c0": "succeeded",
      "j-s1-e0": "succeeded",
      "j-sans-id": "failed",
    });
    // Seules les tâches du suivi sont rendues (pas les essais suivants, ni celles de B).
    expect(Object.keys(now)).not.toContain("j-c1-1");
    expect(Object.keys(now)).not.toContain("j-cB-0");
  });

  it("client B : même résultat qu'avant, et jamais les tâches de A", async () => {
    const now = await statusesNow(f, db(), f.ids.B);
    expect(now).toEqual(await statusesBefore(db(), f.ids.B));
    // La réussite « j-cB-A » est une tâche de A : la campagne de B reste en échec.
    expect(now).toEqual({ "j-cB-0": "failed", "j-bB-0": "succeeded" });
  });

  it("identifiant partagé entre une campagne et une diffusion : chaque genre ne regarde que ses tâches", async () => {
    // Ce cas ne peut pas arriver avec de vrais identifiants (tirés au hasard
    // dans les deux tables) ; l'ancienne lecture mélangeait alors les deux.
    await insertJobs(db(), [
      // shared-2 : la campagne n'a qu'un échec ; seule la diffusion a réussi depuis.
      { id: "j-s2-c0", clientId: f.ids.A, type: "sync_campaign", status: "failed", payload: tracked({ campaignId: "t126-shared-2" }), createdAt: at(0) },
      { id: "j-s2-e1", clientId: f.ids.A, type: "sync_express", status: "succeeded", payload: { broadcastId: "t126-shared-2" }, createdAt: at(5) },
      // shared-3 : la diffusion est retirée ; la campagne de même identifiant est encore dans Xibo.
      { id: "j-s3-e0", clientId: f.ids.A, type: "sync_express", status: "failed", payload: tracked({ broadcastId: "t126-shared-3" }), createdAt: at(0) },
      { id: "j-s3-e1", clientId: f.ids.A, type: "sync_express", status: "succeeded", payload: { broadcastId: "t126-shared-3" }, createdAt: at(5) },
    ]);
    try {
      const now = await statusesNow(f, db(), f.ids.A);
      expect(now["j-s2-c0"]).toBe("failed");
      expect(now["j-s3-e0"]).toBe("succeeded");
      // Témoin : l'ancienne lecture mélangeait (réussite de la diffusion prise
      // pour la campagne ; campagne dans Xibo prise pour la diffusion).
      const before = await statusesBefore(db(), f.ids.A);
      expect(before["j-s2-c0"]).toBe("succeeded");
      expect(before["j-s3-e0"]).toBe("failed");
      // Tout le reste est identique.
      const others = (s: Record<string, string>) =>
        Object.fromEntries(Object.entries(s).filter(([id]) => id !== "j-s2-c0" && id !== "j-s3-e0"));
      expect(others(now)).toEqual(others(before));
    } finally {
      await db().delete(jobs).where(inArray(jobs.id, ["j-s2-c0", "j-s2-e1", "j-s3-e0", "j-s3-e1"]));
    }
  });

  it("seulement l'équipe Tevee (admin global) : un gérant ou l'admin dans l'espace d'un client est refusé", async () => {
    await expect(latestClientStateJobs(db(), f.ctx.a, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(latestClientStateJobs(db(), f.ctx.b, f.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(latestClientStateJobs(db(), f.ctx.adminAsA, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
  });
});

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Filter?: string;
  "Join Filter"?: string;
  Plans?: PlanNode[];
}
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

describe("plan choisi par la base (EXPLAIN) avec un gros historique", () => {
  let f: Fixture;
  const logged: LoggedQuery[] = [];
  let pglite: ReturnType<typeof withQueryLog>;

  beforeAll(async () => {
    f = await createFixture();
    const { db } = f.handle;
    pglite = withQueryLog(db, logged);
    const A = f.ids.A;
    await db.update(clients).set({ active: false }).where(eq(clients.id, A));
    // Historique de A : 6 000 diffusions finies avec deux tâches chacune,
    // 300 campagnes avec 10 tâches chacune, et 10 000 publications.
    await db.execute(sql`
      INSERT INTO express_broadcasts (id, client_id, media_id, starts_at, ends_at, status)
      SELECT 't126p-b' || n, ${A}, ${f.ids.mediaA}, now() - n * interval '2 hours', now() - n * interval '2 hours' + interval '1 hour', 'ended'::express_status
      FROM generate_series(1, 6000) n`);
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT 't126p-b' || n || '-' || k, ${A}, 'sync_express', 'succeeded'::job_status,
        jsonb_build_object('broadcastId', 't126p-b' || n), now() - n * interval '2 hours' + k * interval '1 hour'
      FROM generate_series(1, 6000) n, generate_series(0, 1) k`);
    await db.execute(sql`
      INSERT INTO campaigns (id, client_id, name, frequency, all_day, start_time, end_time, start_date, mode)
      SELECT 't126p-c' || n, ${A}, 'c' || n, 'daily', false, '08:00', '11:00', '2026-11-23', 'replace'
      FROM generate_series(1, 300) n`);
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT 't126p-c' || n || '-' || k, ${A}, 'sync_campaign', 'succeeded'::job_status,
        jsonb_build_object('campaignId', 't126p-c' || n), now() - n * interval '2 hours' + k * interval '1 minute'
      FROM generate_series(1, 300) n, generate_series(0, 9) k`);
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT 't126p-p' || n, ${A}, 'publish', 'succeeded'::job_status, jsonb_build_object('screenId', ${f.ids.screenA}::text), now() - n * interval '1 minute'
      FROM generate_series(1, 10000) n`);
    // Le suivi de la désactivation : 20 retraits de diffusions et 5 de campagnes en échec.
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT 't126p-arret-b' || n, ${A}, 'sync_express', 'failed'::job_status,
        jsonb_build_object('broadcastId', 't126p-b' || n, ${CLIENT_STATE_KEY}::text, 'inactive', ${CLIENT_STATE_AT_KEY}::text, ${AT}::text),
        now() - n * interval '2 hours' + interval '30 minutes'
      FROM generate_series(1, 20) n`);
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT 't126p-arret-c' || n, ${A}, 'sync_campaign', 'failed'::job_status,
        jsonb_build_object('campaignId', 't126p-c' || n, ${CLIENT_STATE_KEY}::text, 'inactive', ${CLIENT_STATE_AT_KEY}::text, ${AT}::text),
        now() - n * interval '2 hours' + interval '30 seconds'
      FROM generate_series(1, 5) n`);
    await db.execute(sql`ANALYZE`);
  });
  afterAll(() => f.handle.close());

  /** Plan des requêtes « dernière tâche par objet » envoyées par la fiche, par genre d'objet. */
  async function plans() {
    logged.length = 0;
    const latest = await latestClientStateJobs(pglite.db, f.ctx.admin, f.ids.A);
    const sent = logged.filter(
      ({ query }) => /^select distinct on/i.test(query) && /->> '(broadcastId|campaignId)'/.test(query),
    );
    const result: { key: "broadcastId" | "campaignId"; plan: PlanNode[] }[] = [];
    for (const { query, params } of sent) {
      const { rows } = await pglite.client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${query}`, params);
      const key = query.includes("'broadcastId'") ? "broadcastId" : "campaignId";
      result.push({ key, plan: nodes(rows[0]!["QUERY PLAN"][0]!.Plan) });
    }
    return { latest, result };
  }

  it("diffusions : index T56 ; campagnes : un index, jamais toutes les tâches du client relues", async () => {
    const { latest, result } = await plans();
    // Retraits rattrapés depuis par une tâche réussie : tous comptent comme réussis.
    expect(latest!.jobs.filter((j) => j.id.startsWith("t126p-arret-")).map((j) => j.status)).toEqual(Array(25).fill("succeeded"));
    expect(result.map((r) => r.key).sort()).toEqual(["broadcastId", "campaignId"]);
    const broadcasts = result.find((r) => r.key === "broadcastId")!.plan;
    expect(broadcasts.map((n) => n["Index Name"])).toContain("jobs_client_broadcast_type_idx");
    // Comme `expectIndexed` (T56) : la diffusion n'est jamais triée après coup.
    const sortedAfter = (n: PlanNode) =>
      (n["Relation Name"] === "jobs" && n.Filter?.includes("'broadcastId'")) || n["Join Filter"]?.includes("'broadcastId'");
    expect(broadcasts.filter(sortedAfter)).toEqual([]);
    for (const { plan } of result) {
      expect(plan.filter((n) => n["Relation Name"] === "jobs" && n["Node Type"] === "Seq Scan")).toEqual([]);
    }
    // Témoin : avec la clé CASE d'avant T126, l'index T56 ne pouvait pas servir.
    const tracked = await pglite.db.select().from(jobs).where(sql`${jobs.id} LIKE 't126p-arret-%'`);
    logged.length = 0;
    await oldWithLaterRemovals(pglite.db, f.ids.A, tracked);
    const old = logged.find(({ query }) => /^select distinct on/i.test(query))!;
    const { rows } = await pglite.client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${old.query}`, old.params);
    expect(nodes(rows[0]!["QUERY PLAN"][0]!.Plan).map((n) => n["Index Name"])).not.toContain("jobs_client_broadcast_type_idx");
  });

  it("pas de diffusion en échec dans le suivi : aucune lecture des tâches de diffusion (et inversement)", async () => {
    await f.handle.db.execute(sql`UPDATE jobs SET status = 'succeeded' WHERE id LIKE 't126p-arret-b%'`);
    try {
      expect((await plans()).result.map((r) => r.key)).toEqual(["campaignId"]);
    } finally {
      await f.handle.db.execute(sql`UPDATE jobs SET status = 'failed' WHERE id LIKE 't126p-arret-b%'`);
    }
    await f.handle.db.execute(sql`UPDATE jobs SET status = 'succeeded' WHERE id LIKE 't126p-arret-c%'`);
    try {
      expect((await plans()).result.map((r) => r.key)).toEqual(["broadcastId"]);
    } finally {
      await f.handle.db.execute(sql`UPDATE jobs SET status = 'failed' WHERE id LIKE 't126p-arret-c%'`);
    }
  });

  it("isolation : un autre client désactivé ne voit aucune de ces tâches", async () => {
    const { B } = f.ids;
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, B));
    await f.handle.db.insert(jobs).values({
      id: "t126p-arret-B",
      clientId: B,
      type: "sync_express",
      status: "failed",
      payload: { broadcastId: "t126p-b1", [CLIENT_STATE_KEY]: "inactive", [CLIENT_STATE_AT_KEY]: AT },
      createdAt: new Date(),
    });
    const latest = await latestClientStateJobs(f.handle.db, f.ctx.admin, B);
    // Les réussites de A sur « t126p-b1 » ne comptent pas pour B.
    expect(latest!.jobs.map((j) => [j.id, j.status])).toEqual([["t126p-arret-B", "failed"]]);
  });
});
