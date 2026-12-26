// T126 (QA) : cas limites de `withLaterRemovals` (fiche d'un client désactivé,
// « retraits faits depuis l'arrêt »), lue maintenant en deux fois (une lecture
// par type) au lieu d'une clé CASE.
//   1. Jeux tirés au hasard (graine fixe) : la nouvelle lecture rend
//      exactement les mêmes tâches que l'ancienne (copiée ci-dessous), pour
//      deux clients, avec des campagnes seules, des diffusions seules ou les
//      deux ; et une lecture « dernière tâche » n'est envoyée que s'il y a un
//      objet de ce genre en échec.
//   2. Liste vide, beaucoup d'identifiants, même milliseconde, payload sans la
//      clé ou avec une valeur qui n'est pas du texte.
//   3. Client réactivé (suivi « actif ») : rien n'est réécrit.
//   4. Isolation stricte entre deux clients ; gérants et admin dans l'espace
//      d'un client refusés.
// Les identifiants de campagne et de diffusion sont tirés dans deux réserves
// distinctes : le seul écart assumé (identifiant commun aux deux genres) est
// couvert par `client-state.t126.test.ts`.
// Dates : seulement des écarts entre tâches ; rien ne dépend de l'heure.
import { and, desc, eq, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import type { AccessContext, Executor } from "@/server/auth/context";
import { AccessDeniedError, NotFoundError } from "@/server/auth/errors";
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

type Status = "pending" | "running" | "succeeded" | "failed" | "waiting";
type JobKind = "sync_campaign" | "sync_express" | "publish";
interface Seed {
  id: string;
  clientId: string;
  type: JobKind;
  status: Status;
  payload: Record<string, unknown>;
  createdAt: Date;
}

const trackedWith = (marker: "inactive" | "active", payload: Record<string, unknown>) => ({
  ...payload,
  [CLIENT_STATE_KEY]: marker,
  [CLIENT_STATE_AT_KEY]: AT,
});
const tracked = (payload: Record<string, unknown>) => trackedWith("inactive", payload);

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

/** Tâches du dernier suivi du client, triées comme la fiche. */
async function trackedRows(db: Database, clientId: string, marker: "inactive" | "active" = "inactive") {
  return db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.clientId, clientId),
        sql`${jobs.payload} ->> ${CLIENT_STATE_AT_KEY}::text = ${AT}`,
        sql`${jobs.payload} ->> ${CLIENT_STATE_KEY}::text = ${marker}`,
      ),
    )
    .orderBy(jobs.createdAt, jobs.id);
}

const byId = (list: readonly Job[]) => [...list].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
const statuses = (list: readonly Job[]) => Object.fromEntries(list.map((j) => [j.id, j.status]));

/** Nouvelle lecture (fiche) et ancienne lecture appliquée aux mêmes tâches : objets complets. */
async function compare(f: Fixture, db: Database, clientId: string) {
  const latest = await latestClientStateJobs(db, f.ctx.admin, clientId);
  expect(latest?.marker).toBe("inactive");
  const before = await oldWithLaterRemovals(db, clientId, await trackedRows(db, clientId));
  return { now: latest!.jobs, before };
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

describe("jeux tirés au hasard (graine fixe) : identique à l'ancienne lecture", () => {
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
    await db().delete(jobs).where(like(jobs.id, "q-%"));
    await db().delete(campaignXiboEvents).where(like(campaignXiboEvents.campaignId, "q-%"));
    await db().delete(campaigns).where(like(campaigns.id, "q-%"));
    await db().delete(expressBroadcasts).where(like(expressBroadcasts.id, "q-%"));
  }

  const TRIALS = 150;

  it(`${TRIALS} jeux : mêmes tâches, mêmes statuts, et une lecture par genre seulement si besoin`, async () => {
    const rnd = seeded(126_2026);
    const int = (n: number) => Math.floor(rnd() * n);
    const pick = <T,>(arr: readonly T[]): T => arr[int(arr.length)]!;
    const statusPool: Status[] = ["failed", "failed", "failed", "succeeded", "succeeded", "pending", "running", "waiting"];
    // Essais suivants : plus souvent réussis, pour couvrir les deux issues.
    const laterPool: Status[] = ["succeeded", "succeeded", "succeeded", "failed", "failed", "pending", "running", "waiting"];
    const expressPool = ["pending", "active", "ended", "ended", "ended", "cancelled", "failed"] as const;
    const oddPayloads: Record<string, unknown>[] = [{}, { campaignId: 42 }, { campaignId: null }, { campaignId: true }, { campaignId: ["x"] }, { campaignId: { id: "x" } }];
    const oddExpress: Record<string, unknown>[] = [{}, { broadcastId: 7 }, { broadcastId: null }, { broadcastId: false }];
    let eventId = 9_000_000;
    let flipped = 0;
    let keptFailed = 0;
    const modesSeen = new Set<string>();

    for (let t = 0; t < TRIALS; t++) {
      await clean();
      const mode = pick(["mixte", "campagnes", "diffusions", "aucun"] as const);
      modesSeen.add(mode);
      const { A, B, mediaA, mediaB } = f.ids;
      const owners = [A, B];
      const objects: { id: string; owner: string; kind: "campaign" | "broadcast" }[] = [];
      for (const owner of owners) {
        const nc = mode === "mixte" || mode === "campagnes" ? 1 + int(5) : 0;
        const nb = mode === "mixte" || mode === "diffusions" ? 1 + int(5) : 0;
        const tag = owner === A ? "a" : "b";
        for (let i = 0; i < nc; i++) objects.push({ id: `q-${t}-c${tag}${i}`, owner, kind: "campaign" });
        for (let i = 0; i < nb; i++) objects.push({ id: `q-${t}-b${tag}${i}`, owner, kind: "broadcast" });
      }
      const camps = objects.filter((o) => o.kind === "campaign");
      const bcs = objects.filter((o) => o.kind === "broadcast");
      if (camps.length > 0) {
        await db().insert(campaigns).values(camps.map((o) => ({ ...campaignBase, id: o.id, clientId: o.owner, name: o.id })));
        const events = camps.flatMap((o) =>
          rnd() < 0.25 ? Array.from({ length: 1 + int(2) }, () => ({ campaignId: o.id, xiboEventId: eventId++, displayGroupId: 1 })) : [],
        );
        if (events.length > 0) await db().insert(campaignXiboEvents).values(events);
      }
      if (bcs.length > 0) {
        await db()
          .insert(expressBroadcasts)
          .values(
            bcs.map((o) => ({
              ...period,
              id: o.id,
              clientId: o.owner,
              mediaId: o.owner === A ? mediaA : mediaB,
              status: pick(expressPool),
              xiboEventId: rnd() < 0.2 ? eventId++ : null,
            })),
          );
      }

      const seeds: Seed[] = [];
      let n = 0;
      // Identifiants de tâches variés pour que le départage par `id` compte.
      const jobId = () => `q-${t}-${pick(["a", "m", "z", "0", "9"])}${pick(["", "x", "-"])}${n++}`;
      const minute = () => pick([0, 0, 1, 2, 3, 5]);
      // Une seule tâche active par campagne ou diffusion et par client (index
      // uniques T09b / T10a) : un second tirage « actif » devient terminé.
      const active = new Set<string>();
      const statusFor = (clientId: string, type: JobKind, payload: Record<string, unknown>, pool = statusPool): Status => {
        const s = pick(pool);
        const key = type === "sync_campaign" ? payload.campaignId : type === "sync_express" ? payload.broadcastId : undefined;
        if (key === undefined || s === "failed" || s === "succeeded") return s;
        const slot = `${clientId}|${type}|${String(key)}`;
        if (active.has(slot)) return pick(["failed", "succeeded"] as const);
        active.add(slot);
        return s;
      };
      for (const o of objects) {
        const type: JobKind = o.kind === "campaign" ? "sync_campaign" : "sync_express";
        const key = o.kind === "campaign" ? "campaignId" : "broadcastId";
        const otherType: JobKind = o.kind === "campaign" ? "sync_express" : "sync_campaign";
        if (rnd() < 0.85) {
          seeds.push({ id: jobId(), clientId: o.owner, type, status: statusFor(o.owner, type, { [key]: o.id }), payload: tracked({ [key]: o.id }), createdAt: at(minute()) });
        }
        const extras = int(5);
        for (let k = 0; k < extras; k++) {
          const clientId = rnd() < 0.75 ? o.owner : o.owner === A ? B : A;
          const r = rnd();
          // Bonne famille, autre type (publish), ou autre genre portant la clé de cet objet.
          const [jType, payload]: [JobKind, Record<string, unknown>] =
            r < 0.75 ? [type, { [key]: o.id }] : r < 0.88 ? ["publish", { [key]: o.id }] : [otherType, { [key]: o.id }];
          seeds.push({
            id: jobId(),
            clientId,
            type: jType,
            status: statusFor(clientId, jType, payload, laterPool),
            payload: rnd() < 0.15 ? tracked(payload) : payload,
            createdAt: at(pick([0, 1, 2, 3, 5, 5, 8])),
          });
        }
      }
      // Chaque client a au moins une tâche de suivi, dont une au payload inexploitable.
      for (const owner of owners) {
        seeds.push({ id: jobId(), clientId: owner, type: "sync_campaign", status: "failed", payload: tracked(pick(oddPayloads)), createdAt: at(minute()) });
        if (rnd() < 0.5) {
          seeds.push({ id: jobId(), clientId: owner, type: "sync_express", status: "failed", payload: tracked(pick(oddExpress)), createdAt: at(minute()) });
        }
      }
      await insertJobs(db(), seeds);

      for (const owner of owners) {
        const rows = await trackedRows(db(), owner);
        const before = await oldWithLaterRemovals(db(), owner, rows);
        logged.length = 0;
        const latest = await latestClientStateJobs(logDb, f.ctx.admin, owner);
        expect(latest?.marker, `jeu ${t}`).toBe("inactive");
        expect(byId(latest!.jobs), `jeu ${t} (${mode}), client ${owner === A ? "A" : "B"}`).toEqual(byId(before));
        // Seules les tâches de ce client.
        expect(latest!.jobs.every((j) => j.clientId === owner)).toBe(true);
        // Une lecture « dernière tâche » par genre d'objet en échec, pas plus.
        const failedOf = (type: string, key: string) =>
          rows.some((j) => j.status === "failed" && j.type === type && typeof j.payload[key] === "string");
        const sent = logged
          .filter(({ query }) => /^select distinct on/i.test(query) && /->> '(broadcastId|campaignId)'/.test(query))
          .map(({ query }) => (query.includes("'broadcastId'") ? "broadcastId" : "campaignId"))
          .sort();
        const expected = [
          ...(failedOf("sync_express", "broadcastId") ? ["broadcastId"] : []),
          ...(failedOf("sync_campaign", "campaignId") ? ["campaignId"] : []),
        ];
        expect(sent, `jeu ${t}`).toEqual(expected);
        const orig = new Map(rows.map((j) => [j.id, j.status]));
        for (const j of before) {
          if (orig.get(j.id) === "failed" && j.status === "succeeded") flipped++;
          else if (j.status === "failed" && (j.type === "sync_campaign" || j.type === "sync_express")) keptFailed++;
        }
      }
    }
    await clean();
    // Mesuré à l'écriture : 56 tâches rendues réussies, 756 restées en échec.
    // Le tirage couvre bien les deux issues et tous les genres de jeux.
    expect(flipped).toBeGreaterThan(40);
    expect(keptFailed).toBeGreaterThan(300);
    expect([...modesSeen].sort()).toEqual(["aucun", "campagnes", "diffusions", "mixte"]);
  }, 240_000);
});

describe("cas limites écrits à la main", () => {
  let f: Fixture;
  const logged: LoggedQuery[] = [];
  let logDb: Database;
  const db = () => f.handle.db;

  beforeAll(async () => {
    f = await createFixture();
    logDb = withQueryLog(db(), logged).db;
  });
  afterAll(() => f.handle.close());

  async function reset() {
    await db().delete(jobs).where(like(jobs.id, "h-%"));
    await db().delete(campaignXiboEvents).where(like(campaignXiboEvents.campaignId, "h-%"));
    await db().delete(campaigns).where(like(campaigns.id, "h-%"));
    await db().delete(expressBroadcasts).where(like(expressBroadcasts.id, "h-%"));
    await db().update(clients).set({ active: false }).where(inArray(clients.id, [f.ids.A, f.ids.B]));
  }

  const job = (id: string, clientId: string, type: JobKind, status: Status, minutes: number, payload: Record<string, unknown>): Seed => ({
    id,
    clientId,
    type,
    status,
    payload,
    createdAt: at(minutes),
  });

  it("liste « vide » : aucune tâche de campagne ou de diffusion en échec → aucune lecture, rien ne change", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      job("h-ok-c", A, "sync_campaign", "succeeded", 0, tracked({ campaignId: "h-c1" })),
      job("h-ok-e", A, "sync_express", "pending", 0, tracked({ broadcastId: "h-b1" })),
      job("h-pub", A, "publish", "failed", 0, tracked({ campaignId: "h-c1", broadcastId: "h-b1" })),
      job("h-c1-later", A, "sync_campaign", "succeeded", 5, { campaignId: "h-c1" }),
    ]);
    logged.length = 0;
    const latest = await latestClientStateJobs(logDb, f.ctx.admin, A);
    expect(statuses(latest!.jobs)).toEqual({ "h-ok-c": "succeeded", "h-ok-e": "pending", "h-pub": "failed" });
    expect(logged.filter(({ query }) => /^select distinct on/i.test(query) && /->> '(broadcastId|campaignId)'/.test(query))).toEqual([]);
    const { now, before } = await compare(f, db(), A);
    expect(byId(now)).toEqual(byId(before));
  });

  it("seulement des campagnes, puis seulement des diffusions : une seule lecture, la bonne", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      job("h-c-0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-c1" })),
      job("h-c-1", A, "sync_campaign", "succeeded", 5, { campaignId: "h-c1" }),
    ]);
    logged.length = 0;
    let latest = await latestClientStateJobs(logDb, f.ctx.admin, A);
    expect(statuses(latest!.jobs)).toEqual({ "h-c-0": "succeeded" });
    const keys = () =>
      logged
        .filter(({ query }) => /^select distinct on/i.test(query) && /->> '(broadcastId|campaignId)'/.test(query))
        .map(({ query }) => (query.includes("'broadcastId'") ? "broadcastId" : "campaignId"));
    expect(keys()).toEqual(["campaignId"]);
    // Les lectures « encore dans Xibo » d'un genre absent ne partent pas non plus.
    expect(logged.some(({ query }) => /from "express_broadcasts"/i.test(query))).toBe(false);

    await reset();
    await insertJobs(db(), [
      job("h-e-0", A, "sync_express", "failed", 0, tracked({ broadcastId: "h-b1" })),
      job("h-e-1", A, "sync_express", "succeeded", 5, { broadcastId: "h-b1" }),
    ]);
    logged.length = 0;
    latest = await latestClientStateJobs(logDb, f.ctx.admin, A);
    expect(statuses(latest!.jobs)).toEqual({ "h-e-0": "succeeded" });
    expect(keys()).toEqual(["broadcastId"]);
    expect(logged.some(({ query }) => /from "campaign_xibo_events"|join "campaign_xibo_events"/i.test(query))).toBe(false);
  });

  it("même milliseconde : départage par identifiant décroissant, comme avant", async () => {
    await reset();
    const { A } = f.ids;
    await insertJobs(db(), [
      // m1 : la réussite a le plus grand identifiant → elle est la dernière.
      job("h-m1-0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-m1" })),
      job("h-m1-9", A, "sync_campaign", "succeeded", 0, { campaignId: "h-m1" }),
      // m2 : un échec plus grand encore, même milliseconde → la dernière est en échec.
      job("h-m2-0", A, "sync_express", "failed", 0, tracked({ broadcastId: "h-m2" })),
      job("h-m2-5", A, "sync_express", "succeeded", 0, { broadcastId: "h-m2" }),
      job("h-m2-9", A, "sync_express", "failed", 0, { broadcastId: "h-m2" }),
      // m3 : la tâche du suivi est elle-même la dernière (plus grand identifiant).
      job("h-m3-z", A, "sync_express", "failed", 0, tracked({ broadcastId: "h-m3" })),
      job("h-m3-a", A, "sync_express", "succeeded", 0, { broadcastId: "h-m3" }),
      // m4 : une réussite plus tardive d'une milliseconde, mais un identifiant plus petit.
      { ...job("h-m4-z", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-m4" })) },
      { ...job("h-m4-a", A, "sync_campaign", "succeeded", 0, { campaignId: "h-m4" }), createdAt: new Date(T0 + 1) },
    ]);
    const { now, before } = await compare(f, db(), A);
    expect(byId(now)).toEqual(byId(before));
    expect(statuses(now)).toEqual({ "h-m1-0": "succeeded", "h-m2-0": "failed", "h-m3-z": "failed", "h-m4-z": "succeeded" });
  });

  it("payload sans la clé, ou avec une valeur qui n'est pas du texte : tâche laissée telle quelle", async () => {
    await reset();
    const { A } = f.ids;
    const odd: [string, JobKind, Record<string, unknown>][] = [
      ["h-o-vide", "sync_campaign", {}],
      ["h-o-num", "sync_campaign", { campaignId: 42 }],
      ["h-o-null", "sync_campaign", { campaignId: null }],
      ["h-o-bool", "sync_express", { broadcastId: true }],
      ["h-o-tab", "sync_express", { broadcastId: ["h-b1"] }],
      ["h-o-obj", "sync_campaign", { campaignId: { id: "h-c1" } }],
      // Mauvaise clé pour le type : la diffusion n'a pas de `broadcastId`.
      ["h-o-cle", "sync_express", { campaignId: "h-c1" }],
    ];
    await insertJobs(db(), [
      ...odd.map(([id, type, payload]) => job(id, A, type, "failed", 0, tracked(payload))),
      // Des réussites ensuite qui, en texte, ressemblent à ces valeurs.
      job("h-o-l1", A, "sync_campaign", "succeeded", 5, { campaignId: "42" }),
      job("h-o-l2", A, "sync_express", "succeeded", 5, { broadcastId: "true" }),
      job("h-o-l3", A, "sync_campaign", "succeeded", 5, { campaignId: "h-c1" }),
      job("h-o-l4", A, "sync_express", "succeeded", 5, { broadcastId: "h-b1" }),
      // Texte vide : c'est du texte, retenu comme identifiant (comme avant).
      job("h-o-str0", A, "sync_campaign", "failed", 0, tracked({ campaignId: "" })),
      job("h-o-str1", A, "sync_campaign", "succeeded", 5, { campaignId: "" }),
      // Identifiant texte « 42 » dans le suivi, réussite ensuite avec le nombre 42 :
      // `->>` les rend égaux (comme avant).
      job("h-o-t42", A, "sync_express", "failed", 0, tracked({ broadcastId: "42" })),
      job("h-o-n42", A, "sync_express", "succeeded", 5, { broadcastId: 42 }),
    ]);
    const { now, before } = await compare(f, db(), A);
    expect(byId(now)).toEqual(byId(before));
    const s = statuses(now);
    for (const [id] of odd) expect(s[id], id).toBe("failed");
    expect(s["h-o-str0"]).toBe("succeeded");
    expect(s["h-o-t42"]).toBe("succeeded");
  });

  it("beaucoup d'identifiants (3 000 campagnes et 3 000 diffusions en échec) : même résultat qu'avant", async () => {
    await reset();
    const { A } = f.ids;
    await db().execute(sql`
      INSERT INTO campaigns (id, client_id, name, frequency, all_day, start_time, end_time, start_date, mode)
      SELECT 'h-big-c' || n, ${A}, 'c' || n, 'daily', false, '08:00', '11:00', '2026-11-23', 'replace'
      FROM generate_series(1, 3000) n`);
    await db().execute(sql`
      INSERT INTO express_broadcasts (id, client_id, media_id, starts_at, ends_at, status)
      SELECT 'h-big-b' || n, ${A}, ${f.ids.mediaA}, ${at(-120).toISOString()}::timestamptz, ${at(-60).toISOString()}::timestamptz, 'ended'::express_status
      FROM generate_series(1, 3000) n`);
    for (const [type, key, prefix] of [
      ["sync_campaign", "campaignId", "h-big-c"],
      ["sync_express", "broadcastId", "h-big-b"],
    ] as const) {
      await db().execute(sql`
        INSERT INTO jobs (id, client_id, type, status, payload, created_at)
        SELECT ${prefix} || n || '-0', ${A}, ${type}, 'failed'::job_status,
          jsonb_build_object(${key}::text, ${prefix} || n, ${CLIENT_STATE_KEY}::text, 'inactive', ${CLIENT_STATE_AT_KEY}::text, ${AT}::text),
          ${at(0).toISOString()}::timestamptz
        FROM generate_series(1, 3000) n`);
      await db().execute(sql`
        INSERT INTO jobs (id, client_id, type, status, payload, created_at)
        SELECT ${prefix} || n || '-1', ${A}, ${type}, 'succeeded'::job_status, jsonb_build_object(${key}::text, ${prefix} || n), ${at(5).toISOString()}::timestamptz
        FROM generate_series(1, 3000) n`);
    }
    // Deux objets encore dans Xibo, et un nouvel échec sur un troisième.
    await db().insert(campaignXiboEvents).values({ campaignId: "h-big-c17", xiboEventId: 8_100_017, displayGroupId: 1 });
    await db().update(expressBroadcasts).set({ status: "active" }).where(eq(expressBroadcasts.id, "h-big-b2999"));
    await insertJobs(db(), [job("h-big-c5-2", A, "sync_campaign", "failed", 9, { campaignId: "h-big-c5" })]);
    const { now, before } = await compare(f, db(), A);
    expect(now).toHaveLength(6000);
    expect(byId(now)).toEqual(byId(before));
    const stillFailed = now.filter((j) => j.status === "failed").map((j) => j.id).sort();
    expect(stillFailed).toEqual(["h-big-b2999-0", "h-big-c17-0", "h-big-c5-0"]);
  }, 60_000);

  it("client réactivé (dernier suivi « actif ») : les échecs du suivi ne sont pas réécrits", async () => {
    await reset();
    const { A } = f.ids;
    await db().update(clients).set({ active: true }).where(eq(clients.id, A));
    await insertJobs(db(), [
      job("h-act-c0", A, "sync_campaign", "failed", 0, trackedWith("active", { campaignId: "h-ac1" })),
      job("h-act-c1", A, "sync_campaign", "succeeded", 5, { campaignId: "h-ac1" }),
      job("h-act-e0", A, "sync_express", "failed", 0, trackedWith("active", { broadcastId: "h-ab1" })),
      job("h-act-e1", A, "sync_express", "succeeded", 5, { broadcastId: "h-ab1" }),
    ]);
    logged.length = 0;
    const latest = await latestClientStateJobs(logDb, f.ctx.admin, A);
    expect(latest?.marker).toBe("active");
    expect(statuses(latest!.jobs)).toEqual({ "h-act-c0": "failed", "h-act-e0": "failed" });
    expect(logged.filter(({ query }) => /^select distinct on/i.test(query) && /->> '(broadcastId|campaignId)'/.test(query))).toEqual([]);
    // Témoin : mêmes tâches avec un suivi « inactif » → réécrites.
    await db().update(clients).set({ active: false }).where(eq(clients.id, A));
    await db()
      .update(jobs)
      .set({ payload: sql`jsonb_set(${jobs.payload}, ${`{${CLIENT_STATE_KEY}}`}::text[], '"inactive"')` })
      .where(inArray(jobs.id, ["h-act-c0", "h-act-e0"]));
    const { now, before } = await compare(f, db(), A);
    expect(byId(now)).toEqual(byId(before));
    expect(statuses(now)).toEqual({ "h-act-c0": "succeeded", "h-act-e0": "succeeded" });
  });

  it("isolation stricte : les tâches et objets de l'autre client ne comptent jamais, dans les deux sens", async () => {
    await reset();
    const { A, B, mediaA, mediaB } = f.ids;
    await db().insert(campaigns).values([
      { ...campaignBase, id: "h-iso-cA", clientId: A, name: "cA" },
      { ...campaignBase, id: "h-iso-cB", clientId: B, name: "cB" },
    ]);
    // La campagne de B est encore dans Xibo ; celle de A non.
    await db().insert(campaignXiboEvents).values({ campaignId: "h-iso-cB", xiboEventId: 8_200_001, displayGroupId: 1 });
    await db().insert(expressBroadcasts).values([
      { ...period, id: "h-iso-bA", clientId: A, mediaId: mediaA, status: "active" },
      { ...period, id: "h-iso-bB", clientId: B, mediaId: mediaB, status: "ended" },
    ]);
    await insertJobs(db(), [
      // A suit l'objet de B (payload sans garantie) : la réussite chez B ne compte pas pour A.
      job("h-iso-A-cB", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-iso-cB" })),
      job("h-iso-B-cB", B, "sync_campaign", "succeeded", 5, { campaignId: "h-iso-cB" }),
      // B suit l'objet de A : la diffusion « en cours » chez A ne garde pas B en échec,
      // et sa réussite à lui compte (l'objet n'est pas « chez B » dans Xibo).
      job("h-iso-B-bA", B, "sync_express", "failed", 0, tracked({ broadcastId: "h-iso-bA" })),
      job("h-iso-B-bA1", B, "sync_express", "succeeded", 5, { broadcastId: "h-iso-bA" }),
      // A sur sa propre campagne : réussite chez A → réussi, même si B a un échec plus récent.
      job("h-iso-A-cA", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-iso-cA" })),
      job("h-iso-A-cA1", A, "sync_campaign", "succeeded", 5, { campaignId: "h-iso-cA" }),
      job("h-iso-B-cA2", B, "sync_campaign", "failed", 9, { campaignId: "h-iso-cA" }),
      // B sur sa propre diffusion finie : échec plus récent chez A ignoré.
      job("h-iso-B-bB", B, "sync_express", "failed", 0, tracked({ broadcastId: "h-iso-bB" })),
      job("h-iso-B-bB1", B, "sync_express", "succeeded", 5, { broadcastId: "h-iso-bB" }),
      job("h-iso-A-bB2", A, "sync_express", "failed", 9, { broadcastId: "h-iso-bB" }),
    ]);
    const a = await compare(f, db(), A);
    const b = await compare(f, db(), B);
    expect(byId(a.now)).toEqual(byId(a.before));
    expect(byId(b.now)).toEqual(byId(b.before));
    expect(statuses(a.now)).toEqual({ "h-iso-A-cB": "failed", "h-iso-A-cA": "succeeded" });
    expect(statuses(b.now)).toEqual({ "h-iso-B-bA": "succeeded", "h-iso-B-bB": "succeeded" });
    expect(a.now.every((j) => j.clientId === A)).toBe(true);
    expect(b.now.every((j) => j.clientId === B)).toBe(true);
  });

  it("accès : gérants et admin dans l'espace d'un client refusés ; identifiant invalide ou inconnu", async () => {
    await reset();
    const { A, B } = f.ids;
    await insertJobs(db(), [job("h-acc", A, "sync_campaign", "failed", 0, tracked({ campaignId: "h-c" }))]);
    const adminAsB: AccessContext = { ...f.ctx.admin, actingAsClientId: B };
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA, adminAsB]) {
      for (const id of [A, B]) {
        await expect(latestClientStateJobs(db(), ctx, id)).rejects.toBeInstanceOf(AccessDeniedError);
      }
    }
    // Le refus passe avant toute lecture, même avec un identifiant invalide.
    await expect(latestClientStateJobs(db(), f.ctx.a, "")).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(latestClientStateJobs(db(), f.ctx.admin, "")).rejects.toBeInstanceOf(NotFoundError);
    await expect(latestClientStateJobs(db(), f.ctx.admin, "client-inconnu")).resolves.toBeNull();
  });
});
