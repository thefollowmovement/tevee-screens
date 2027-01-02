// QA T37 : lectures groupées de la garde, cas limites. Les données sont tirées
// au hasard (graine fixe) pour deux clients, deux restaurants chacun, puis
// chaque lecture groupée est comparée à la lecture une par une, pour tous les
// types de comptes. Les règles « écran préparé » et « alertes d'un gérant »
// sont comparées à un calcul indépendant fait dans ce test.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  alerts,
  campaignMedia,
  campaigns,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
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
import { AccessDeniedError, createDataAccess, NotFoundError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let seed = 37;
const random = () => {
  // mulberry32 : petit générateur reproductible.
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const some = <T>(list: readonly T[], p: number): T[] => list.filter(() => random() < p);
const sorted = (values: Iterable<string>) => [...values].sort();

let f: Fixture;
const accounts: Record<string, AccessContext> = {};
const all = { campaigns: [] as string[], screens: [] as string[], broadcasts: [] as string[] };

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  let xibo = 1000;
  for (const key of ["A", "B"] as const) {
    const clientId = f.ids[key];
    const [second] = await db.insert(restaurants).values({ clientId, name: "Second" }).returning();
    const restos = [key === "A" ? f.ids.restaurantA : f.ids.restaurantB, second!.id];
    const mediaIds = (
      await db
        .insert(media)
        .values(Array.from({ length: 6 }, (_, i) => ({ clientId, name: `M${i}`, type: "image" as const, sizeBytes: 1, mimeType: "image/png" })))
        .returning()
    ).map((m) => m.id);
    const screenIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const [s] = await db
        .insert(screens)
        .values({
          clientId,
          restaurantId: restos[i % 2]!,
          name: `Écran ${i}`,
          xiboDisplayId: xibo++,
          xiboDisplayGroupId: i === 5 ? null : xibo++,
          xiboPlaylistId: i === 6 ? null : xibo++,
        })
        .returning();
      screenIds.push(s!.id);
      // Même média plusieurs fois sur un écran : compté à chaque passage. Écran 7 : vide.
      const n = i === 7 ? 0 : Math.floor(random() * 5);
      for (let position = 0; position < n; position++) {
        await db.insert(screenItems).values({ screenId: s!.id, mediaId: pick(mediaIds), position });
      }
    }
    for (let i = 0; i < 12; i++) {
      const [c] = await db
        .insert(campaigns)
        .values({ clientId, name: `C${i}`, frequency: "daily", allDay: true, startDate: "2026-11-01", mode: "rotation" })
        .returning();
      all.campaigns.push(c!.id);
      const order = some(mediaIds, 0.6).sort(() => random() - 0.5);
      if (order.length) await db.insert(campaignMedia).values(order.map((mediaId, position) => ({ campaignId: c!.id, mediaId, position })).reverse());
      const targets = some(screenIds, 0.3);
      if (targets.length) await db.insert(campaignScreens).values(targets.map((screenId) => ({ campaignId: c!.id, screenId })));
      const [b] = await db
        .insert(expressBroadcasts)
        .values({ clientId, mediaId: mediaIds[0]!, startsAt: new Date("2026-11-20T10:00:00Z"), endsAt: new Date("2026-11-20T11:00:00Z") })
        .returning();
      all.broadcasts.push(b!.id);
      const shown = some(screenIds, 0.3);
      // Certains écrans ont été repris par une autre diffusion.
      if (shown.length) {
        await db
          .insert(expressBroadcastScreens)
          .values(shown.map((screenId) => ({ broadcastId: b!.id, screenId, releasedAt: random() < 0.4 ? new Date() : null })));
      }
    }
    all.screens.push(...screenIds);
    for (const [name, restaurantIds] of [["gérant", [restos[0]!]], ["gérant des deux", restos], ["sans restaurant", []]] as const) {
      const [u] = await db
        .insert(users)
        .values({ email: `${xibo++}@example.com`, name, role: "client", clientId, limitedToRestaurants: true })
        .returning();
      if (restaurantIds.length) await db.insert(userRestaurants).values(restaurantIds.map((restaurantId) => ({ userId: u!.id, restaurantId, clientId })));
      accounts[`${name} ${key}`] = { userId: u!.id, role: "client", clientId, restaurantIds };
    }
  }
  all.campaigns.push(f.ids.campaignA, f.ids.campaignB);
  all.screens.push(f.ids.screenA, f.ids.screenB, f.ids.screenFree);
  Object.assign(accounts, {
    "client A": f.ctx.a,
    "client B": f.ctx.b,
    "admin chez A": f.ctx.adminAsA,
    "admin global": f.ctx.admin,
    // Contexte incohérent : restaurant d'un AUTRE client. Le filtre par client doit suffire.
    "gérant A avec un restaurant de B": { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantB] },
  });
}, 120_000);
afterAll(() => f.handle.close());

const eachAccount = async (run: (ctx: AccessContext, name: string) => Promise<void>) => {
  for (const [name, ctx] of Object.entries(accounts)) await run(ctx, name);
};

describe("QA T37 — lectures groupées = lectures une par une, pour tous les comptes", () => {
  it("campagnes : mêmes médias dans le même ordre, mêmes écrans, et rien pour une campagne « introuvable »", async () => {
    let hidden = 0;
    await eachAccount(async (ctx, name) => {
      const mediaOf = await f.data.campaigns.mediaByCampaign(ctx, all.campaigns);
      const screensOf = await f.data.campaigns.screensByCampaign(ctx, all.campaigns);
      const listed = new Set((await f.data.campaigns.list(ctx)).map((c) => c.id));
      for (const id of all.campaigns) {
        const one = await f.data.campaigns.listMedia(ctx, id).catch((e: unknown) => e);
        // La liste des campagnes a sa propre condition : elle sert de témoin.
        expect(one instanceof Error, name).toBe(!listed.has(id));
        if (one instanceof Error) {
          expect(one, name).toBeInstanceOf(NotFoundError);
          expect(mediaOf.has(id) || screensOf.has(id), name).toBe(false);
          hidden++;
        } else {
          expect(mediaOf.get(id) ?? [], name).toEqual(one);
          expect(sorted(screensOf.get(id) ?? []), name).toEqual(sorted(await f.data.campaigns.listScreens(ctx, id)));
        }
      }
    });
    expect(hidden).toBeGreaterThan(20);
    expect((await f.data.campaigns.mediaByCampaign(accounts["gérant A avec un restaurant de B"]!, all.campaigns)).size).toBe(0);
    expect((await f.data.campaigns.screensByCampaign(accounts["sans restaurant A"]!, all.campaigns)).size).toBe(0);
  });

  it("contenus par écran : même nombre que la liste de l'écran ; écran vide ou hors périmètre absent", async () => {
    await eachAccount(async (ctx, name) => {
      const counts = await f.data.screenItems.countByScreen(ctx);
      for (const id of all.screens) {
        const one = await f.data.screenItems.list(ctx, id).catch((e: unknown) => e);
        if (one instanceof Error) expect(counts.has(id), name).toBe(false);
        else expect(counts.get(id) ?? 0, name).toBe((one as unknown[]).length);
      }
    });
    expect((await f.data.screenItems.countByScreen(accounts["sans restaurant A"]!)).size).toBe(0);
    expect((await f.data.screenItems.countByScreen(accounts["gérant A avec un restaurant de B"]!)).size).toBe(0);
  });

  it("identifiants en double : chaque média et chaque écran une seule fois", async () => {
    const ids = [...all.campaigns, ...all.campaigns];
    for (const ctx of [f.ctx.a, accounts["gérant A"]!, f.ctx.admin]) {
      expect(await f.data.campaigns.mediaByCampaign(ctx, ids)).toEqual(await f.data.campaigns.mediaByCampaign(ctx, all.campaigns));
      for (const [, list] of await f.data.campaigns.screensByCampaign(ctx, ids)) expect(new Set(list).size).toBe(list.length);
    }
  });

  it("un seul identifiant impossible dans la liste : « introuvable », sans aucune requête", async () => {
    const log: LoggedQuery[] = [];
    const data = createDataAccess(withQueryLog(f.handle.db, log).db);
    const bad: unknown[] = ["", "x".repeat(129), `a${String.fromCharCode(0)}b`, null, undefined, 12, { id: "x" }];
    for (const id of bad) {
      const ids = [f.ids.campaignA, id as string];
      await expect(data.campaigns.mediaByCampaign(f.ctx.a, ids)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.campaigns.screensByCampaign(f.ctx.a, ids)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await data.campaigns.mediaByCampaign(f.ctx.a, [])).size).toBe(0);
    expect(log).toEqual([]);
    // Bien formés mais inconnus, ou tentative d'injection : ignorés.
    expect([...(await data.campaigns.mediaByCampaign(f.ctx.a, ["inconnu", "' OR 1=1 --", f.ids.campaignA])).keys()]).toEqual([f.ids.campaignA]);
  });

  it("compte invalide : refusé, même avec une liste vide", async () => {
    const noClient = { ...f.ctx.a, clientId: null };
    const forged = { ...f.ctx.a, actingAsClientId: f.ids.B };
    for (const ctx of [noClient, forged, { ...f.ctx.a, userId: "" }]) {
      await expect(f.data.campaigns.mediaByCampaign(ctx, [])).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.data.campaigns.screensByCampaign(ctx, [])).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.data.screenItems.countByScreen(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.data.expressBroadcasts.preparedScreenIds(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});

describe("QA T37 — écrans préparés", () => {
  it("même réponse que la dernière préparation lue écran par écran (dates égales, autre client, autres tâches)", async () => {
    const { db } = f.handle;
    const history = Array.from({ length: 300 }, () => ({
      clientId: pick([f.ids.A, f.ids.B, null]),
      type: pick(["prepare_screen", "prepare_screen", "prepare_screen", "publish"] as const),
      // Tâches terminées seulement (les actives sont uniques par écran).
      status: pick(["succeeded", "succeeded", "failed"] as const),
      createdByRole: "admin" as const,
      payload: random() < 0.05 ? {} : { screenId: pick(all.screens) },
      // Dix dates seulement : beaucoup d'égalités, départagées par l'identifiant.
      createdAt: new Date(Date.UTC(2026, 10, 25, 9, Math.floor(random() * 10))),
    }));
    await db.insert(jobs).values(history);
    // Écrans dont la dernière préparation est sûrement bonne.
    for (const id of all.screens.slice(0, 12)) {
      const [s] = await db.select().from(screens).where(eq(screens.id, id));
      await db.insert(jobs).values({ clientId: s!.clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: id } });
    }
    const expected = new Set<string>();
    for (const s of await db.select().from(screens)) {
      const { rows } = (await db.execute(sql`
        SELECT status, client_id FROM jobs WHERE type = 'prepare_screen' AND payload ->> 'screenId' = ${s.id}
        ORDER BY created_at DESC, id DESC LIMIT 1`)) as unknown as { rows: { status: string; client_id: string | null }[] };
      const ready = s.clientId !== null && s.xiboPlaylistId !== null && s.xiboDisplayGroupId !== null;
      if (ready && rows[0]?.status === "succeeded" && rows[0].client_id === s.clientId) expected.add(s.id);
    }
    expect(expected.size).toBeGreaterThan(5);
    await eachAccount(async (ctx, name) => {
      const visible = (await f.data.screens.list(ctx)).map((s) => s.id);
      const got = await f.data.expressBroadcasts.preparedScreenIds(ctx);
      expect(sorted(got), name).toEqual(sorted(visible.filter((id) => expected.has(id))));
    });
    expect((await f.data.expressBroadcasts.preparedScreenIds(accounts["gérant A avec un restaurant de B"]!)).size).toBe(0);
  });

  it("publier, créer une campagne, lancer une diffusion : refusés si l'écran n'est pas prêt, acceptés sinon", async () => {
    const { db } = f.handle;
    const restaurantId = f.ids.restaurantA;
    const [visuel] = await db
      .insert(media)
      .values({ clientId: f.ids.A, name: "Prêt", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 9100 })
      .returning();
    const [ok, ko] = await db
      .insert(screens)
      .values([9001, 9011].map((n) => ({ clientId: f.ids.A, restaurantId, name: `Action ${n}`, xiboDisplayId: n, xiboDisplayGroupId: n + 1, xiboPlaylistId: n + 2 })))
      .returning();
    // T38 : dates de création explicites et croissantes. Deux tâches créées dans
    // la même milliseconde seraient départagées par leur identifiant (au hasard).
    const start = Date.now();
    let prepared = 0;
    const prepare = (screenId: string, clientId: string, status: "succeeded" | "failed") =>
      db.insert(jobs).values({
        clientId, type: "prepare_screen", status, createdByRole: "admin", payload: { screenId },
        createdAt: new Date(start + 1_000 * prepared++),
      });
    const rule = {
      name: "QA", frequency: "daily" as const, weekdays: [], allDay: true, startTime: null, endTime: null,
      startDate: "2026-12-01", endDate: null, mode: "replace" as const,
    };
    const mediaIds = [visuel!.id];
    const campaign = (ctx: AccessContext, screenIds: string[]) => f.data.campaigns.createWithSyncJob(ctx, { rule, mediaIds, screenIds });
    const express = (ctx: AccessContext, screenIds: string[]) =>
      f.data.expressBroadcasts.createWithSyncJob(ctx, {
        mediaId: visuel!.id, screenIds, startsAt: new Date(), endsAt: new Date(Date.now() + 3_600_000),
      });
    const refusedEverywhere = async (screenIds: string[]) => {
      for (const ctx of [f.ctx.a, f.ctx.adminAsA, accounts["gérant A"]!]) {
        await expect(f.data.publications.request(ctx, ko!.id)).rejects.toMatchObject({ messageRef: { key: "publication.screenNotReady" } });
        await expect(campaign(ctx, screenIds)).rejects.toMatchObject({ messageRef: { key: "campaignError.screenNotReady", params: { name: ko!.name } } });
        await expect(express(ctx, screenIds)).rejects.toMatchObject({ messageRef: { key: "expressError.screenNotReady", params: { name: ko!.name } } });
      }
    };
    await prepare(ok!.id, f.ids.A, "succeeded");
    // Jamais préparé ; puis préparé pour un autre client ; puis dernier essai en échec.
    await refusedEverywhere([ok!.id, ko!.id]);
    await prepare(ko!.id, f.ids.B, "succeeded");
    await refusedEverywhere([ok!.id, ko!.id]);
    await prepare(ko!.id, f.ids.A, "succeeded");
    await prepare(ko!.id, f.ids.A, "failed");
    await refusedEverywhere([ko!.id]);
    // Un autre client : « introuvable », jamais « pas prêt » (qui révélerait que l'écran existe).
    for (const run of [() => f.data.publications.request(f.ctx.b, ko!.id), () => campaign(f.ctx.b, [ko!.id]), () => express(f.ctx.b, [ko!.id])]) {
      await expect(run()).rejects.toBeInstanceOf(NotFoundError);
    }
    await prepare(ko!.id, f.ids.A, "succeeded");
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, accounts["gérant A"]!]) {
      expect((await f.data.publications.request(ctx, ko!.id)).job).toMatchObject({ type: "publish", clientId: f.ids.A });
      expect((await campaign(ctx, [ok!.id, ko!.id])).job.type).toBe("sync_campaign");
      expect((await express(ctx, [ok!.id, ko!.id])).job.type).toBe("sync_express");
    }
  });
});

describe("QA T37 — alertes de campagne et de diffusion d'un gérant", () => {
  it("même liste qu'un calcul indépendant : tâche de son client, du bon type, d'une campagne ou diffusion qu'il voit", async () => {
    const { db } = f.handle;
    await db.delete(alerts);
    const targets: { id: string; clientId: string | null; type: string; payload: Record<string, string> }[] = [];
    for (let i = 0; i < 120; i++) {
      const type = pick(["sync_campaign", "sync_express"] as const);
      // Parfois une tâche mal étiquetée : identifiant de l'autre sorte, inconnu, ou client qui ne correspond pas.
      const list = random() < 0.1 ? ["inconnu"] : type === "sync_campaign" ? all.campaigns : all.broadcasts;
      const payload: Record<string, string> = { [type === "sync_campaign" ? "campaignId" : "broadcastId"]: pick(list) };
      const [job] = await db.insert(jobs).values({ clientId: pick([f.ids.A, f.ids.B]), type, status: "failed", payload }).returning();
      targets.push({ id: job!.id, clientId: job!.clientId, type, payload });
    }
    const made = await db
      .insert(alerts)
      .values(
        Array.from({ length: 400 }, (_, i) => ({
          clientId: pick([f.ids.A, f.ids.B]),
          type: "job_failed",
          message: "technique",
          resolved: true,
          adminOnly: random() < 0.1,
          targetType: pick(["job", "job", "job", "job", "autre", null]),
          targetId: random() < 0.05 ? "tâche effacée" : random() < 0.05 ? null : pick(targets).id,
          details: { jobType: pick(["sync_campaign", "sync_express", "sync_campaign", "publish"]) },
          episode: String(i),
        })),
      )
      .returning();
    let seen = 0;
    await eachAccount(async (ctx, name) => {
      if (ctx.restaurantIds === undefined) return;
      const visible = new Set([
        ...(await f.data.campaigns.list(ctx)).map((c) => c.id),
        ...(await f.data.expressBroadcasts.list(ctx)).map((b) => b.id),
      ]);
      const expected = made.filter((a) => {
        const job = targets.find((t) => t.id === a.targetId);
        return (
          a.clientId === ctx.clientId && !a.adminOnly && a.targetType === "job" && job !== undefined &&
          job.clientId === ctx.clientId && job.type === (a.details as { jobType: string }).jobType && visible.has(Object.values(job.payload)[0]!)
        );
      });
      const got = (await f.data.alerts.list(ctx)).map((a) => a.id);
      expect(sorted(got), name).toEqual(sorted(expected.map((a) => a.id)));
      seen += got.length;
      // Lecture d'une seule alerte : même réponse que la liste.
      for (const a of made.slice(0, 40)) {
        const one = await f.data.alerts.get(ctx, a.id).then(() => true, (e: unknown) => {
          expect(e).toBeInstanceOf(NotFoundError);
          return false;
        });
        expect(one, name).toBe(got.includes(a.id));
      }
    });
    expect(seen).toBeGreaterThan(20);
    // Compte non limité, dans ou hors de l'espace du client : toutes les alertes non réservées du client.
    const ofA = made.filter((a) => a.clientId === f.ids.A && !a.adminOnly).map((a) => a.id);
    expect(sorted((await f.data.alerts.list(f.ctx.a)).map((a) => a.id))).toEqual(sorted(ofA));
    expect(sorted((await f.data.alerts.list(f.ctx.adminAsA)).map((a) => a.id))).toEqual(sorted(ofA));
    expect(await f.data.alerts.listForTeam(f.ctx.admin)).toHaveLength(made.length);
  });
});
