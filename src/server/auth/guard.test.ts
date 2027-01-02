// Garde d'accès : validation du contexte, règles de rôle et contraintes de la base.
import { existsSync } from "node:fs";
import path from "node:path";
import { getTableName, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "@/server/db/unsafe-system";
import * as schema from "@/server/db/schema";
import { resolveScope } from "./context";
import {
  AccessDeniedError,
  EXPRESS_RAW_WRITE_DENIED,
  NotFoundError,
  ValidationError,
  type AccessContext,
} from "./index";
import { createFixture, type Fixture } from "./test-fixtures";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { makeExpressReady } from "@/test-utils/express-ready";

let f: Fixture;

beforeAll(async () => {
  // Base vierge : « crée toutes les tables du schéma » vérifie les migrations elles-mêmes.
  f = await createFixture({ vierge: true });
}, 30_000);

afterAll(async () => {
  await f?.handle.close();
});

describe("migrations", () => {
  it("le dossier des migrations est absolu et ne dépend pas du dossier courant", () => {
    expect(path.isAbsolute(MIGRATIONS_FOLDER)).toBe(true);
    expect(existsSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"))).toBe(true);
  });

  it("crée toutes les tables du schéma", async () => {
    // Base PGlite : le résultat brut a la forme { rows }.
    const result = (await f.handle.db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    )) as unknown as { rows: { table_name: string }[] };
    const existing = result.rows.map((r) => r.table_name);
    const expected = Object.values(schema)
      .filter((v) => typeof v === "object" && v !== null && Symbol.for("drizzle:IsDrizzleTable") in v)
      .map((t) => getTableName(t as typeof schema.clients));
    expect(expected.length).toBeGreaterThanOrEqual(15);
    expect(existing).toEqual(expect.arrayContaining(expected));
  });
});

describe("contexte d'accès", () => {
  const A = "client-a";
  it.each<[string, AccessContext]>([
    ["sans utilisateur", { userId: "", role: "client", clientId: A }],
    ["client sans commerce", { userId: "u", role: "client", clientId: null }],
    ["client qui prétend agir en tant qu'un autre", { userId: "u", role: "client", clientId: A, actingAsClientId: "b" }],
    ["admin avec un commerce", { userId: "u", role: "admin", clientId: A }],
    ["admin « en tant que » vide", { userId: "u", role: "admin", clientId: null, actingAsClientId: "" }],
    ["rôle inconnu", { userId: "u", role: "super" as "admin", clientId: null }],
  ])("refuse un contexte incohérent : %s", (_nom, ctx) => {
    expect(() => resolveScope(ctx)).toThrow(AccessDeniedError);
  });

  it("déduit le bon périmètre", () => {
    expect(resolveScope({ userId: "u", role: "client", clientId: A })).toEqual({ kind: "client", clientId: A });
    expect(resolveScope({ userId: "u", role: "admin", clientId: null })).toEqual({ kind: "all" });
    expect(
      resolveScope({ userId: "u", role: "admin", clientId: null, actingAsClientId: A }),
    ).toEqual({ kind: "client", clientId: A });
  });

  it("un contexte invalide ne lit rien", async () => {
    await expect(
      f.data.screens.list({ userId: f.ids.userA, role: "client", clientId: null }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("un identifiant inexistant donne « introuvable »", async () => {
    await expect(f.data.screens.get(f.ctx.admin, "inexistant")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("rôles", () => {
  it("un client ne crée ni client, ni utilisateur, ni écran, ni alerte, même pour lui-même", async () => {
    const { ctx, data, ids } = f;
    await expect(data.clients.create(ctx.a, { name: "X" })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.users.create(ctx.a, { email: "x@example.com", name: "X", role: "client", clientId: ids.A }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.screens.create(ctx.a, { clientId: ids.A, name: "X", xiboDisplayId: 9001 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.alerts.create(ctx.a, { type: "t", message: "m" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("un client ne s'attribue pas de droits : pas de changement de rôle", async () => {
    await expect(
      f.data.users.update(f.ctx.adminAsA, f.ids.userA, { role: "admin" } as never),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("créer un admin : admin global seulement", async () => {
    const { ctx, data } = f;
    await expect(
      data.users.create(ctx.adminAsA, { email: "a2@example.com", name: "A2", role: "admin" }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    const created = await data.users.create(ctx.admin, {
      email: "  A2@Example.com ",
      name: "A2",
      role: "admin",
    });
    expect(created).toMatchObject({ email: "a2@example.com", clientId: null, role: "admin" });
  });

  it("l'admin dans l'espace de A crée un utilisateur rattaché d'office à A", async () => {
    const created = await f.data.users.create(f.ctx.adminAsA, {
      email: "serveur@comptoir.example.com",
      name: "Serveur",
      role: "client",
    });
    expect(created.clientId).toBe(f.ids.A);
  });

  it("un client crée un média rattaché d'office à son commerce", async () => {
    const created = await f.data.media.create(f.ctx.a, {
      name: "Menu",
      type: "image",
      sizeBytes: 1,
      mimeType: "image/jpeg",
    });
    expect(created.clientId).toBe(f.ids.A);
    await f.data.media.delete(f.ctx.a, created.id);
  });

  it("l'admin global doit préciser le client d'un média ou d'une campagne", async () => {
    await expect(
      f.data.media.create(f.ctx.admin, { name: "M", type: "image", sizeBytes: 1, mimeType: "image/png" } as never),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("attribution d'un écran par l'admin global, tracée", async () => {
    const { ctx, data, ids } = f;
    const screen = await data.screens.create(ctx.admin, { name: "Caisse", xiboDisplayId: 7001 });
    expect(screen.clientId).toBeNull();
    const assigned = await assignScreenWithoutXiboJob(f.handle.db, ctx.admin, screen.id, ids.B);
    expect(assigned.clientId).toBe(ids.B);
    expect((await data.screens.list(ctx.b)).map((s) => s.id)).toContain(screen.id);
    const [last] = await data.auditLog.list(ctx.b, { limit: 1 });
    expect(last).toMatchObject({ action: "screen.assign", targetId: screen.id, actorUserId: ids.admin });
  });
});

describe("contraintes de la base", () => {
  it("refuse un utilisateur client sans client_id (base et garde)", async () => {
    await expect(
      f.handle.db.insert(schema.users).values({ email: "orphelin@example.com", name: "O", role: "client" }),
    ).rejects.toThrow();
    await expect(
      f.data.users.create(f.ctx.admin, { email: "orphelin@example.com", name: "O", role: "client" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuse un admin rattaché à un client", async () => {
    await expect(
      f.handle.db
        .insert(schema.users)
        .values({ email: "adm@example.com", name: "Adm", role: "admin", clientId: f.ids.A }),
    ).rejects.toThrow();
    await expect(
      f.data.users.create(f.ctx.admin, { email: "adm@example.com", name: "Adm", role: "admin", clientId: f.ids.A }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("refuse deux écrans avec le même display_id Xibo", async () => {
    await expect(
      f.handle.db.insert(schema.screens).values({ name: "Doublon", xiboDisplayId: 101 }),
    ).rejects.toThrow();
    await expect(
      f.data.screens.create(f.ctx.admin, { clientId: f.ids.B, name: "Doublon", xiboDisplayId: 101 }),
    ).rejects.toThrow();
  });

  it("refuse deux utilisateurs avec le même e-mail", async () => {
    await expect(
      f.handle.db
        .insert(schema.users)
        .values({ email: "gerant@comptoir.example.com", name: "Bis", role: "client", clientId: f.ids.A }),
    ).rejects.toThrow();
  });

  it("refuse de supprimer un média encore utilisé sur un écran", async () => {
    await expect(f.data.media.delete(f.ctx.a, f.ids.mediaA)).rejects.toThrow();
    expect(await f.data.media.get(f.ctx.a, f.ids.mediaA)).toBeDefined();
  });

  it("refuse de supprimer une campagne qui a encore des événements Xibo", async () => {
    await expect(f.data.campaigns.delete(f.ctx.a, f.ids.campaignA)).rejects.toThrow();
    expect(await f.data.campaigns.get(f.ctx.a, f.ids.campaignA)).toBeDefined();
  });

  it("refuse de supprimer un client qui a encore des données", async () => {
    await expect(f.data.clients.delete(f.ctx.admin, f.ids.B)).rejects.toThrow();
  });

  it.each([
    ["jour de semaine hors 1–7", { weekdays: [0] }],
    ["« certains jours » sans jour", { frequency: "weekdays" as const, weekdays: [] }],
    ["heure mal écrite", { startTime: "8h" }],
    ["heure de fin 25:00", { endTime: "25:00" }],
    ["toute la journée avec des heures", { allDay: true }],
    ["fin avant le début", { endDate: "2026-11-01" }],
  ])("campagne refusée : %s", async (_nom, override) => {
    await expect(
      f.handle.db.insert(schema.campaigns).values({
        clientId: f.ids.A,
        name: "Invalide",
        frequency: "daily",
        allDay: false,
        startTime: "08:00",
        endTime: "11:00",
        startDate: "2026-11-23",
        mode: "replace",
        ...override,
      }),
    ).rejects.toThrow();
  });

  it("campagne valide : certains jours, fin à 24:00, sans date de fin", async () => {
    const created = await f.data.campaigns.create(f.ctx.a, {
      name: "Week-end",
      frequency: "weekdays",
      weekdays: [6, 7],
      startTime: "18:00",
      endTime: "24:00",
      startDate: "2026-03-28",
      mode: "rotation",
    });
    expect(created).toMatchObject({ weekdays: [6, 7], endDate: null, status: "active" });
  });

  it("les instants traversent le changement d'heure sans décalage (Paris, 29 mars 2026)", async () => {
    // 01:30 UTC = 03:30 heure d'été, juste après le passage 02:00 → 03:00.
    const startsAt = new Date("2026-03-29T00:30:00Z");
    const endsAt = new Date("2026-03-29T01:30:00Z");
    // T10b1 : le client crée par le service (écriture brute réservée à l'admin global).
    await makeExpressReady(f.handle.db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    const { broadcast: created } = await f.data.expressBroadcasts.createWithSyncJob(f.ctx.a, {
      mediaId: f.ids.mediaA,
      startsAt,
      endsAt,
      screenIds: [f.ids.screenA],
    });
    expect(created.startsAt.toISOString()).toBe(startsAt.toISOString());
    expect(created.endsAt.getTime() - created.startsAt.getTime()).toBe(3_600_000);
    expect(
      created.endsAt.toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris" }),
    ).toBe("03:30:00");
    // Suppression : refusée au client (T10b1), faite par l'admin global.
    await expect(f.data.expressBroadcasts.delete(f.ctx.a, created.id)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await f.data.expressBroadcasts.delete(f.ctx.admin, created.id);
  });

  // T10b1 : contrainte de la base vérifiée par les deux chemins d'écriture (brut admin global, service client).
  it("refuse une diffusion express qui finit avant de commencer", async () => {
    const reversed = {
      mediaId: f.ids.mediaA,
      startsAt: new Date("2026-11-20T11:00:00Z"),
      endsAt: new Date("2026-11-20T10:00:00Z"),
    };
    await makeExpressReady(f.handle.db, { mediaIds: [f.ids.mediaA], screenIds: [f.ids.screenA] });
    const before = (await f.data.expressBroadcasts.list(f.ctx.admin)).length;
    await expect(
      f.data.expressBroadcasts.create(f.ctx.admin, { ...reversed, clientId: f.ids.A, screenIds: [] }),
    ).rejects.toThrow();
    await expect(
      f.data.expressBroadcasts.createWithSyncJob(f.ctx.a, { ...reversed, screenIds: [f.ids.screenA] }),
    ).rejects.toThrow();
    expect(await f.data.expressBroadcasts.list(f.ctx.admin)).toHaveLength(before);
  });
});
