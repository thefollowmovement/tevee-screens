// Tests QA (T03) : tentatives de contournement de l'isolation entre clients.
// Chaque test repart d'une base neuve (fixture A / B) pour ne pas dépendre de
// l'ordre d'exécution.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { media, screenItems, screens } from "@/server/db/schema";
import {
  AccessDeniedError,
  NotFoundError,
  type AccessContext,
} from "./index";
import { crossClientLinks, snapshotCounts } from "./qa-helpers";
import { createFixture, type Fixture } from "./test-fixtures";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { makeExpressReady } from "@/test-utils/express-ready";

// Base partagée : les tests ci-dessous ne doivent rien changer chez B (c'est ce
// qu'ils vérifient). Les scénarios qui modifient vraiment les données ont leur
// propre base neuve (voir « réattribution »).
let f: Fixture;

beforeAll(async () => {
  f = await createFixture();
}, 30_000);

afterAll(async () => {
  await f?.handle.close();
});

/** Contourne le typage comme le ferait un appel avec des données non validées. */
const brut = <T>(value: unknown) => value as T;

describe("QA isolation — A passe un identifiant de B à chaque fonction", () => {
  it("lectures : get et listes liées renvoient « introuvable », jamais la donnée de B", async () => {
    const { data, ids, ctx } = f;
    const calls: [string, () => Promise<unknown>][] = [
      ["clients.get", () => data.clients.get(ctx.a, ids.B)],
      ["users.get", () => data.users.get(ctx.a, ids.userB)],
      ["users.get(admin)", () => data.users.get(ctx.a, ids.admin)],
      ["screens.get", () => data.screens.get(ctx.a, ids.screenB)],
      ["screens.get(libre)", () => data.screens.get(ctx.a, ids.screenFree)],
      ["screenItems.list", () => data.screenItems.list(ctx.a, ids.screenB)],
      ["screenItems.get", () => data.screenItems.get(ctx.a, ids.itemB)],
      ["media.get", () => data.media.get(ctx.a, ids.mediaB)],
      ["campaigns.get", () => data.campaigns.get(ctx.a, ids.campaignB)],
      ["campaigns.listMedia", () => data.campaigns.listMedia(ctx.a, ids.campaignB)],
      ["campaigns.listScreens", () => data.campaigns.listScreens(ctx.a, ids.campaignB)],
      ["campaigns.listXiboEvents", () => data.campaigns.listXiboEvents(ctx.a, ids.campaignB)],
      ["expressBroadcasts.get", () => data.expressBroadcasts.get(ctx.a, ids.expressB)],
      ["expressBroadcasts.listScreens", () => data.expressBroadcasts.listScreens(ctx.a, ids.expressB)],
      ["jobs.get", () => data.jobs.get(ctx.a, ids.jobB)],
      ["jobs.get(système)", () => data.jobs.get(ctx.a, ids.jobSystem)],
      ["alerts.get", () => data.alerts.get(ctx.a, ids.alertB)],
      ["alerts.get(système)", () => data.alerts.get(ctx.a, ids.alertSystem)],
      ["auditLog.get", () => data.auditLog.get(ctx.a, ids.auditB)],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toBeInstanceOf(NotFoundError);
    }
  });

  it("écritures : rien n'est modifié chez B, aucune ligne d'audit", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    const calls: [string, () => Promise<unknown>][] = [
      ["clients.update", () => data.clients.update(ctx.a, ids.B, { name: "x" })],
      ["clients.delete", () => data.clients.delete(ctx.a, ids.B)],
      ["users.update", () => data.users.update(ctx.a, ids.userB, { name: "x" })],
      ["users.delete", () => data.users.delete(ctx.a, ids.userB)],
      ["screens.update", () => data.screens.update(ctx.a, ids.screenB, { name: "x" })],
      ["screens.update(libre)", () => data.screens.update(ctx.a, ids.screenFree, { name: "x" })],
      ["screens.assign(libre→A)", () => assignScreenWithoutXiboJob(f.handle.db, ctx.a, ids.screenFree, ids.A)],
      ["screens.assign(B→A)", () => assignScreenWithoutXiboJob(f.handle.db, ctx.a, ids.screenB, ids.A)],
      ["screens.delete", () => data.screens.delete(ctx.a, ids.screenB)],
      ["screenItems.add(écran B)", () =>
        data.screenItems.add(ctx.a, ids.screenB, { mediaId: ids.mediaA, position: 9 })],
      ["screenItems.add(écran libre)", () =>
        data.screenItems.add(ctx.a, ids.screenFree, { mediaId: ids.mediaA, position: 9 })],
      ["screenItems.add(média B)", () =>
        data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaB, position: 9 })],
      ["screenItems.update", () => data.screenItems.update(ctx.a, ids.itemB, { position: 5 })],
      ["screenItems.remove", () => data.screenItems.remove(ctx.a, ids.itemB)],
      ["media.update", () => data.media.update(ctx.a, ids.mediaB, { name: "x" })],
      ["media.delete", () => data.media.delete(ctx.a, ids.mediaB)],
      ["campaigns.update", () => data.campaigns.update(ctx.a, ids.campaignB, { name: "x" })],
      ["campaigns.delete", () => data.campaigns.delete(ctx.a, ids.campaignB)],
      ["campaigns.setMedia(campagne B)", () => data.campaigns.setMedia(ctx.a, ids.campaignB, [])],
      ["campaigns.setMedia(média B)", () => data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaB])],
      ["campaigns.setMedia(A + B)", () =>
        data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaA, ids.mediaB])],
      ["campaigns.setScreens(campagne B)", () => data.campaigns.setScreens(ctx.a, ids.campaignB, [])],
      ["campaigns.setScreens(écran B)", () =>
        data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenA, ids.screenB])],
      ["campaigns.setScreens(écran libre)", () =>
        data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenFree])],
      ["campaigns.addXiboEvent", () =>
        data.campaigns.addXiboEvent(ctx.a, ids.campaignB, { xiboEventId: 999, displayGroupId: 1 })],
      ["campaigns.removeXiboEvent", () => data.campaigns.removeXiboEvent(ctx.a, ids.campaignB, 502)],
      ["expressBroadcasts.update", () =>
        data.expressBroadcasts.update(ctx.a, ids.expressB, { status: "cancelled" })],
      // T10b1 : les écritures brutes sont refusées au client ; le chemin du service est attaqué aussi.
      ["expressBroadcasts.requestCancel", () =>
        data.expressBroadcasts.requestCancel(ctx.a, ids.expressB, new Date("2026-11-20T10:30:00Z"))],
      ["expressBroadcasts.createWithSyncJob(écran B)", () =>
        data.expressBroadcasts.createWithSyncJob(ctx.a, {
          mediaId: ids.mediaA,
          startsAt: new Date("2026-11-20T10:00:00Z"),
          endsAt: new Date("2026-11-20T11:00:00Z"),
          screenIds: [ids.screenA, ids.screenB],
        })],
      ["expressBroadcasts.createWithSyncJob(média B)", () =>
        data.expressBroadcasts.createWithSyncJob(ctx.a, {
          mediaId: ids.mediaB,
          startsAt: new Date("2026-11-20T10:00:00Z"),
          endsAt: new Date("2026-11-20T11:00:00Z"),
          screenIds: [ids.screenA],
        })],
      ["expressBroadcasts.delete", () => data.expressBroadcasts.delete(ctx.a, ids.expressB)],
      ["expressBroadcasts.create(écran B)", () =>
        data.expressBroadcasts.create(ctx.a, {
          mediaId: ids.mediaA,
          startsAt: new Date("2026-11-20T10:00:00Z"),
          endsAt: new Date("2026-11-20T11:00:00Z"),
          screenIds: [ids.screenA, ids.screenB],
        })],
      ["jobs.update", () => data.jobs.update(ctx.a, ids.jobB, { status: "failed" })],
      ["jobs.delete", () => data.jobs.delete(ctx.a, ids.jobB)],
      ["alerts.update", () => data.alerts.update(ctx.a, ids.alertB, { resolved: true })],
      ["alerts.delete", () => data.alerts.delete(ctx.a, ids.alertB)],
    ];
    for (const [name, call] of calls) {
      await expect(call(), name).rejects.toThrow();
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect(await data.screens.get(ctx.b, ids.screenB)).toMatchObject({ name: "Comptoir pains", clientId: ids.B });
    expect(await data.media.get(ctx.b, ids.mediaB)).toMatchObject({ name: "Croissants" });
    expect(await data.campaigns.get(ctx.b, ids.campaignB)).toMatchObject({ name: "Viennoiseries" });
    expect(await data.campaigns.listScreens(ctx.b, ids.campaignB)).toEqual([ids.screenB]);
    expect(await data.campaigns.listMedia(ctx.b, ids.campaignB)).toEqual([ids.mediaB]);
    expect(await data.campaigns.listScreens(ctx.a, ids.campaignA)).toEqual([ids.screenA]);
    expect(await data.campaigns.listMedia(ctx.a, ids.campaignA)).toEqual([ids.mediaA]);
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });

  it("un identifiant non textuel (tableau, objet, nombre) ne renvoie jamais la ligne de B", async () => {
    const { data, ids, ctx } = f;
    for (const id of [[ids.mediaB], { id: ids.mediaB }, 0, null, undefined, ""]) {
      const result = await data.media.get(ctx.a, brut<string>(id)).catch(() => "refusé");
      expect(result, JSON.stringify(id)).toBe("refusé");
    }
    for (const id of [[ids.screenB], { id: ids.screenB }]) {
      const result = await data.screens.get(ctx.a, brut<string>(id)).catch(() => "refusé");
      expect(result).toBe("refusé");
    }
  });

  it("un identifiant de type injection SQL est traité comme du texte", async () => {
    const { data, ctx } = f;
    for (const id of ["' OR '1'='1", "x' OR client_id IS NOT NULL --", "%"]) {
      await expect(data.media.get(ctx.a, id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.campaigns.get(ctx.a, id)).rejects.toBeInstanceOf(NotFoundError);
    }
  });
});

describe("QA isolation — champs ajoutés au mépris des types", () => {
  const ATTAQUES = (B: string, otherId: string) => [
    { clientId: B },
    { client_id: B },
    { id: otherId },
    { createdAt: new Date("2000-01-01") },
    { updatedAt: new Date("2000-01-01") },
    { screenId: otherId },
    { campaignId: otherId },
    { actorUserId: otherId },
    { __proto__: { clientId: B } },
    JSON.parse(`{"__proto__": {"clientId": "${B}"}}`) as object,
    { constructor: { prototype: { clientId: B } } },
  ];

  it("update : chaque dépôt refuse les champs en trop, même pour l'admin", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    const targets: [string, (patch: object) => Promise<unknown>, object][] = [
      ["clients", (p) => data.clients.update(ctx.adminAsA, ids.A, brut(p)), { name: "pirate" }],
      ["users", (p) => data.users.update(ctx.admin, ids.userA, brut(p)), { name: "pirate" }],
      ["screens(client)", (p) => data.screens.update(ctx.a, ids.screenA, brut(p)), { name: "pirate" }],
      ["screens(admin)", (p) => data.screens.update(ctx.admin, ids.screenA, brut(p)), { name: "pirate" }],
      ["screenItems", (p) => data.screenItems.update(ctx.a, ids.itemA, brut(p)), { position: 4 }],
      ["media(client)", (p) => data.media.update(ctx.a, ids.mediaA, brut(p)), { name: "pirate" }],
      ["media(admin)", (p) => data.media.update(ctx.admin, ids.mediaA, brut(p)), { name: "pirate" }],
      ["campaigns", (p) => data.campaigns.update(ctx.a, ids.campaignA, brut(p)), { name: "pirate" }],
      ["campaigns(admin)", (p) => data.campaigns.update(ctx.admin, ids.campaignA, brut(p)), { name: "pirate" }],
      // T10b1 : écriture brute réservée à l'admin global (le client est refusé d'office, voir express-raw-writes.test.ts).
      ["express(admin)", (p) => data.expressBroadcasts.update(ctx.admin, ids.expressA, brut(p)), { status: "cancelled" }],
      ["jobs", (p) => data.jobs.update(ctx.admin, ids.jobA, brut(p)), { status: "running" }],
      ["alerts", (p) => data.alerts.update(ctx.admin, ids.alertA, brut(p)), { resolved: true }],
    ];
    for (const [name, update, valid] of targets) {
      // Le patch « honnête » est accepté (sinon le test ne prouverait rien)…
      await expect(update(valid), `${name} patch valide`).resolves.toBeDefined();
      for (const attaque of ATTAQUES(ids.B, ids.screenB)) {
        // …mais pas avec un champ en plus. Les clés héritées par prototype ne
        // sont pas des champs propres : elles sont ignorées (vérifié plus bas).
        const hasOwnKeys = Object.keys(attaque).length > 0;
        const result = await update({ ...valid, ...attaque }).then(
          () => "accepté",
          () => "refusé",
        );
        if (hasOwnKeys) expect(result, `${name} ${JSON.stringify(Object.keys(attaque))}`).toBe("refusé");
      }
    }
    // Aucune ligne n'a changé de client.
    const screenA = await handle.db.select().from(screens).where(eq(screens.id, ids.screenA));
    expect(screenA[0]!.clientId).toBe(ids.A);
    const mediaA = await handle.db.select().from(media).where(eq(media.id, ids.mediaA));
    expect(mediaA[0]!.clientId).toBe(ids.A);
    const itemA = await handle.db.select().from(screenItems).where(eq(screenItems.id, ids.itemA));
    expect(itemA[0]!.screenId).toBe(ids.screenA);
    expect(await data.campaigns.get(ctx.admin, ids.campaignA)).toMatchObject({ clientId: ids.A });
    expect(await data.expressBroadcasts.get(ctx.admin, ids.expressA)).toMatchObject({ clientId: ids.A });
    expect(await data.jobs.get(ctx.admin, ids.jobA)).toMatchObject({ clientId: ids.A });
    expect(await data.alerts.get(ctx.admin, ids.alertA)).toMatchObject({ clientId: ids.A });
    const after = await snapshotCounts(handle.db);
    expect(after.screens).toBe(before.screens);
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });

  it("propriété clientId non énumérable ou héritée : jamais écrite", async () => {
    const { data, ids, ctx } = f;
    const cache = { name: "Caché" };
    Object.defineProperty(cache, "clientId", { value: ids.B, enumerable: false });
    await data.media.update(ctx.a, ids.mediaA, brut(cache)).catch(() => undefined);
    expect((await data.media.get(ctx.admin, ids.mediaA)).clientId).toBe(ids.A);

    const herite = Object.create({ clientId: ids.B }) as { name: string };
    herite.name = "Hérité";
    await data.media.update(ctx.a, ids.mediaA, brut(herite)).catch(() => undefined);
    expect((await data.media.get(ctx.admin, ids.mediaA)).clientId).toBe(ids.A);

    const created = await data.media
      .create(ctx.a, brut(Object.assign(Object.create({ clientId: ids.B }) as object, {
        name: "Nouveau",
        type: "image",
        sizeBytes: 1,
        mimeType: "image/png",
      })))
      .catch(() => undefined);
    if (created) expect(created.clientId).toBe(ids.A);
    const cacheCreate = { name: "N2", type: "image", sizeBytes: 1, mimeType: "image/png" };
    Object.defineProperty(cacheCreate, "clientId", { value: ids.B, enumerable: false });
    const created2 = await data.media.create(ctx.a, brut(cacheCreate)).catch(() => undefined);
    if (created2) expect(created2.clientId).toBe(ids.A);
    expect((await data.media.list(ctx.b)).map((m) => m.id)).toEqual([ids.mediaB]);
  });

  it("create : client_id (snake_case), id imposé ou champs Xibo refusés pour un client", async () => {
    const { data, ids, ctx } = f;
    const base = { name: "M", type: "image", sizeBytes: 1, mimeType: "image/png" };
    for (const extra of [
      { client_id: ids.B },
      { id: ids.mediaB },
      { xiboMediaId: 4242 },
      { createdAt: new Date("2000-01-01") },
    ]) {
      await expect(data.media.create(ctx.a, brut({ ...base, ...extra })), JSON.stringify(extra)).rejects.toThrow();
    }
    const campaign = {
      name: "C",
      frequency: "daily",
      allDay: true,
      startDate: "2026-11-23",
      mode: "replace",
    };
    for (const extra of [{ client_id: ids.B }, { id: ids.campaignB }, { clientId: ids.B }]) {
      await expect(data.campaigns.create(ctx.a, brut({ ...campaign, ...extra }))).rejects.toThrow();
    }
    await expect(
      data.jobs.create(ctx.a, brut({ type: "publish", status: "succeeded" })),
    ).rejects.toThrow();
    await expect(data.jobs.create(ctx.a, brut({ type: "publish", clientId: null }))).rejects.toThrow();
    await expect(
      data.expressBroadcasts.create(ctx.a, brut({
        mediaId: ids.mediaA,
        startsAt: new Date("2026-11-20T10:00:00Z"),
        endsAt: new Date("2026-11-20T11:00:00Z"),
        screenIds: [],
        xiboEventId: 77,
      })),
    ).rejects.toThrow();
    // T10b1 : par le service, un client B glissé dans la saisie est refusé, un numéro d'événement est ignoré.
    const serviceInput = {
      mediaId: ids.mediaA,
      startsAt: new Date("2026-11-20T10:00:00Z"),
      endsAt: new Date("2026-11-20T11:00:00Z"),
      screenIds: [ids.screenA],
    };
    await expect(
      data.expressBroadcasts.createWithSyncJob(ctx.a, brut({ ...serviceInput, clientId: ids.B })),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await makeExpressReady(f.handle.db, { mediaIds: [ids.mediaA], screenIds: [ids.screenA] });
    const { broadcast } = await data.expressBroadcasts.createWithSyncJob(ctx.a, brut({ ...serviceInput, xiboEventId: 77 }));
    expect(broadcast).toMatchObject({ clientId: ids.A, xiboEventId: null, status: "pending" });
    await expect(
      data.screenItems.add(ctx.a, ids.screenA, brut({ mediaId: ids.mediaA, position: 1, screenId: ids.screenB })),
    ).rejects.toThrow();
    await expect(
      data.screenItems.add(ctx.a, ids.screenA, brut({ mediaId: ids.mediaA, position: 1, xiboWidgetId: 5 })),
    ).rejects.toThrow();
    expect((await data.media.list(ctx.b)).map((m) => m.id)).toEqual([ids.mediaB]);
    expect((await data.campaigns.list(ctx.b)).map((c) => c.id)).toEqual([ids.campaignB]);
  });

  it("options de liste : un filtre clientId glissé dans les options n'élargit pas le périmètre", async () => {
    const { data, ids, ctx } = f;
    const opts = brut<never>({ clientId: ids.B, unassignedOnly: false, unresolvedOnly: false, where: "1=1" });
    expect((await data.screens.list(ctx.a, opts)).map((s) => s.clientId)).toEqual([ids.A]);
    expect((await data.alerts.list(ctx.a, opts)).every((a) => a.clientId === ids.A)).toBe(true);
    expect((await data.auditLog.list(ctx.a, opts)).every((a) => a.clientId === ids.A)).toBe(true);
    expect(await data.screens.list(ctx.a, { unassignedOnly: true })).toEqual([]);
  });

  it("journal d'audit : limite extrême ou invalide ne fait rien fuiter", async () => {
    const { data, ids, ctx } = f;
    for (const limit of [0, -5, 1e9]) {
      const list = await data.auditLog.list(ctx.a, { limit });
      expect(list.every((r) => r.clientId === ids.A), String(limit)).toBe(true);
    }
    // Valeurs non entières : refusées par la base (erreur), jamais de fuite.
    for (const limit of [2.5, Number.NaN, brut<number>("10; delete from audit_log")]) {
      const list = await data.auditLog.list(ctx.a, { limit }).catch(() => []);
      expect(list.every((r) => r.clientId === ids.A)).toBe(true);
    }
    // Lecture seule (T12 : `search` et `actions`, admin global, pour la page « Journal »).
    expect(Object.keys(data.auditLog).sort()).toEqual(["actions", "get", "list", "search"]);
  });
});

describe("QA isolation — contextes incohérents", () => {
  it.each<[string, (ids: Fixture["ids"]) => AccessContext]>([
    ["client sans commerce (null)", (ids) => ({ userId: ids.userA, role: "client", clientId: null })],
    ["client avec commerce vide", (ids) => ({ userId: ids.userA, role: "client", clientId: "" })],
    ["client sans clientId du tout", (ids) => brut({ userId: ids.userA, role: "client" })],
    ["client « en tant que » B", (ids) => ({ userId: ids.userA, role: "client", clientId: ids.A, actingAsClientId: ids.B })],
    ["admin avec un commerce", (ids) => ({ userId: ids.admin, role: "admin", clientId: ids.B })],
    ["admin clientId absent", (ids) => brut({ userId: ids.admin, role: "admin" })],
    ["admin « en tant que » vide", (ids) => ({ userId: ids.admin, role: "admin", clientId: null, actingAsClientId: "" })],
    ["rôle en majuscules", (ids) => brut({ userId: ids.admin, role: "ADMIN", clientId: null })],
    ["rôle absent", (ids) => brut({ userId: ids.admin, clientId: null })],
    ["userId non textuel", () => brut({ userId: 42, role: "admin", clientId: null })],
    ["contexte nul", () => brut(null)],
    ["contexte indéfini", () => brut(undefined)],
  ])("%s : aucune lecture, aucune écriture", async (_nom, make) => {
    const { data, ids, handle } = f;
    const ctx = make(ids);
    const before = await snapshotCounts(handle.db);
    const calls: (() => Promise<unknown>)[] = [
      () => data.clients.list(ctx),
      () => data.users.list(ctx),
      () => data.screens.list(ctx),
      () => data.media.list(ctx),
      () => data.campaigns.list(ctx),
      () => data.expressBroadcasts.list(ctx),
      () => data.jobs.list(ctx),
      () => data.alerts.list(ctx),
      () => data.auditLog.list(ctx),
      () => data.media.get(ctx, ids.mediaB),
      () => data.screenItems.list(ctx, ids.screenB),
      () => data.media.create(ctx, { name: "x", type: "image", sizeBytes: 1, mimeType: "image/png" }),
      () => data.jobs.create(ctx, { type: "publish" }),
      () => data.media.update(ctx, ids.mediaB, { name: "x" }),
      () => data.campaigns.delete(ctx, ids.campaignB),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("admin « en tant que » un client inexistant : ne voit rien, n'écrit rien", async () => {
    const { data, ids, handle } = f;
    const ctx: AccessContext = { userId: ids.admin, role: "admin", clientId: null, actingAsClientId: "fantome" };
    const before = await snapshotCounts(handle.db);
    expect(await data.screens.list(ctx)).toEqual([]);
    expect(await data.media.list(ctx)).toEqual([]);
    expect(await data.clients.list(ctx)).toEqual([]);
    expect(await data.users.list(ctx)).toEqual([]);
    expect(await data.auditLog.list(ctx)).toEqual([]);
    await expect(data.clients.get(ctx, ids.A)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.media.get(ctx, ids.mediaA)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.media.create(ctx, { name: "x", type: "image", sizeBytes: 1, mimeType: "image/png" }),
    ).rejects.toThrow();
    await expect(
      data.users.create(ctx, { email: "x@example.com", name: "x", role: "client" }),
    ).rejects.toThrow();
    await expect(data.jobs.create(ctx, { type: "publish" })).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("utilisateur inexistant (session périmée) : l'écriture est annulée avec son audit", async () => {
    const { data, ids, handle } = f;
    const ctx: AccessContext = { userId: "utilisateur-supprime", role: "client", clientId: ids.A };
    const before = await snapshotCounts(handle.db);
    const nameBefore = (await data.media.get(f.ctx.a, ids.mediaA)).name;
    await expect(
      data.media.create(ctx, { name: "x", type: "image", sizeBytes: 1, mimeType: "image/png" }),
    ).rejects.toThrow();
    await expect(data.media.update(ctx, ids.mediaA, { name: "renommé" })).rejects.toThrow();
    await expect(data.screenItems.remove(ctx, ids.itemA)).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect((await data.media.get(f.ctx.a, ids.mediaA)).name).toBe(nameBefore);
  });
});

describe("QA isolation — admin dans l'espace de A", () => {
  it("ne lit, ne modifie, ne supprime rien de B et n'agit pas en admin global", async () => {
    const { data, ids, ctx, handle } = f;
    const as = ctx.adminAsA;
    const before = await snapshotCounts(handle.db);
    const reads: (() => Promise<unknown>)[] = [
      () => data.clients.get(as, ids.B),
      () => data.users.get(as, ids.userB),
      () => data.users.get(as, ids.admin),
      () => data.screens.get(as, ids.screenB),
      () => data.screens.get(as, ids.screenFree),
      () => data.screenItems.get(as, ids.itemB),
      () => data.media.get(as, ids.mediaB),
      () => data.campaigns.listXiboEvents(as, ids.campaignB),
      () => data.expressBroadcasts.get(as, ids.expressB),
      () => data.jobs.get(as, ids.jobSystem),
      () => data.alerts.get(as, ids.alertSystem),
      () => data.auditLog.get(as, ids.auditB),
    ];
    for (const r of reads) await expect(r()).rejects.toBeInstanceOf(NotFoundError);
    const writes: (() => Promise<unknown>)[] = [
      () => data.clients.create(as, { name: "Nouveau" }),
      () => data.clients.delete(as, ids.A),
      () => data.clients.update(as, ids.B, { active: false }),
      () => data.users.create(as, { email: "n@example.com", name: "n", role: "admin" }),
      () => data.users.create(as, { email: "n@example.com", name: "n", role: "client", clientId: ids.B }),
      () => data.users.update(as, ids.userB, { active: false }),
      () => assignScreenWithoutXiboJob(f.handle.db, as, ids.screenFree, ids.A),
      () => assignScreenWithoutXiboJob(f.handle.db, as, ids.screenA, ids.B),
      () => data.screens.create(as, { name: "x", xiboDisplayId: 900, clientId: ids.B }),
      () => data.screens.update(as, ids.screenB, { xiboPlaylistId: 1 }),
      () => data.campaigns.addXiboEvent(as, ids.campaignB, { xiboEventId: 600, displayGroupId: 1 }),
      () => data.campaigns.setScreens(as, ids.campaignA, [ids.screenB]),
      () => data.campaigns.setMedia(as, ids.campaignA, [ids.mediaB]),
      () => data.screenItems.add(as, ids.screenA, { mediaId: ids.mediaB, position: 3 }),
      () => data.alerts.create(as, { clientId: ids.B, type: "t", message: "m" }),
      () => data.alerts.create(as, { clientId: null, type: "t", message: "m" }),
      () => data.jobs.create(as, { clientId: ids.B, type: "publish" }),
      () => data.jobs.update(as, ids.jobB, { status: "failed" }),
    ];
    for (const w of writes) await expect(w()).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });
});

describe("QA isolation — réattribution d'un écran déjà utilisé", () => {
  let shared: Fixture;
  beforeAll(() => {
    shared = f;
  });
  beforeEach(async () => {
    f = await createFixture();
  }, 30_000);
  afterEach(async () => {
    await f.handle.close();
    f = shared;
  });

  // Scénario : l'écran « Vitrine » de A (avec un média de A dans sa playlist,
  // visé par une campagne de A et une diffusion express de A) est réattribué à
  // B. Soit la garde refuse, soit elle nettoie les liens ; dans tous les cas, il
  // ne doit rester AUCUN lien entre les données de A et un écran de B.
  it("A → B : aucun média, campagne ou diffusion de A ne reste accroché à l'écran de B", async () => {
    const { ids, ctx, handle } = f;
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B).catch(() => undefined);
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });

  it("A → B : B ne voit aucun média de A dans la playlist de l'écran", async () => {
    const { data, ids, ctx } = f;
    const assigned = await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B).then(
      () => true,
      () => false,
    );
    if (!assigned) return;
    const items = await data.screenItems.list(ctx.b, ids.screenA);
    expect(items.map((i) => i.mediaId)).not.toContain(ids.mediaA);
  });

  it("A → B : la campagne de A ne vise plus l'écran devenu celui de B", async () => {
    const { data, ids, ctx } = f;
    const assigned = await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B).then(
      () => true,
      () => false,
    );
    if (!assigned) return;
    expect(await data.campaigns.listScreens(ctx.a, ids.campaignA)).not.toContain(ids.screenA);
  });

  it("A → libre → B : même exigence en deux temps", async () => {
    const { ids, ctx, handle } = f;
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, null).catch(() => undefined);
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B).catch(() => undefined);
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });

  it("vers un client inexistant : refusé, écran inchangé, pas d'audit", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenFree, "fantome")).rejects.toThrow();
    expect((await data.screens.get(ctx.admin, ids.screenFree)).clientId).toBeNull();
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("écran libre → A : fonctionne et l'écran apparaît chez A seulement", async () => {
    const { data, ids, ctx } = f;
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenFree, ids.A);
    expect((await data.screens.list(ctx.a)).map((s) => s.id)).toContain(ids.screenFree);
    expect((await data.screens.list(ctx.b)).map((s) => s.id)).not.toContain(ids.screenFree);
  });
});
