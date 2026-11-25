// Tests QA (T03, tour 2) : attaques sur les règles ajoutées après la première
// QA (réattribution d'écran, jobs, vignette, statut des diffusions express,
// suppressions liées à Xibo, contraintes, unicité).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { campaignScreens, expressBroadcastScreens, jobs, screenItems, users } from "@/server/db/schema";
import { AccessDeniedError, EXPRESS_ALREADY_OVER, NotFoundError, ValidationError, type AccessContext } from "./index";
import { crossClientLinks, snapshotCounts } from "./qa-helpers";
import { createFixture, type Fixture } from "./test-fixtures";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { makeExpressReady } from "@/test-utils/express-ready";

let f: Fixture;

beforeEach(async () => {
  f = await createFixture();
}, 30_000);

afterEach(async () => {
  await f?.handle.close();
});

const brut = <T>(value: unknown) => value as T;

/** Détache l'écran de A de sa campagne et de sa diffusion express (système). */
async function freeScreenA() {
  await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, f.ids.screenA));
  await f.handle.db
    .delete(expressBroadcastScreens)
    .where(eq(expressBroadcastScreens.screenId, f.ids.screenA));
}

describe("QA tour 2 — réattribution d'un écran", () => {
  it("refusée (campagne ou diffusion) : playlist intacte, aucune ligne d'audit, rien de changé", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B)).rejects.toBeInstanceOf(ValidationError);
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, null)).rejects.toBeInstanceOf(ValidationError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect(await data.screenItems.list(ctx.a, ids.screenA)).toHaveLength(1);
  });

  it("refusée aussi quand seule une diffusion express (même annulée) vise l'écran", async () => {
    const { data, ids, ctx, handle } = f;
    await handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, ids.screenA));
    // T10b1 : annulation par le service (l'écriture brute est réservée à l'admin global).
    await data.expressBroadcasts.requestCancel(ctx.a, ids.expressA, new Date("2026-11-20T10:30:00Z"));
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).status).toBe("cancelled");
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B)).rejects.toBeInstanceOf(ValidationError);
    expect((await data.screens.get(ctx.a, ids.screenA)).clientId).toBe(ids.A);
  });

  it("vers un client inexistant : la playlist vidée est restaurée (transaction annulée)", async () => {
    const { data, ids, ctx, handle } = f;
    await freeScreenA();
    const before = await snapshotCounts(handle.db);
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, "fantome")).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect(await data.screenItems.list(ctx.a, ids.screenA)).toHaveLength(1);
  });

  it("vers le même client : sans effet (playlist gardée, pas d'audit)", async () => {
    const { ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.A);
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("A → B acceptée : playlist vidée, aucun lien entre clients, B ne voit rien de A, A ne voit plus l'écran", async () => {
    const { data, ids, ctx, handle } = f;
    await freeScreenA();
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B);
    expect(await crossClientLinks(handle.db)).toEqual([]);
    expect(await data.screenItems.list(ctx.b, ids.screenA)).toEqual([]);
    await expect(data.screens.get(ctx.a, ids.screenA)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.screenItems.get(ctx.a, ids.itemA)).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaA, position: 0 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenA])).rejects.toThrow();
    // B peut maintenant l'utiliser avec SES médias, pas ceux de A.
    await data.screenItems.add(ctx.b, ids.screenA, { mediaId: ids.mediaB, position: 0 });
    await expect(
      data.screenItems.add(ctx.admin, ids.screenA, { mediaId: ids.mediaA, position: 1 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });

  it("audit : une ligne par client, et aucune ligne visible par l'un ne contient l'identifiant de l'autre", async () => {
    const { data, ids, ctx } = f;
    await freeScreenA();
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B);
    const forA = await data.auditLog.list(ctx.a, { limit: 500 });
    const forB = await data.auditLog.list(ctx.b, { limit: 500 });
    const unassign = forA.filter((r) => r.action === "screen.unassign");
    const assign = forB.filter((r) => r.action === "screen.assign");
    expect(unassign).toHaveLength(1);
    expect(assign).toHaveLength(1);
    expect(unassign[0]).toMatchObject({ targetId: ids.screenA, clientId: ids.A, actorUserId: ids.admin });
    expect(assign[0]).toMatchObject({ targetId: ids.screenA, clientId: ids.B, actorUserId: ids.admin });
    const textA = JSON.stringify(forA);
    const textB = JSON.stringify(forB);
    for (const idB of [ids.B, ids.userB, ids.mediaB, ids.screenB]) expect(textA).not.toContain(idB);
    for (const idA of [ids.A, ids.userA, ids.mediaA, ids.itemA, ids.campaignA]) expect(textB).not.toContain(idA);
  });

  it("A → libre → B : playlist vidée dès la libération, deux lignes « retiré / attribué »", async () => {
    const { data, ids, ctx, handle } = f;
    await freeScreenA();
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, null);
    expect(await handle.db.select().from(screenItems).where(eq(screenItems.screenId, ids.screenA))).toEqual([]);
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B);
    expect(await crossClientLinks(handle.db)).toEqual([]);
    const all = await data.auditLog.list(ctx.admin, { limit: 500 });
    expect(all.filter((r) => r.targetId === ids.screenA).map((r) => r.action).sort()).toEqual([
      "screen.assign",
      "screen.unassign",
    ]);
  });

  it("refusée à l'admin dans l'espace d'un client et au client lui-même", async () => {
    const { ids, ctx, handle } = f;
    await freeScreenA();
    const before = await snapshotCounts(handle.db);
    for (const c of [ctx.a, ctx.b, ctx.adminAsA]) {
      await expect(assignScreenWithoutXiboJob(f.handle.db, c, ids.screenA, ids.B)).rejects.toThrow();
      await expect(assignScreenWithoutXiboJob(f.handle.db, c, ids.screenFree, c.clientId ?? ids.A)).rejects.toThrow();
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });
});

describe("QA tour 2 — jobs", () => {
  it.each<[string, Record<string, unknown>]>([
    ["étapes", { steps: [{ name: "Publié", status: "succeeded" }] }],
    ["statut", { status: "succeeded" }],
    ["tentatives", { attempts: 3 }],
    ["erreur", { error: "x" }],
    ["étape courante", { currentStep: "fin" }],
    ["dates", { startedAt: new Date(), finishedAt: new Date() }],
    ["id imposé", { id: "job-pirate" }],
  ])("un client ne peut pas créer un job avec : %s", async (_nom, extra) => {
    const before = await snapshotCounts(f.handle.db);
    await expect(f.data.jobs.create(f.ctx.a, brut({ type: "publish", ...extra }))).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });

  it.each<[string, unknown]>([
    ["inconnu", "rm -rf"],
    ["majuscules", "PUBLISH"],
    ["espace", "publish "],
    ["vide", ""],
    ["tableau", ["publish"]],
    ["objet qui se déguise", { toString: () => "publish" }],
    ["nul", null],
  ])("type de job refusé (%s), pour le client comme pour l'admin", async (_nom, type) => {
    const before = await snapshotCounts(f.handle.db);
    await expect(f.data.jobs.create(f.ctx.a, brut({ type }))).rejects.toThrow();
    await expect(f.data.jobs.create(f.ctx.admin, brut({ type, clientId: f.ids.A }))).rejects.toThrow();
    expect(await snapshotCounts(f.handle.db)).toEqual(before);
  });

  it("la base refuse aussi un type inconnu écrit sans passer par la garde (worker)", async () => {
    await expect(f.handle.db.insert(jobs).values(brut({ type: "inconnu" }))).rejects.toThrow();
  });

  it("un client ne fait avancer, ne relance, ne supprime aucun job, même le sien", async () => {
    const { data, ids, ctx, handle } = f;
    const own = await data.jobs.create(ctx.a, { type: "publish", payload: { screenId: ids.screenA } });
    expect(own).toMatchObject({ status: "pending", steps: [], attempts: 0, clientId: ids.A });
    const before = await snapshotCounts(handle.db);
    await expect(data.jobs.update(ctx.a, own.id, { status: "succeeded" })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.update(ctx.a, own.id, { steps: [] })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.jobs.delete(ctx.a, own.id)).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("l'admin (ou le worker via la garde) écrit les étapes", async () => {
    const { data, ids, ctx } = f;
    const job = await data.jobs.create(ctx.admin, {
      clientId: ids.A,
      type: "prepare_screen",
      steps: [{ key: "dg", label: "Display group", status: "pending" }],
    });
    const updated = await data.jobs.update(ctx.admin, job.id, {
      status: "running",
      steps: [{ key: "dg", label: "Display group", status: "succeeded" }],
    });
    expect(updated.steps).toEqual([{ key: "dg", label: "Display group", status: "succeeded" }]);
    expect((await data.jobs.get(ctx.a, job.id)).status).toBe("running");
  });
});

describe("QA tour 2 — vignette (thumbnailPath)", () => {
  it("un client ne l'écrit ni à la création ni en modification, même vide ou nulle", async () => {
    const { data, ids, ctx, handle } = f;
    const base = { name: "M", type: "image" as const, sizeBytes: 1, mimeType: "image/png" };
    const before = await snapshotCounts(handle.db);
    for (const thumbnailPath of [`../${ids.B}/thumb.png`, "", null, undefined]) {
      await expect(data.media.create(ctx.a, { ...base, thumbnailPath })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(
        data.media.update(ctx.a, ids.mediaA, { name: "x", thumbnailPath }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect((await data.media.get(ctx.a, ids.mediaA)).thumbnailPath).toBeNull();
  });

  it("l'équipe Tevee (globale ou dans l'espace de A) peut l'écrire sur un média de A", async () => {
    const { data, ids, ctx } = f;
    const m = await data.media.update(ctx.adminAsA, ids.mediaA, { thumbnailPath: "thumbs/a.png" });
    expect(m.thumbnailPath).toBe("thumbs/a.png");
    await expect(
      data.media.update(ctx.adminAsA, ids.mediaB, { thumbnailPath: "thumbs/b.png" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("QA tour 2 — statut des diffusions express", () => {
  const period = {
    startsAt: new Date("2026-12-01T10:00:00Z"),
    endsAt: new Date("2026-12-01T11:00:00Z"),
  };

  it.each(["active", "ended", "failed", "cancelled", null])(
    "un client ne crée pas une diffusion au statut %s",
    async (status) => {
      const before = await snapshotCounts(f.handle.db);
      await expect(
        f.data.expressBroadcasts.create(f.ctx.a, brut({ mediaId: f.ids.mediaA, ...period, screenIds: [f.ids.screenA], status })),
      ).rejects.toThrow();
      expect(await snapshotCounts(f.handle.db)).toEqual(before);
    },
  );

  // T10b1 : écriture brute refusée au client (même « en attente ») ; le service crée toujours « en attente ».
  it("un client crée « en attente » (explicite ou non) : brut refusé, par le service toujours « en attente »", async () => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(
      data.expressBroadcasts.create(ctx.a, { mediaId: ids.mediaA, ...period, screenIds: [] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.expressBroadcasts.create(ctx.a, { mediaId: ids.mediaA, ...period, screenIds: [], status: "pending" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
    await makeExpressReady(handle.db, { mediaIds: [ids.mediaA], screenIds: [ids.screenA] });
    const a = await data.expressBroadcasts.createWithSyncJob(ctx.a, { mediaId: ids.mediaA, ...period, screenIds: [ids.screenA] });
    const b = await data.expressBroadcasts.createWithSyncJob(
      ctx.a,
      brut({ mediaId: ids.mediaA, ...period, screenIds: [ids.screenA], status: "active" }),
    );
    expect([a.broadcast.status, b.broadcast.status]).toEqual(["pending", "pending"]);
  });

  // T10b1 : toute écriture brute du client est refusée ; l'annulation passe par le service.
  it("un client peut seulement annuler (par le service), et pas « dés-annuler »", async () => {
    const { data, ids, ctx } = f;
    for (const status of ["active", "ended", "failed", "pending", "cancelled", null]) {
      await expect(
        data.expressBroadcasts.update(ctx.a, ids.expressA, brut({ status })),
        String(status),
      ).rejects.toThrow();
    }
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).status).toBe("pending");
    await data.expressBroadcasts.requestCancel(ctx.a, ids.expressA, new Date("2026-11-20T10:30:00Z"));
    await expect(data.expressBroadcasts.update(ctx.a, ids.expressA, { status: "pending" })).rejects.toThrow();
    await expect(
      data.expressBroadcasts.update(ctx.a, ids.expressA, brut({ status: "cancelled", xiboEventId: null })),
    ).rejects.toThrow();
    // Une annulée sans événement Xibo ne se ré-annule pas (rien à retirer).
    await expect(
      data.expressBroadcasts.requestCancel(ctx.a, ids.expressA, new Date("2026-11-20T10:31:00Z")),
    ).rejects.toThrow(EXPRESS_ALREADY_OVER);
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).status).toBe("cancelled");
  });

  // T10b1 : écriture brute réservée à l'admin global ; dans l'espace d'un client, il passe par le service.
  it("l'équipe Tevee (hors espace client) peut écrire les autres statuts ; dans l'espace d'un client, refusé", async () => {
    const { data, ids, ctx } = f;
    await expect(
      data.expressBroadcasts.update(ctx.adminAsA, ids.expressA, { status: "active", xiboEventId: 9001 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await data.expressBroadcasts.get(ctx.admin, ids.expressA)).toMatchObject({ status: "pending", xiboEventId: null });
    const e = await data.expressBroadcasts.update(ctx.admin, ids.expressA, { status: "active", xiboEventId: 9001 });
    expect(e).toMatchObject({ status: "active", xiboEventId: 9001 });
  });
});

describe("QA tour 2 — suppression refusée quand un identifiant Xibo est renseigné", () => {
  it("média avec xiboMediaId : refusé pour le client comme pour l'admin, sans audit ; accepté une fois l'id effacé", async () => {
    const { data, ids, ctx, handle } = f;
    const m = await data.media.create(ctx.admin, {
      clientId: ids.A, name: "Envoyé", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 7777,
    });
    const before = await snapshotCounts(handle.db);
    await expect(data.media.delete(ctx.a, m.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(data.media.delete(ctx.admin, m.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(data.media.update(ctx.a, m.id, brut({ xiboMediaId: null }))).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
    await data.media.update(ctx.admin, m.id, { xiboMediaId: null });
    await data.media.delete(ctx.a, m.id);
  });

  it.each([
    ["display group", { xiboDisplayGroupId: 3001 }],
    ["playlist", { xiboPlaylistId: 3002 }],
    ["layout", { xiboLayoutId: 3003 }],
    ["campagne Xibo", { xiboCampaignId: 3004 }],
  ])("écran avec %s : suppression refusée, sans audit", async (_nom, xibo) => {
    const { data, ids, ctx, handle } = f;
    const s = await data.screens.create(ctx.admin, { clientId: ids.A, name: "Préparé", xiboDisplayId: 3000, ...xibo });
    const before = await snapshotCounts(handle.db);
    await expect(data.screens.delete(ctx.admin, s.id)).rejects.toBeInstanceOf(ValidationError);
    await expect(data.screens.delete(ctx.adminAsA, s.id)).rejects.toBeInstanceOf(ValidationError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });

  it("diffusion express avec xiboEventId : suppression refusée, même par l'admin", async () => {
    const { data, ids, ctx, handle } = f;
    await data.expressBroadcasts.update(ctx.admin, ids.expressA, { xiboEventId: 8888 });
    const before = await snapshotCounts(handle.db);
    // T10b1 : le client n'a jamais le droit de supprimer ; l'admin global est refusé tant que l'événement est enregistré.
    await expect(data.expressBroadcasts.delete(ctx.a, ids.expressA)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.expressBroadcasts.delete(ctx.admin, ids.expressA)).rejects.toBeInstanceOf(ValidationError);
    expect(await snapshotCounts(handle.db)).toEqual(before);
  });
});

describe("QA tour 2 — contraintes et unicité", () => {
  it("campagne : passer de « toute la journée » à « plage horaire » sans heures est refusé", async () => {
    const { data, ctx } = f;
    const c = await data.campaigns.create(ctx.a, {
      name: "Journée", frequency: "daily", allDay: true, startDate: "2026-12-01", mode: "replace",
    });
    await expect(data.campaigns.update(ctx.a, c.id, { allDay: false })).rejects.toThrow();
    await expect(data.campaigns.update(ctx.a, c.id, { allDay: false, startTime: "08:00" })).rejects.toThrow();
    await expect(data.campaigns.update(ctx.a, f.ids.campaignA, { endTime: null })).rejects.toThrow();
    expect((await data.campaigns.get(ctx.a, c.id)).allDay).toBe(true);
    const ok = await data.campaigns.update(ctx.a, c.id, { allDay: false, startTime: "08:00", endTime: "24:00" });
    expect(ok).toMatchObject({ allDay: false, startTime: "08:00", endTime: "24:00" });
  });

  it.each([
    ["display group", "xiboDisplayGroupId", 202],
    ["display", "xiboDisplayId", 102],
  ] as const)("identifiant Xibo (%s) de l'écran de B recopié sur l'écran de A : refusé, sans audit", async (_n, field, value) => {
    const { data, ids, ctx, handle } = f;
    const before = await snapshotCounts(handle.db);
    await expect(data.screens.update(ctx.admin, ids.screenA, { [field]: value })).rejects.toThrow();
    expect(await snapshotCounts(handle.db)).toEqual(before);
    expect((await data.screens.get(ctx.admin, ids.screenA))[field]).not.toBe(value);
  });

  it("playlist et layout Xibo : un seul écran chacun ; plusieurs écrans sans valeur restent permis", async () => {
    const { data, ids, ctx } = f;
    await data.screens.update(ctx.admin, ids.screenB, { xiboPlaylistId: 4001, xiboLayoutId: 5001 });
    await expect(data.screens.update(ctx.admin, ids.screenA, { xiboPlaylistId: 4001 })).rejects.toThrow();
    await expect(data.screens.update(ctx.admin, ids.screenA, { xiboLayoutId: 5001 })).rejects.toThrow();
    await data.screens.create(ctx.admin, { name: "Libre 2", xiboDisplayId: 4100 });
    await data.screens.create(ctx.admin, { name: "Libre 3", xiboDisplayId: 4101 });
  });

  it("e-mail : la base refuse un doublon de casse différente même sans passer par la garde (better-auth)", async () => {
    const { handle, ids, data, ctx } = f;
    await expect(
      handle.db.insert(users).values({ email: "GERANT@Martin.Example.COM", name: "x", role: "client", clientId: ids.A }),
    ).rejects.toThrow();
    await expect(
      handle.db.update(users).set({ email: "Gerant@Martin.example.com" }).where(eq(users.id, ids.userA)),
    ).rejects.toThrow();
    await expect(data.users.update(ctx.admin, ids.userA, { email: " GERANT@martin.example.com " })).rejects.toThrow();
    expect((await data.users.get(ctx.admin, ids.userA)).email).toBe("gerant@comptoir.example.com");
  });
});

describe("QA tour 2 — aucun ancien trou rouvert", () => {
  it("après un parcours complet (création, association, réattribution), aucun lien entre clients", async () => {
    const { data, ids, ctx, handle } = f;
    const as: AccessContext = ctx.adminAsA;
    const m = await data.media.create(as, { name: "Nouveau", type: "image", sizeBytes: 1, mimeType: "image/png" });
    const c = await data.campaigns.create(ctx.a, {
      name: "Parcours", frequency: "weekdays", weekdays: [1, 3], startTime: "09:00", endTime: "10:00",
      startDate: "2026-03-29", mode: "rotation",
    });
    await data.campaigns.setMedia(ctx.a, c.id, [m.id, ids.mediaA]);
    await data.campaigns.setScreens(ctx.a, c.id, [ids.screenA]);
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenFree, ids.A);
    await data.screenItems.add(ctx.a, ids.screenFree, { mediaId: m.id, position: 0 });
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenFree, ids.B);
    await data.screenItems.add(ctx.b, ids.screenFree, { mediaId: ids.mediaB, position: 0 });
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B)).rejects.toThrow();
    expect(await crossClientLinks(handle.db)).toEqual([]);
  });
});
