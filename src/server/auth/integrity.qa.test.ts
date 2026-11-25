// Tests QA (T03) : intégrité des données — suppressions (RESTRICT/CASCADE),
// journal d'audit (une ligne par écriture, aucune si l'écriture échoue),
// contraintes de saisie et changements d'heure.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alerts, auditLog, campaigns, clients, jobs, users } from "@/server/db/schema";
import { AccessDeniedError, EXPRESS_RAW_WRITE_DENIED, type AccessContext, type AuditLogEntry } from "./index";
import { rows, snapshotCounts } from "./qa-helpers";
import { createFixture, type Fixture } from "./test-fixtures";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { makeExpressReady } from "@/test-utils/express-ready";

let f: Fixture;

beforeAll(async () => {
  f = await createFixture();
}, 30_000);

afterAll(async () => {
  await f?.handle.close();
});

const brut = <T>(value: unknown) => value as T;

async function auditIds(): Promise<Set<string>> {
  return new Set((await f.handle.db.select({ id: auditLog.id }).from(auditLog)).map((r) => r.id));
}

/** Exécute `run` et renvoie les lignes d'audit ajoutées pendant l'appel. */
async function newAudit(run: () => Promise<unknown>): Promise<AuditLogEntry[]> {
  const before = await auditIds();
  await run();
  const all = await f.handle.db.select().from(auditLog);
  return all.filter((r) => !before.has(r.id));
}

describe("QA intégrité — suppressions", () => {
  it("supprimer un client vide fait suivre ses jobs et alertes, sans toucher A ni B", async () => {
    const { handle, data, ctx, ids } = f;
    const db = handle.db;
    const [c] = await db.insert(clients).values({ name: "Client éphémère" }).returning();
    await db.insert(jobs).values({ clientId: c!.id, type: "publish" });
    await db.insert(alerts).values({ clientId: c!.id, type: "t", message: "m" });
    const before = await snapshotCounts(db);
    const added = await newAudit(() => data.clients.delete(ctx.admin, c!.id));
    const after = await snapshotCounts(db);
    expect(after.clients).toBe(before.clients - 1);
    expect(after.jobs).toBe(before.jobs - 1);
    expect(after.alerts).toBe(before.alerts - 1);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ action: "client.delete", targetId: c!.id, clientId: null });
    expect(await data.jobs.get(ctx.admin, ids.jobA)).toBeDefined();
    expect(await data.jobs.get(ctx.admin, ids.jobB)).toBeDefined();
    expect(await data.alerts.get(ctx.admin, ids.alertA)).toBeDefined();
    expect(await data.alerts.get(ctx.admin, ids.alertSystem)).toBeDefined();
  });

  it("supprimer un client qui a des données : refusé, rien n'est perdu (ni chez lui ni ailleurs), pas d'audit", async () => {
    const { handle, data, ctx, ids } = f;
    const before = await snapshotCounts(handle.db);
    await expect(data.clients.delete(ctx.admin, ids.A)).rejects.toThrow();
    await expect(data.clients.delete(ctx.admin, ids.B)).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("supprimer un média utilisé (playlist, campagne ou diffusion) : refusé, sans audit", async () => {
    const { handle, data, ctx, ids } = f;
    const m1 = await data.media.create(ctx.a, { name: "Camp.", type: "image", sizeBytes: 1, mimeType: "image/png" });
    const m2 = await data.media.create(ctx.a, { name: "Expr.", type: "image", sizeBytes: 1, mimeType: "image/png" });
    await data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaA, m1.id]);
    // T10b1 : préparation par l'admin global (écriture brute refusée au client).
    const express = await data.expressBroadcasts.create(ctx.admin, {
      clientId: ids.A,
      mediaId: m2.id,
      startsAt: new Date("2026-12-01T10:00:00Z"),
      endsAt: new Date("2026-12-01T11:00:00Z"),
      screenIds: [ids.screenA],
    });
    const before = await snapshotCounts(handle.db);
    for (const id of [ids.mediaA, m1.id, m2.id]) {
      await expect(data.media.delete(ctx.a, id)).rejects.toThrow();
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
    // Nettoyage : une fois libérés, ils se suppriment (avec une ligne d'audit chacun).
    await data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaA]);
    // T10b1 : le client ne supprime pas une diffusion express (refusé) ; l'admin global le fait.
    await expect(data.expressBroadcasts.delete(ctx.a, express.id)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, express.id);
    const added = await newAudit(async () => {
      await data.media.delete(ctx.a, m1.id);
      await data.media.delete(ctx.a, m2.id);
    });
    expect(added.map((a) => a.action)).toEqual(["media.delete", "media.delete"]);
  });

  it("supprimer un écran : playlist supprimée avec lui, médias conservés ; refusé s'il est visé par une campagne", async () => {
    const { handle, data, ctx, ids } = f;
    const s = await data.screens.create(ctx.admin, { clientId: ids.A, name: "Temporaire", xiboDisplayId: 7001 });
    const m = await data.media.create(ctx.a, { name: "Sur écran temp.", type: "image", sizeBytes: 1, mimeType: "image/png" });
    await data.screenItems.add(ctx.a, s.id, { mediaId: m.id, position: 0 });
    await data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenA, s.id]);
    const before = await snapshotCounts(handle.db);
    await expect(data.screens.delete(ctx.admin, s.id)).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);

    await data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenA]);
    const mid = await snapshotCounts(handle.db);
    await data.screens.delete(ctx.admin, s.id);
    const after = await snapshotCounts(handle.db);
    expect(after.screens).toBe(mid.screens - 1);
    expect(after.screen_items).toBe(mid.screen_items - 1);
    expect(after.media).toBe(mid.media);
    expect(await data.media.get(ctx.a, m.id)).toBeDefined();
    expect(await data.screenItems.list(ctx.b, ids.screenB)).toHaveLength(1);
    await data.media.delete(ctx.a, m.id);
  });

  it("supprimer une campagne sans événement Xibo : ses liens partent avec elle, médias et écrans restent", async () => {
    const { handle, data, ctx, ids } = f;
    const c = await data.campaigns.create(ctx.a, {
      name: "Jetable",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      mode: "rotation",
    });
    await data.campaigns.setMedia(ctx.a, c.id, [ids.mediaA]);
    await data.campaigns.setScreens(ctx.a, c.id, [ids.screenA]);
    const before = await snapshotCounts(handle.db);
    await data.campaigns.delete(ctx.a, c.id);
    const after = await snapshotCounts(handle.db);
    expect(after.campaigns).toBe(before.campaigns - 1);
    expect(after.campaign_media).toBe(before.campaign_media - 1);
    expect(after.campaign_screens).toBe(before.campaign_screens - 1);
    expect(after.media).toBe(before.media);
    expect(after.screens).toBe(before.screens);
  });

  it("supprimer un utilisateur qui a un historique : refusé ; sans historique : accepté", async () => {
    const { handle, data, ctx, ids } = f;
    const before = await snapshotCounts(handle.db);
    await expect(data.users.delete(ctx.admin, ids.userA)).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
    const [u] = await handle.db
      .insert(users)
      .values({ email: "sans-historique@example.com", name: "x", role: "client", clientId: ids.A })
      .returning();
    await data.users.delete(ctx.adminAsA, u!.id);
    await expect(data.users.get(ctx.admin, u!.id)).rejects.toThrow();
  });
});

describe("QA intégrité — journal d'audit", () => {
  it("chaque écriture via la garde ajoute exactement une ligne correcte", async () => {
    const { data, ctx, ids } = f;
    const png = { type: "image" as const, sizeBytes: 1, mimeType: "image/png" };
    let mediaId = "";
    let itemId = "";
    let campaignId = "";
    let expressId = "";
    let jobId = "";
    let alertId = "";
    let screenId = "";
    let userId = "";
    let clientId = "";
    type Step = [string, AccessContext, () => Promise<unknown>, () => Partial<AuditLogEntry>];
    const steps: Step[] = [
      ["client.create", ctx.admin, async () => { clientId = (await data.clients.create(ctx.admin, { name: "Audité" })).id; }, () => ({ clientId, targetId: clientId })],
      ["client.update", ctx.adminAsA, () => data.clients.update(ctx.adminAsA, ids.A, { city: "Paris 11" }), () => ({ clientId: ids.A, actingAsClientId: ids.A, actorUserId: ids.admin })],
      ["user.create", ctx.adminAsA, async () => { userId = (await data.users.create(ctx.adminAsA, { email: "Nouveau@Comptoir.example.com", name: "N", role: "client" })).id; }, () => ({ clientId: ids.A, targetId: userId, actingAsClientId: ids.A })],
      ["user.update", ctx.admin, () => data.users.update(ctx.admin, userId, { active: false }), () => ({ clientId: ids.A, actingAsClientId: null })],
      ["user.delete", ctx.admin, () => data.users.delete(ctx.admin, userId), () => ({ clientId: ids.A, targetId: userId })],
      ["screen.create", ctx.admin, async () => { screenId = (await data.screens.create(ctx.admin, { name: "Audit", xiboDisplayId: 8001 })).id; }, () => ({ clientId: null, targetId: screenId })],
      ["screen.assign", ctx.admin, () => assignScreenWithoutXiboJob(f.handle.db, ctx.admin, screenId, ids.A), () => ({ clientId: ids.A })],
      ["screen.update", ctx.a, () => data.screens.update(ctx.a, screenId, { name: "Audit 2" }), () => ({ clientId: ids.A, actorUserId: ids.userA })],
      ["media.create", ctx.a, async () => { mediaId = (await data.media.create(ctx.a, { name: "Audit", ...png })).id; }, () => ({ clientId: ids.A, targetId: mediaId })],
      ["media.update", ctx.a, () => data.media.update(ctx.a, mediaId, { name: "Audit 2" }), () => ({ clientId: ids.A })],
      ["screen_item.add", ctx.a, async () => { itemId = (await data.screenItems.add(ctx.a, screenId, { mediaId, position: 0 })).id; }, () => ({ clientId: ids.A, targetId: screenId })],
      ["screen_item.update", ctx.a, () => data.screenItems.update(ctx.a, itemId, { durationSeconds: 8 }), () => ({ clientId: ids.A })],
      ["screen_item.remove", ctx.a, () => data.screenItems.remove(ctx.a, itemId), () => ({ clientId: ids.A })],
      ["campaign.create", ctx.a, async () => { campaignId = (await data.campaigns.create(ctx.a, { name: "Audit", frequency: "once", allDay: true, startDate: "2026-12-24", mode: "replace" })).id; }, () => ({ clientId: ids.A, targetId: campaignId })],
      ["campaign.update", ctx.a, () => data.campaigns.update(ctx.a, campaignId, { status: "paused" }), () => ({ clientId: ids.A })],
      ["campaign.set_media", ctx.a, () => data.campaigns.setMedia(ctx.a, campaignId, [mediaId]), () => ({ clientId: ids.A })],
      ["campaign.set_screens", ctx.a, () => data.campaigns.setScreens(ctx.a, campaignId, [screenId]), () => ({ clientId: ids.A })],
      ["campaign.add_xibo_event", ctx.admin, () => data.campaigns.addXiboEvent(ctx.admin, campaignId, { xiboEventId: 8101, displayGroupId: 1 }), () => ({ clientId: ids.A, actorUserId: ids.admin })],
      ["campaign.remove_xibo_event", ctx.admin, () => data.campaigns.removeXiboEvent(ctx.admin, campaignId, 8101), () => ({ clientId: ids.A })],
      ["campaign.set_media", ctx.a, () => data.campaigns.setMedia(ctx.a, campaignId, []), () => ({ clientId: ids.A })],
      ["campaign.set_screens", ctx.a, () => data.campaigns.setScreens(ctx.a, campaignId, []), () => ({ clientId: ids.A })],
      ["campaign.delete", ctx.a, () => data.campaigns.delete(ctx.a, campaignId), () => ({ clientId: ids.A, targetId: campaignId })],
      // T10b1 : écritures brutes par l'admin global ; le chemin du client (service) est vérifié dans le test suivant.
      ["express.create", ctx.admin, async () => { expressId = (await data.expressBroadcasts.create(ctx.admin, { clientId: ids.A, mediaId, startsAt: new Date("2026-12-01T10:00:00Z"), endsAt: new Date("2026-12-01T10:30:00Z"), screenIds: [screenId] })).id; }, () => ({ clientId: ids.A, targetId: expressId })],
      ["express.update", ctx.admin, () => data.expressBroadcasts.update(ctx.admin, expressId, { status: "cancelled" }), () => ({ clientId: ids.A })],
      ["express.delete", ctx.admin, () => data.expressBroadcasts.delete(ctx.admin, expressId), () => ({ clientId: ids.A })],
      ["media.delete", ctx.a, () => data.media.delete(ctx.a, mediaId), () => ({ clientId: ids.A })],
      ["job.create", ctx.a, async () => { jobId = (await data.jobs.create(ctx.a, { type: "publish" })).id; }, () => ({ clientId: ids.A, targetId: jobId })],
      ["job.update", ctx.admin, () => data.jobs.update(ctx.admin, jobId, { status: "running", attempts: 1 }), () => ({ clientId: ids.A })],
      ["job.delete", ctx.admin, () => data.jobs.delete(ctx.admin, jobId), () => ({ clientId: ids.A })],
      ["alert.create", ctx.admin, async () => { alertId = (await data.alerts.create(ctx.admin, { clientId: ids.B, type: "t", message: "m" })).id; }, () => ({ clientId: ids.B, targetId: alertId })],
      ["alert.update", ctx.admin, () => data.alerts.update(ctx.admin, alertId, { resolved: true }), () => ({ clientId: ids.B })],
      ["alert.delete", ctx.admin, () => data.alerts.delete(ctx.admin, alertId), () => ({ clientId: ids.B })],
      ["screen.delete", ctx.admin, () => data.screens.delete(ctx.admin, screenId), () => ({ clientId: ids.A })],
    ];
    for (const [action, actx, run, expected] of steps) {
      const added = await newAudit(run);
      expect(added, action).toHaveLength(1);
      expect(added[0], action).toMatchObject({
        action,
        actorUserId: actx.userId,
        actingAsClientId: actx.actingAsClientId ?? null,
        ...expected(),
      });
    }
  });

  it("diffusion express par le service (client, puis admin dans l'espace) : lignes d'audit du vrai auteur ; brut refusé sans audit", async () => {
    const { data, ctx, ids, handle } = f;
    const m = await data.media.create(ctx.a, { name: "Audit express", type: "image", sizeBytes: 1, mimeType: "image/png" });
    await makeExpressReady(handle.db, { mediaIds: [m.id], screenIds: [ids.screenA] });
    const input = {
      mediaId: m.id,
      startsAt: new Date("2026-12-03T10:00:00Z"),
      endsAt: new Date("2026-12-03T11:00:00Z"),
      screenIds: [ids.screenA],
    };
    for (const actx of [ctx.a, ctx.adminAsA]) {
      // Écriture brute : refusée, aucune ligne d'audit.
      expect(
        await newAudit(() => expect(data.expressBroadcasts.create(actx, input)).rejects.toBeInstanceOf(AccessDeniedError)),
      ).toEqual([]);
      let id = "";
      const created = await newAudit(async () => {
        id = (await data.expressBroadcasts.createWithSyncJob(actx, input)).broadcast.id;
      });
      const who = { actorUserId: actx.userId, actingAsClientId: actx.actingAsClientId ?? null, clientId: ids.A };
      expect(created.map((a) => a.action).sort()).toEqual(["express.create", "job.create"]);
      expect(created.find((a) => a.action === "express.create")).toMatchObject({ ...who, targetId: id });
      expect(
        await newAudit(() =>
          expect(data.expressBroadcasts.update(actx, id, { status: "cancelled" })).rejects.toBeInstanceOf(AccessDeniedError),
        ),
      ).toEqual([]);
      const cancelled = await newAudit(() => data.expressBroadcasts.requestCancel(actx, id, new Date("2026-12-03T10:30:00Z")));
      // La tâche de lancement est encore en attente : elle est reprise (pas de nouvelle tâche).
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ ...who, action: "express.cancel", targetId: id });
    }
  });

  it.each<[string, () => Promise<unknown>]>([
    ["campagne invalide (heure 25:00)", () => f.data.campaigns.create(f.ctx.a, { name: "x", frequency: "daily", startTime: "25:00", endTime: "26:00", startDate: "2026-12-01", mode: "replace" })],
    ["écran en double (display_id)", () => f.data.screens.create(f.ctx.admin, { name: "x", xiboDisplayId: 101 })],
    ["tentatives négatives", () => f.data.jobs.update(f.ctx.admin, f.ids.jobA, { attempts: -1 })],
    ["durée 0 sur un élément", () => f.data.screenItems.update(f.ctx.a, f.ids.itemA, { durationSeconds: 0 })],
    ["événement Xibo en double", () => f.data.campaigns.addXiboEvent(f.ctx.admin, f.ids.campaignA, { xiboEventId: 502, displayGroupId: 1 })],
    ["retrait d'un événement inexistant", () => f.data.campaigns.removeXiboEvent(f.ctx.admin, f.ids.campaignA, 999_999)],
    ["e-mail déjà pris", () => f.data.users.create(f.ctx.admin, { email: "gerant@martin.example.com", name: "x", role: "client", clientId: f.ids.A })],
    ["suppression d'un client avec données", () => f.data.clients.delete(f.ctx.admin, f.ids.A)],
  ])("écriture qui échoue en base (%s) : aucune ligne d'audit, rien de changé", async (_nom, run) => {
    const before = await snapshotCounts(f.handle.db);
    await expect(run()).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });
});

describe("QA intégrité — contraintes de saisie", () => {
  const campaign = (override: Record<string, unknown>) =>
    f.data.campaigns.create(f.ctx.a, brut({
      name: "Contrainte",
      frequency: "weekdays",
      weekdays: [1],
      allDay: false,
      startTime: "08:00",
      endTime: "11:00",
      startDate: "2026-11-23",
      mode: "replace",
      ...override,
    }));

  it.each<[string, Record<string, unknown>]>([
    ["jour 0", { weekdays: [0] }],
    ["jour 8", { weekdays: [8] }],
    ["jour -1", { weekdays: [-1] }],
    ["jour nul dans la liste", { weekdays: [1, null] }],
    ["certains jours sans jour", { weekdays: [] }],
    ["début 25:00", { startTime: "25:00" }],
    ["début 24:00", { startTime: "24:00" }],
    ["début 9:5", { startTime: "9:5" }],
    ["début 9:05 (un seul chiffre)", { startTime: "9:05" }],
    ["fin 24:01", { endTime: "24:01" }],
    ["fin 23:60", { endTime: "23:60" }],
    ["fin avec retour à la ligne", { endTime: "11:00\n" }],
    ["début avec espace", { startTime: " 08:00" }],
    ["fin avant début (dates)", { startDate: "2026-11-23", endDate: "2026-11-22" }],
    ["toute la journée avec heures", { allDay: true }],
    ["date impossible", { startDate: "2026-02-30" }],
    ["mode inconnu", { mode: "boucle" }],
    ["fréquence inconnue", { frequency: "monthly" }],
    ["nom vide", { name: null }],
  ])("campagne refusée : %s", async (_nom, override) => {
    const before = await snapshotCounts(f.handle.db);
    await expect(campaign(override)).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });

  it("campagne « pas toute la journée » sans heures : refusée (sinon on ne sait pas quand la diffuser)", async () => {
    const cases = [
      { startTime: null, endTime: null },
      { startTime: "08:00", endTime: null },
      { startTime: null, endTime: "11:00" },
      { startTime: undefined, endTime: undefined },
    ];
    const results: string[] = [];
    for (const override of cases) {
      const result = await campaign(override).then(
        async (c) => {
          await f.data.campaigns.delete(f.ctx.a, c.id);
          return `acceptée (start=${c.startTime}, end=${c.endTime})`;
        },
        () => "refusée",
      );
      results.push(`${JSON.stringify(override)} → ${result}`);
    }
    expect(results).toEqual(cases.map((c) => `${JSON.stringify(c)} → refusée`));
  });

  it("campagne : la mise à jour respecte les mêmes contraintes", async () => {
    const { data, ctx, ids } = f;
    for (const patch of [
      { startTime: "25:00" },
      { weekdays: [9] },
      { endDate: "2026-11-01" },
      { allDay: true },
    ]) {
      await expect(data.campaigns.update(ctx.a, ids.campaignA, brut(patch))).rejects.toThrow();
    }
    expect(await data.campaigns.get(ctx.a, ids.campaignA)).toMatchObject({
      startTime: "08:00",
      endTime: "11:00",
      endDate: null,
      allDay: false,
    });
  });

  it("valeurs limites acceptées : 00:00–24:00, 23:59, 7 jours, fin = début (même jour)", async () => {
    const c = await campaign({
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startTime: "00:00",
      endTime: "24:00",
      startDate: "2026-10-25",
      endDate: "2026-10-25",
    });
    expect(c).toMatchObject({ startDate: "2026-10-25", endDate: "2026-10-25", endTime: "24:00" });
    const d = await campaign({ startTime: "23:00", endTime: "23:59", startDate: "2026-03-29" });
    expect(d.startDate).toBe("2026-03-29");
    await f.data.campaigns.delete(f.ctx.a, c.id);
    await f.data.campaigns.delete(f.ctx.a, d.id);
  });

  it.each<[string, Record<string, unknown>]>([
    ["durée 0", { durationSeconds: 0 }],
    ["durée négative", { durationSeconds: -5 }],
    ["position négative", { position: -1 }],
    ["fin avant début", { fromAt: new Date("2026-12-02T00:00:00Z"), toAt: new Date("2026-12-01T00:00:00Z") }],
    ["fin = début", { fromAt: new Date("2026-12-01T00:00:00Z"), toAt: new Date("2026-12-01T00:00:00Z") }],
  ])("élément d'écran refusé : %s", async (_nom, override) => {
    const before = await snapshotCounts(f.handle.db);
    await expect(
      f.data.screenItems.add(f.ctx.a, f.ids.screenA, brut({ mediaId: f.ids.mediaA, position: 1, ...override })),
    ).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });

  it("média refusé : taille négative, type inconnu, nom absent", async () => {
    const base = { name: "M", type: "image", sizeBytes: 1, mimeType: "image/png" };
    for (const override of [{ sizeBytes: -1 }, { type: "pdf" }, { name: null }, { mimeType: null }]) {
      await expect(f.data.media.create(f.ctx.a, brut({ ...base, ...override })), JSON.stringify(override)).rejects.toThrow();
    }
  });

  // T10b1 : le client crée par le service ; l'écriture brute (admin global) reste contrôlée par la base.
  it("diffusion express de durée nulle refusée (brut admin global et service), rien d'ajouté", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    await makeExpressReady(f.handle.db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    const before = await snapshotCounts(f.handle.db);
    await expect(
      f.data.expressBroadcasts.create(f.ctx.admin, { clientId: f.ids.A, mediaId: f.ids.mediaA, startsAt: at, endsAt: at, screenIds: [] }),
    ).rejects.toThrow();
    await expect(
      f.data.expressBroadcasts.createWithSyncJob(f.ctx.a, { mediaId: f.ids.mediaA, startsAt: at, endsAt: at, screenIds: [f.ids.screenA] }),
    ).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });

  it("e-mail en double avec une casse ou des espaces différents : refusé (création et modification)", async () => {
    const { data, ctx, ids } = f;
    for (const email of ["GERANT@Martin.Example.com", "  gerant@martin.example.com  ", "Gerant@MARTIN.example.COM"]) {
      await expect(
        data.users.create(ctx.admin, { email, name: "x", role: "client", clientId: ids.A }),
        email,
      ).rejects.toThrow();
    }
    await expect(data.users.update(ctx.admin, ids.userA, { email: "GERANT@martin.example.com" })).rejects.toThrow();
    expect((await data.users.get(ctx.admin, ids.userA)).email).toBe("gerant@comptoir.example.com");
    const created = await data.users.create(ctx.admin, {
      email: "  Nouveau.Gerant@Comptoir.Example.com ",
      name: "x",
      role: "client",
      clientId: ids.A,
    });
    expect(created.email).toBe("nouveau.gerant@comptoir.example.com");
  });

  it("l'admin global ne peut pas créer un utilisateur client sans commerce, ni un rôle inconnu", async () => {
    const { data, ctx } = f;
    await expect(data.users.create(ctx.admin, { email: "a@example.com", name: "x", role: "client" })).rejects.toThrow();
    await expect(data.users.create(ctx.admin, { email: "b@example.com", name: "x", role: "client", clientId: null })).rejects.toThrow();
    await expect(data.users.create(ctx.admin, brut({ email: "c@example.com", name: "x", role: "owner" }))).rejects.toThrow();
  });
});

describe("QA intégrité — changements d'heure (Europe/Paris)", () => {
  const paris = (d: Date) =>
    d.toLocaleString("fr-FR", { timeZone: "Europe/Paris", hour12: false });

  it("29 mars 2026 : 01:59:59 → 03:00:00 heure de Paris = 1 seconde, accepté et relu à l'identique", async () => {
    const { data, ctx, ids } = f;
    const fromAt = new Date("2026-03-29T01:59:59+01:00");
    const toAt = new Date("2026-03-29T03:00:00+02:00");
    expect(toAt.getTime() - fromAt.getTime()).toBe(1000);
    const item = await data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaA, position: 5, fromAt, toAt });
    const read = await data.screenItems.get(ctx.a, item.id);
    expect(read.fromAt!.toISOString()).toBe("2026-03-29T00:59:59.000Z");
    expect(read.toAt!.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(paris(read.toAt!)).toContain("03:00:00");
    await data.screenItems.remove(ctx.a, item.id);
  });

  it("25 octobre 2026 : 02:30 (été) → 02:15 (hiver) est 45 min plus tard ; l'inverse est refusé", async () => {
    const { data, ctx, ids } = f;
    const ete = new Date("2026-10-25T02:30:00+02:00"); // 00:30Z
    const hiver = new Date("2026-10-25T02:15:00+01:00"); // 01:15Z
    const ok = await data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaA, position: 6, fromAt: ete, toAt: hiver });
    expect(ok.toAt!.getTime() - ok.fromAt!.getTime()).toBe(45 * 60_000);
    await expect(
      data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaA, position: 7, fromAt: hiver, toAt: ete }),
    ).rejects.toThrow();
    await data.screenItems.remove(ctx.a, ok.id);
  });

  it("diffusion express d'une heure réelle à cheval sur 02:00–03:00 le 25 octobre (heure répétée)", async () => {
    const { data, ctx, ids } = f;
    const startsAt = new Date("2026-10-25T02:30:00+02:00");
    const endsAt = new Date("2026-10-25T02:30:00+01:00");
    // T10b1 : écrite par l'admin global (brut), relue par le client.
    const e = await data.expressBroadcasts.create(ctx.admin, { clientId: ids.A, mediaId: ids.mediaA, startsAt, endsAt, screenIds: [ids.screenA] });
    const read = await data.expressBroadcasts.get(ctx.a, e.id);
    expect(read.endsAt.getTime() - read.startsAt.getTime()).toBe(3_600_000);
    expect(paris(read.startsAt)).toContain("02:30:00");
    expect(paris(read.endsAt)).toContain("02:30:00");
    await expect(data.expressBroadcasts.delete(ctx.a, e.id)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, e.id);
  });

  it("le fuseau de la session SQL ne change pas les instants ni les dates de campagne", async () => {
    const { data, ctx, ids, handle } = f;
    const startsAt = new Date("2026-03-29T00:30:00Z");
    const endsAt = new Date("2026-03-29T01:30:00Z");
    // T10b1 : écrite par l'admin global (brut), relue par le client.
    const e = await data.expressBroadcasts.create(ctx.admin, { clientId: ids.A, mediaId: ids.mediaA, startsAt, endsAt, screenIds: [] });
    const c = await data.campaigns.create(ctx.a, {
      name: "Minuit",
      frequency: "once",
      allDay: true,
      startDate: "2026-03-29",
      endDate: "2026-10-25",
      mode: "replace",
    });
    for (const tz of ["Europe/Paris", "Pacific/Kiritimati", "America/Los_Angeles", "UTC"]) {
      await handle.db.execute(sql.raw(`set time zone '${tz}'`));
      const read = await data.expressBroadcasts.get(ctx.a, e.id);
      expect(read.startsAt.toISOString(), tz).toBe(startsAt.toISOString());
      expect(read.endsAt.toISOString(), tz).toBe(endsAt.toISOString());
      const rc = await data.campaigns.get(ctx.a, c.id);
      expect(rc.startDate, tz).toBe("2026-03-29");
      expect(rc.endDate, tz).toBe("2026-10-25");
    }
    await handle.db.execute(sql.raw(`set time zone 'UTC'`));
    await expect(data.expressBroadcasts.delete(ctx.a, e.id)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, e.id);
    await data.campaigns.delete(ctx.a, c.id);
  });

  it("les colonnes d'instants sont bien des timestamptz", async () => {
    const found = await rows<{ table_name: string; column_name: string; data_type: string }>(
      f.handle.db,
      sql`select table_name, column_name, data_type from information_schema.columns
          where table_schema = 'public' and data_type like 'timestamp%'`,
    );
    expect(found.length).toBeGreaterThan(10);
    for (const c of found) {
      expect(c.data_type, `${c.table_name}.${c.column_name}`).toBe("timestamp with time zone");
    }
  });

  it("campagnes qui se chevauchent sur le même écran : stockées toutes les deux (l'arbitrage est le travail de T09)", async () => {
    const { data, ctx, ids, handle } = f;
    const base = { frequency: "daily" as const, startTime: "10:00", endTime: "12:00", startDate: "2026-11-23", mode: "replace" as const };
    const c1 = await data.campaigns.create(ctx.a, { ...base, name: "Chevauche 1" });
    const c2 = await data.campaigns.create(ctx.a, { ...base, name: "Chevauche 2", startTime: "11:00", endTime: "13:00" });
    await data.campaigns.setScreens(ctx.a, c1.id, [ids.screenA]);
    await data.campaigns.setScreens(ctx.a, c2.id, [ids.screenA]);
    const linked = await handle.db.select().from(campaigns).where(eq(campaigns.clientId, ids.A));
    expect(linked.map((c) => c.name)).toEqual(expect.arrayContaining(["Chevauche 1", "Chevauche 2"]));
    await data.campaigns.setScreens(ctx.a, c1.id, []);
    await data.campaigns.setScreens(ctx.a, c2.id, []);
    await data.campaigns.delete(ctx.a, c1.id);
    await data.campaigns.delete(ctx.a, c2.id);
  });
});
