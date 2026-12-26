// T37 : lectures groupées des pages de liste dans la garde. Trois preuves :
// 1. isolation (A ne voit rien de B, gérant limité à un restaurant compris) ;
// 2. mêmes résultats que les lectures une par une ;
// 3. l'index ajouté et la clé des tâches servent vraiment (plan de la base,
//    jamais une durée).
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  alerts,
  campaignMedia,
  campaigns,
  campaignScreens,
  jobs,
  media,
  restaurants,
  screenItems,
  screens,
  userRestaurants,
  users,
} from "@/server/db/schema";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import type { AccessContext } from "./context";
import { createDataAccess, ValidationError } from "./index";
import { preparedAmong } from "./repositories/publications";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let gerant: AccessContext;
let vide: AccessContext;
const ids = { salle: "", mixte: "", montmartre: "", vide: "", second: "", visibleAlert: "", hiddenAlert: "" };
const logged: LoggedQuery[] = [];
/** Même base et même garde, avec le relevé des requêtes envoyées. */
let spied: ReturnType<typeof createDataAccess>;
let pglite: ReturnType<typeof withQueryLog>;

const sorted = (values: Iterable<string>) => [...values].sort();

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  const A = f.ids.A;
  const [montmartre] = await db.insert(restaurants).values({ clientId: A, name: "Montmartre" }).returning();
  const [salle] = await db
    .insert(screens)
    .values({ clientId: A, restaurantId: montmartre!.id, name: "Salle", xiboDisplayId: 12, xiboDisplayGroupId: 212, xiboPlaylistId: 312 })
    .returning();
  ids.salle = salle!.id;
  await db.update(screens).set({ restaurantId: f.ids.restaurantA, xiboPlaylistId: 301 }).where(eq(screens.id, f.ids.screenA));
  await db.update(screens).set({ xiboPlaylistId: 302 }).where(eq(screens.id, f.ids.screenB));
  const [second] = await db
    .insert(media)
    .values({ clientId: A, name: "Second", type: "image", sizeBytes: 1, mimeType: "image/png" })
    .returning();
  ids.second = second!.id;
  await db.insert(screenItems).values([
    { screenId: ids.salle, mediaId: ids.second, position: 0 },
    { screenId: ids.salle, mediaId: f.ids.mediaA, position: 1 },
  ]);
  const campaign = async (name: string, screenIds: string[], mediaIds: string[]) => {
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: A, name, frequency: "daily", allDay: true, startDate: "2026-11-01", mode: "replace" })
      .returning();
    if (mediaIds.length > 0) {
      // Insérés dans l'ordre inverse : c'est `position` qui fait l'ordre.
      await db.insert(campaignMedia).values(mediaIds.map((mediaId, position) => ({ campaignId: c!.id, mediaId, position })).reverse());
    }
    if (screenIds.length > 0) await db.insert(campaignScreens).values(screenIds.map((screenId) => ({ campaignId: c!.id, screenId })));
    return c!.id;
  };
  ids.mixte = await campaign("Mixte", [f.ids.screenA, ids.salle], [ids.second, f.ids.mediaA]);
  ids.montmartre = await campaign("Montmartre", [ids.salle], [f.ids.mediaA]);
  ids.vide = await campaign("Vide", [], []);
  const limited = async (email: string) =>
    (await db.insert(users).values({ email, name: email, role: "client", clientId: A, limitedToRestaurants: true }).returning())[0]!.id;
  gerant = { userId: await limited("bastille@comptoir.example.com"), role: "client", clientId: A, restaurantIds: [f.ids.restaurantA] };
  await db.insert(userRestaurants).values({ userId: gerant.userId, restaurantId: f.ids.restaurantA, clientId: A });
  vide = { userId: await limited("vide@comptoir.example.com"), role: "client", clientId: A, restaurantIds: [] };

  pglite = withQueryLog(db, logged);
  spied = createDataAccess(pglite.db);
});
afterAll(() => f.handle.close());

describe("screenItems.countByScreen", () => {
  it("chaque compte ne reçoit que les écrans de son périmètre", async () => {
    const count = async (ctx: AccessContext) => Object.fromEntries(await f.data.screenItems.countByScreen(ctx));
    const a = { [f.ids.screenA]: 1, [ids.salle]: 2 };
    expect(await count(f.ctx.a)).toEqual(a);
    expect(await count(f.ctx.adminAsA)).toEqual(a);
    expect(await count(f.ctx.b)).toEqual({ [f.ids.screenB]: 1 });
    expect(await count(gerant)).toEqual({ [f.ids.screenA]: 1 });
    expect(await count(vide)).toEqual({});
    expect(await count(f.ctx.admin)).toEqual({ ...a, [f.ids.screenB]: 1 });
    for (const [screenId, n] of Object.entries(a)) {
      expect(await f.data.screenItems.list(f.ctx.a, screenId)).toHaveLength(n);
    }
  });
});

describe("campaigns.mediaByCampaign / screensByCampaign", () => {
  const all = () => [f.ids.campaignA, f.ids.campaignB, ids.mixte, ids.montmartre, ids.vide];

  it("campagnes d'un autre client, ou hors des restaurants du gérant : absentes, même demandées par identifiant", async () => {
    const expected: [AccessContext, string[]][] = [
      [f.ctx.a, [f.ids.campaignA, ids.mixte, ids.montmartre]],
      [f.ctx.adminAsA, [f.ids.campaignA, ids.mixte, ids.montmartre]],
      [f.ctx.b, [f.ids.campaignB]],
      [gerant, [f.ids.campaignA, ids.mixte]],
      [vide, []],
      [f.ctx.admin, [f.ids.campaignA, f.ids.campaignB, ids.mixte, ids.montmartre]],
    ];
    for (const [ctx, visible] of expected) {
      expect(sorted((await f.data.campaigns.mediaByCampaign(ctx, all())).keys())).toEqual(sorted(visible));
      expect(sorted((await f.data.campaigns.screensByCampaign(ctx, all())).keys())).toEqual(sorted(visible));
    }
  });

  it("gérant : jamais l'identifiant d'un écran d'un autre restaurant", async () => {
    expect((await f.data.campaigns.screensByCampaign(gerant, all())).get(ids.mixte)).toEqual([f.ids.screenA]);
    expect(sorted((await f.data.campaigns.screensByCampaign(f.ctx.a, all())).get(ids.mixte)!)).toEqual(sorted([f.ids.screenA, ids.salle]));
  });

  it("écrans de chaque campagne toujours dans le même ordre (par identifiant), quel que soit l'ordre d'écriture (T38)", async () => {
    const { db } = f.handle;
    const made = await db
      .insert(screens)
      .values(["c", "a", "d", "b"].map((x, i) => ({ id: `ordre-${x}`, clientId: f.ids.A, restaurantId: f.ids.restaurantA, name: x, xiboDisplayId: 50 + i })))
      .returning();
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Ordre", frequency: "daily", allDay: true, startDate: "2026-11-01", mode: "replace" })
      .returning();
    await db.insert(campaignScreens).values(made.map(({ id }) => ({ campaignId: c!.id, screenId: id })));
    try {
      const order = (await f.data.campaigns.screensByCampaign(f.ctx.a, [ids.mixte, c!.id])).get(c!.id);
      expect(order).toEqual(["ordre-a", "ordre-b", "ordre-c", "ordre-d"]);
      // Même ordre pour la lecture d'une seule campagne (`listScreens`, T39).
      expect(await f.data.campaigns.listScreens(f.ctx.a, c!.id)).toEqual(["ordre-a", "ordre-b", "ordre-c", "ordre-d"]);
      expect(await f.data.campaigns.listScreens(gerant, c!.id)).toEqual(["ordre-a", "ordre-b", "ordre-c", "ordre-d"]);
    } finally {
      await db.delete(campaigns).where(eq(campaigns.id, c!.id));
      await db.delete(screens).where(inArray(screens.id, made.map((s) => s.id)));
    }
  });

  it("même résultat et même ordre que les lectures campagne par campagne", async () => {
    for (const ctx of [f.ctx.a, f.ctx.b, gerant, f.ctx.adminAsA]) {
      const visible = (await f.data.campaigns.list(ctx)).map((c) => c.id);
      const mediaOf = await f.data.campaigns.mediaByCampaign(ctx, visible);
      const screensOf = await f.data.campaigns.screensByCampaign(ctx, visible);
      for (const id of visible) {
        expect(mediaOf.get(id) ?? []).toEqual(await f.data.campaigns.listMedia(ctx, id));
        expect(sorted(screensOf.get(id) ?? [])).toEqual(sorted(await f.data.campaigns.listScreens(ctx, id)));
      }
    }
    expect((await f.data.campaigns.mediaByCampaign(f.ctx.a, all())).get(ids.mixte)).toEqual([ids.second, f.ids.mediaA]);
  });

  it("liste vide : rien ; identifiant mal formé : refusé comme ailleurs", async () => {
    expect((await f.data.campaigns.mediaByCampaign(f.ctx.a, [])).size).toBe(0);
    expect((await f.data.campaigns.screensByCampaign(f.ctx.a, [])).size).toBe(0);
    const reason = await f.data.campaigns.accessInfo(f.ctx.a, [""]).catch((e: unknown) => e);
    expect(reason).toBeInstanceOf(Error);
    await expect(f.data.campaigns.mediaByCampaign(f.ctx.a, [""])).rejects.toEqual(reason);
    await expect(f.data.campaigns.screensByCampaign(f.ctx.a, [""])).rejects.toEqual(reason);
  });
});

describe("écrans préparés (lecture groupée)", () => {
  const prepared = async (ctx: AccessContext) => sorted(await f.data.expressBroadcasts.preparedScreenIds(ctx));
  const prepare = (clientId: string, screenId: string, status: "succeeded" | "failed", minute: number) =>
    f.handle.db.insert(jobs).values({
      clientId,
      type: "prepare_screen",
      status,
      createdByRole: "admin",
      payload: { screenId },
      createdAt: new Date(Date.UTC(2026, 10, 25, 9, minute)),
    });

  it("dernière préparation réussie de son client ; jamais un écran hors périmètre", async () => {
    expect(await prepared(f.ctx.a)).toEqual([]);
    await prepare(f.ids.A, f.ids.screenA, "failed", 0);
    await prepare(f.ids.A, f.ids.screenA, "succeeded", 1);
    await prepare(f.ids.A, ids.salle, "succeeded", 1);
    await prepare(f.ids.B, f.ids.screenB, "succeeded", 1);
    expect(await prepared(f.ctx.a)).toEqual(sorted([f.ids.screenA, ids.salle]));
    expect(await prepared(gerant)).toEqual([f.ids.screenA]);
    expect(await prepared(vide)).toEqual([]);
    expect(await prepared(f.ctx.b)).toEqual([f.ids.screenB]);
    // Préparation plus récente en échec, ou faite pour un autre client : plus prêt.
    await prepare(f.ids.A, f.ids.screenA, "failed", 2);
    await prepare(f.ids.B, ids.salle, "succeeded", 2);
    expect(await prepared(f.ctx.a)).toEqual([]);
    expect(await prepared(f.ctx.b)).toEqual([f.ids.screenB]);
    // Même règle pour un envoi : la publication est refusée tant que l'écran n'est pas prêt.
    await expect(f.data.publications.request(f.ctx.a, f.ids.screenA)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("preparedAmong : écran sans playlist ou sans groupe (T38)", () => {
  it("jamais prêt, même si sa dernière préparation a réussi ; prêt dès que les deux sont enregistrés", async () => {
    const { db } = f.handle;
    const base = { clientId: f.ids.A, xiboPlaylistId: 330, xiboDisplayGroupId: 230 };
    const variants = [
      { ...base, id: "sans-playlist", xiboPlaylistId: null },
      { ...base, id: "sans-groupe", xiboDisplayGroupId: null },
      { ...base, id: "complet" },
    ];
    const made = await db
      .insert(jobs)
      .values(
        variants.map((v) => ({
          clientId: f.ids.A, type: "prepare_screen" as const, status: "succeeded" as const, createdByRole: "admin" as const, payload: { screenId: v.id },
        })),
      )
      .returning();
    try {
      expect([...(await preparedAmong(db, variants))]).toEqual(["complet"]);
      // Seul : aucune requête à faire, même réponse.
      expect((await preparedAmong(db, variants.slice(0, 1))).size).toBe(0);
      expect((await preparedAmong(db, variants.map((v) => ({ ...v, ...base })))).size).toBe(3);
    } finally {
      await db.delete(jobs).where(inArray(jobs.id, made.map((j) => j.id)));
    }
  });
});

describe("plans de la base", () => {
  beforeAll(async () => {
    const { db } = f.handle;
    const [visible, hidden] = await db
      .insert(jobs)
      .values([ids.mixte, ids.montmartre].map((campaignId) => ({ clientId: f.ids.A, type: "sync_campaign" as const, status: "failed" as const, payload: { campaignId } })))
      .returning();
    const alert = (targetId: string) => ({
      clientId: f.ids.A,
      type: "job_failed",
      message: "technique",
      targetType: "job",
      targetId,
      details: { jobType: "sync_campaign" },
    });
    const [a1, a2] = await db.insert(alerts).values([alert(visible!.id), alert(hidden!.id)]).returning();
    ids.visibleAlert = a1!.id;
    ids.hiddenAlert = a2!.id;
    // Historique : 4 000 envois terminés (les deux clients), quelques captures et préparations.
    await db.execute(sql`
      INSERT INTO jobs (id, client_id, type, status, payload, created_at)
      SELECT gen_random_uuid()::text, CASE WHEN n % 2 = 0 THEN ${f.ids.A} ELSE ${f.ids.B} END,
        CASE n % 200 WHEN 0 THEN 'screenshot' WHEN 1 THEN 'prepare_screen' ELSE 'upload_media' END, 'succeeded',
        CASE WHEN n % 200 < 2 THEN jsonb_build_object('screenId', ${f.ids.screenA}::text) ELSE jsonb_build_object('mediaId', 'ancien-' || n) END,
        now() - n * interval '1 minute'
      FROM generate_series(1, 4000) n`);
    await db.execute(sql`ANALYZE`);
  });

  interface PlanNode {
    "Node Type": string;
    "Relation Name"?: string;
    "Index Name"?: string;
    Plans?: PlanNode[];
  }
  const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
  const indexesOf = (plan: PlanNode[]) => plan.map((n) => n["Index Name"]);
  const fullReads = (plan: PlanNode[]) => plan.filter((n) => n["Node Type"] === "Seq Scan").map((n) => n["Relation Name"]);

  /** Étapes du plan de chaque requête sur `table` envoyée par `run` (requête et paramètres tels quels). */
  async function plansOf(table: string, run: () => Promise<unknown>): Promise<PlanNode[][]> {
    logged.length = 0;
    await run();
    const sent = logged.filter(({ query }) => query.includes(`from "${table}"`));
    expect(sent.length).toBeGreaterThan(0);
    const plans: PlanNode[][] = [];
    for (const { query, params } of sent) {
      const { rows } = await pglite.client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(`EXPLAIN (FORMAT JSON) ${query}`, params);
      plans.push(nodes(rows[0]!["QUERY PLAN"][0]!.Plan));
    }
    return plans;
  }

  it("tâches d'un type : l'index (type, client) sert, pour un client comme pour l'équipe Tevee", async () => {
    const captures = await plansOf("jobs", () => spied.jobs.list(f.ctx.a, { type: "screenshot" }));
    const preparations = await plansOf("jobs", () => spied.jobs.latestPerScreen(f.ctx.admin, "prepare_screen", [f.ids.screenA, ids.salle]));
    const prets = await plansOf("jobs", () => spied.expressBroadcasts.preparedScreenIds(f.ctx.a));
    for (const plan of [...captures, ...preparations, ...prets]) {
      expect(indexesOf(plan)).toContain("jobs_type_client_idx");
      expect(fullReads(plan)).not.toContain("jobs");
    }
  });

  it("alertes d'un gérant : la tâche visée est lue par sa clé, pas en relisant les tâches du client à chaque alerte", async () => {
    const [plan] = await plansOf("alerts", () => spied.alerts.list(gerant));
    expect(indexesOf(plan!)).toContain("jobs_pkey");
    expect(fullReads(plan!)).not.toContain("jobs");
    const seen = (await f.data.alerts.list(gerant)).map((a) => a.id);
    expect(seen).toContain(ids.visibleAlert);
    expect(seen).not.toContain(ids.hiddenAlert);
    expect((await f.data.alerts.list(f.ctx.b)).map((a) => a.id)).toEqual([f.ids.alertB]);
  });
});
