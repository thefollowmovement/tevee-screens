// Règles de la garde ajoutées après la revue T03 (tour 2) : réattribution d'un
// écran, champs réservés au système, statut d'une diffusion express,
// suppression d'une ligne encore liée à Xibo, types de jobs, contraintes.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { clampLimit } from "./repositories/audit-log";
import { AccessDeniedError, EXPRESS_DELETE_SCHEDULED, EXPRESS_RAW_WRITE_DENIED, ValidationError } from "./index";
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

describe("réattribution d'un écran", () => {
  it("refusée tant que l'écran est visé par une campagne ou une diffusion de son client", async () => {
    const { data, ids, ctx } = f;
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B)).rejects.toThrow(
      // T108a : la campagne de la fixture (sans date de fin) bloque, et le refus la nomme.
      new ValidationError(
        "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Petit-déj. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression.",
      ),
    );
    // Retiré de la campagne mais encore dans la diffusion express : toujours refusé.
    await data.campaigns.setScreens(ctx.a, ids.campaignA, []);
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, null)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await data.screens.get(ctx.admin, ids.screenA)).clientId).toBe(ids.A);
    expect(await data.screenItems.list(ctx.a, ids.screenA)).toHaveLength(1);
  });

  it("une fois libéré de ses liens : vide la playlist et trace une ligne par client, sans l'autre client", async () => {
    const { data, ids, ctx } = f;
    await data.campaigns.setScreens(ctx.a, ids.campaignA, []);
    // T10b1 : le client ne supprime pas une diffusion express ; l'équipe Tevee (admin global) le fait.
    await expect(data.expressBroadcasts.delete(ctx.a, ids.expressA)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, ids.expressA);

    const screen = await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenA, ids.B);
    expect(screen.clientId).toBe(ids.B);
    expect(await data.screenItems.list(ctx.b, ids.screenA)).toEqual([]);

    const [forA] = await data.auditLog.list(ctx.a, { limit: 1 });
    expect(forA).toMatchObject({ action: "screen.unassign", targetId: ids.screenA, clientId: ids.A });
    expect(JSON.stringify(forA!.details)).not.toContain(ids.B);
    const [forB] = await data.auditLog.list(ctx.b, { limit: 1 });
    expect(forB).toMatchObject({ action: "screen.assign", targetId: ids.screenA, clientId: ids.B });
    expect(JSON.stringify(forB!.details)).not.toContain(ids.A);
  });

  it("vers « non attribué » : vide aussi la playlist", async () => {
    const { data, ids, ctx } = f;
    await data.screenItems.add(ctx.admin, ids.screenB, { mediaId: ids.mediaB, position: 1 });
    await data.campaigns.setScreens(ctx.b, ids.campaignB, []);
    await expect(data.expressBroadcasts.delete(ctx.b, ids.expressB)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, ids.expressB);
    await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, ids.screenB, null);
    expect(await data.screenItems.list(ctx.admin, ids.screenB)).toEqual([]);
    const [last] = await data.auditLog.list(ctx.b, { limit: 1 });
    expect(last).toMatchObject({ action: "screen.unassign", clientId: ids.B });
  });
});

describe("champs réservés à l'équipe Tevee et au système", () => {
  it("vignette (thumbnailPath) : ni à la création ni en modification par un client", async () => {
    const { data, ids, ctx } = f;
    await expect(
      data.media.create(ctx.a, {
        name: "x",
        type: "image",
        sizeBytes: 1,
        mimeType: "image/png",
        thumbnailPath: "vignettes/autre-client.webp",
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.media.update(ctx.a, ids.mediaA, { thumbnailPath: "vignettes/autre-client.webp" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await data.media.get(ctx.a, ids.mediaA)).thumbnailPath).toBeNull();
    const updated = await data.media.update(ctx.adminAsA, ids.mediaA, {
      thumbnailPath: "vignettes/a.webp",
    });
    expect(updated.thumbnailPath).toBe("vignettes/a.webp");
  });
});

describe("statut d'une diffusion express", () => {
  const period = {
    startsAt: new Date("2026-11-25T10:00:00Z"),
    endsAt: new Date("2026-11-25T11:00:00Z"),
  };
  /** Pendant la diffusion `expressA` du jeu de test (20/11/2026, 10:00–11:00 UTC). */
  const duringExpressA = new Date("2026-11-20T10:30:00Z");

  // T10b1 : l'écriture brute est refusée au client ; le même cas passe par le service.
  it("créée par un client : écriture brute refusée ; par le service, toujours « en attente »", async () => {
    const { data, ids, ctx } = f;
    await expect(
      data.expressBroadcasts.create(ctx.a, { ...period, mediaId: ids.mediaA, screenIds: [ids.screenA] }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.expressBroadcasts.create(ctx.a, {
        ...period,
        mediaId: ids.mediaA,
        screenIds: [],
        status: "active",
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await data.expressBroadcasts.list(ctx.a)).toHaveLength(1);
    await makeExpressReady(f.handle.db, { mediaIds: [ids.mediaA], screenIds: [ids.screenA] });
    const { broadcast: created } = await data.expressBroadcasts.createWithSyncJob(ctx.a, {
      ...period,
      mediaId: ids.mediaA,
      screenIds: [ids.screenA],
    });
    expect(created.status).toBe("pending");
  });

  it("un client ne peut qu'annuler, par le service ; écriture brute refusée ; les autres statuts sont réservés", async () => {
    const { data, ids, ctx } = f;
    for (const status of ["active", "ended", "failed", "pending", "cancelled"] as const) {
      await expect(
        data.expressBroadcasts.update(ctx.a, ids.expressA, { status }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect((await data.expressBroadcasts.get(ctx.a, ids.expressA)).status).toBe("pending");
    const { broadcast: cancelled } = await data.expressBroadcasts.requestCancel(ctx.a, ids.expressA, duringExpressA);
    expect(cancelled.status).toBe("cancelled");
    const active = await data.expressBroadcasts.update(ctx.admin, ids.expressB, { status: "active" });
    expect(active.status).toBe("active");
  });
});

describe("suppression d'une ligne encore liée à Xibo", () => {
  it("média envoyé à Xibo : refusé tant que xiboMediaId est renseigné", async () => {
    const { data, ctx } = f;
    const m = await data.media.create(ctx.a, { name: "x", type: "image", sizeBytes: 1, mimeType: "image/png" });
    await data.media.update(ctx.admin, m.id, { xiboMediaId: 3001 });
    await expect(data.media.delete(ctx.a, m.id)).rejects.toThrow(
      new ValidationError("Ce média n'est pas encore retiré des écrans\u00a0: réessayez dans un instant."),
    );
    await data.media.update(ctx.admin, m.id, { xiboMediaId: null });
    await data.media.delete(ctx.a, m.id);
  });

  it("diffusion express programmée dans Xibo : refusée tant que xiboEventId est renseigné", async () => {
    const { data, ids, ctx } = f;
    await data.expressBroadcasts.update(ctx.admin, ids.expressA, { xiboEventId: 4001 });
    // Le client (et l'admin dans l'espace) n'a jamais le droit de supprimer (T10b1) ;
    // l'admin global est refusé tant que l'événement est enregistré, sans jargon.
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(data.expressBroadcasts.delete(c, ids.expressA)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    await expect(data.expressBroadcasts.delete(ctx.admin, ids.expressA)).rejects.toThrow(
      new ValidationError(EXPRESS_DELETE_SCHEDULED),
    );
    expect(EXPRESS_DELETE_SCHEDULED).not.toMatch(/xibo/i);
    expect(await data.expressBroadcasts.get(ctx.a, ids.expressA)).toBeDefined();
  });

  it("écran préparé dans Xibo (display group, playlist…) : refusé", async () => {
    const { data, ids, ctx } = f;
    await expect(data.screens.delete(ctx.admin, ids.screenA)).rejects.toBeInstanceOf(ValidationError);
    const bare = await data.screens.create(ctx.admin, { name: "Nu", xiboDisplayId: 8001 });
    await data.screens.delete(ctx.admin, bare.id);
  });
});

describe("jobs", () => {
  it("type limité à la liste autorisée (garde et base)", async () => {
    const { data, ctx, handle } = f;
    await expect(
      data.jobs.create(ctx.a, { type: "rm -rf" as "publish" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      handle.db.insert(schema.jobs).values({ type: "inconnu" as "publish" }),
    ).rejects.toThrow();
    for (const type of schema.JOB_TYPES) {
      expect((await data.jobs.create(ctx.admin, { type })).type).toBe(type);
    }
  });

  it("un client n'écrit ni les étapes ni le statut", async () => {
    const { data, ids, ctx } = f;
    const steps = [{ key: "x", label: "X", status: "succeeded" as const }];
    await expect(data.jobs.create(ctx.a, { type: "publish", steps })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(data.jobs.update(ctx.a, ids.jobA, { steps })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(data.jobs.update(ctx.a, ids.jobA, { status: "succeeded" })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    const created = await data.jobs.create(ctx.a, { type: "publish", payload: { screenId: ids.screenA } });
    expect(created).toMatchObject({ status: "pending", steps: [], clientId: ids.A });
    expect((await data.jobs.create(ctx.admin, { type: "sync", steps })).steps).toEqual(steps);
  });
});

describe("contraintes ajoutées", () => {
  it("e-mail unique sans tenir compte de la casse (base)", async () => {
    await expect(
      f.handle.db.insert(schema.users).values({
        email: "GERANT@Comptoir.example.com",
        name: "Bis",
        role: "client",
        clientId: f.ids.A,
      }),
    ).rejects.toThrow();
  });

  it("display group, playlist et layout Xibo uniques par écran (vides autorisés)", async () => {
    const { db } = f.handle;
    await db
      .update(schema.screens)
      .set({ xiboPlaylistId: 301, xiboLayoutId: 401 })
      .where(eq(schema.screens.id, f.ids.screenA));
    for (const values of [
      { xiboDisplayGroupId: 201 },
      { xiboPlaylistId: 301 },
      { xiboLayoutId: 401 },
    ]) {
      await expect(
        db.insert(schema.screens).values({ name: "Doublon", xiboDisplayId: 9100, ...values }),
      ).rejects.toThrow();
    }
    await db.insert(schema.screens).values([
      { name: "Vide 1", xiboDisplayId: 9101 },
      { name: "Vide 2", xiboDisplayId: 9102 },
    ]);
  });

  it("campagne « pas toute la journée » : heures de début et de fin obligatoires", async () => {
    for (const times of [{ startTime: null, endTime: "11:00" }, { startTime: "08:00", endTime: null }]) {
      await expect(
        f.data.campaigns.create(f.ctx.a, {
          name: "x",
          frequency: "daily",
          allDay: false,
          startDate: "2026-11-23",
          mode: "replace",
          ...times,
        }),
      ).rejects.toThrow();
    }
  });

  it("journal d'audit : limite entière entre 1 et 500", async () => {
    expect([clampLimit(undefined), clampLimit(2.7), clampLimit(0), clampLimit(-5), clampLimit(10_000), clampLimit(Number.NaN)]).toEqual([
      100, 2, 1, 1, 500, 100,
    ]);
    expect(await f.data.auditLog.list(f.ctx.admin, { limit: 1.9 })).toHaveLength(1);
  });
});
