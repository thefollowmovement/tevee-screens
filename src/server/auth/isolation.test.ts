// Isolation des clients : pour chaque table métier, le client A ne peut ni
// lire, ni lister, ni modifier, ni supprimer, ni créer pour le client B, ni
// déplacer une ligne vers B. L'admin voit tout ; « en tant que A », il est
// limité à A.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  alerts,
  campaigns,
  clients,
  expressBroadcasts,
  jobs,
  media,
  screens,
  users,
} from "@/server/db/schema";
import { AccessDeniedError, EXPRESS_RAW_WRITE_DENIED, NotFoundError, type AccessContext } from "./index";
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

type Ids = Fixture["ids"];
type Row = { id: string };

interface TableCase {
  name: string;
  idA: (ids: Ids) => string;
  idB: (ids: Ids) => string;
  /** Lecture brute (sans garde) pour vérifier qu'un refus n'a rien changé. */
  read: (id: string) => Promise<unknown>;
  list: (ctx: AccessContext) => Promise<Row[]>;
  get: (ctx: AccessContext, id: string) => Promise<Row>;
  update: (ctx: AccessContext, id: string) => Promise<unknown>;
  remove: (ctx: AccessContext, id: string) => Promise<unknown>;
  /** Création d'une ligne pour le client donné. */
  createFor: (ctx: AccessContext, clientId: string) => Promise<unknown>;
  /** Tentative de déplacer la ligne vers un autre client (null si sans objet). */
  move: ((ctx: AccessContext, id: string, clientId: string) => Promise<unknown>) | null;
  /** Qui, du côté de A, a le droit de modifier (le client lui-même ou l'admin dans son espace). */
  ownWriter: "a" | "adminAsA";
}

let n = 0;
const unique = () => `${Date.now()}-${++n}`;
// Contourne volontairement les types, comme le ferait un appel mal écrit.
const sneaky = <T,>(value: object) => value as T;

const readRow = (table: Parameters<typeof eqId>[0]) => async (id: string) => {
  const [row] = await f.handle.db.select().from(table).where(eqId(table, id));
  return row;
};
function eqId(
  table:
    | typeof clients
    | typeof users
    | typeof screens
    | typeof media
    | typeof campaigns
    | typeof expressBroadcasts
    | typeof jobs
    | typeof alerts,
  id: string,
) {
  return eq(table.id, id);
}

const cases: TableCase[] = [
  {
    name: "clients",
    idA: (i) => i.A,
    idB: (i) => i.B,
    read: readRow(clients),
    list: (c) => f.data.clients.list(c),
    get: (c, id) => f.data.clients.get(c, id),
    update: (c, id) => f.data.clients.update(c, id, { city: `Ville ${unique()}` }),
    remove: (c, id) => f.data.clients.delete(c, id),
    createFor: (c) => f.data.clients.create(c, { name: `Client ${unique()}` }),
    move: null,
    ownWriter: "adminAsA",
  },
  {
    name: "users",
    idA: (i) => i.userA,
    idB: (i) => i.userB,
    read: readRow(users),
    list: (c) => f.data.users.list(c),
    get: (c, id) => f.data.users.get(c, id),
    update: (c, id) => f.data.users.update(c, id, { name: `Nom ${unique()}` }),
    remove: (c, id) => f.data.users.delete(c, id),
    createFor: (c, clientId) =>
      f.data.users.create(c, {
        email: `u${unique()}@example.com`,
        name: "Employé",
        role: "client",
        clientId,
      }),
    move: (c, id, clientId) => f.data.users.update(c, id, sneaky({ clientId })),
    ownWriter: "adminAsA",
  },
  {
    name: "screens",
    idA: (i) => i.screenA,
    idB: (i) => i.screenB,
    read: readRow(screens),
    list: (c) => f.data.screens.list(c),
    get: (c, id) => f.data.screens.get(c, id),
    update: (c, id) => f.data.screens.update(c, id, { name: `Écran ${unique()}` }),
    remove: (c, id) => f.data.screens.delete(c, id),
    createFor: (c, clientId) =>
      f.data.screens.create(c, {
        clientId,
        name: "Écran",
        xiboDisplayId: 10_000 + ++n,
      }),
    move: (c, id, clientId) => f.data.screens.update(c, id, sneaky({ clientId })),
    ownWriter: "a",
  },
  {
    name: "media",
    idA: (i) => i.mediaA,
    idB: (i) => i.mediaB,
    read: readRow(media),
    list: (c) => f.data.media.list(c),
    get: (c, id) => f.data.media.get(c, id),
    update: (c, id) => f.data.media.update(c, id, { name: `Média ${unique()}` }),
    remove: (c, id) => f.data.media.delete(c, id),
    createFor: (c, clientId) =>
      f.data.media.create(c, {
        clientId,
        name: "Affiche",
        type: "image",
        sizeBytes: 10,
        mimeType: "image/png",
      }),
    move: (c, id, clientId) => f.data.media.update(c, id, sneaky({ clientId })),
    ownWriter: "a",
  },
  {
    name: "campaigns",
    idA: (i) => i.campaignA,
    idB: (i) => i.campaignB,
    read: readRow(campaigns),
    list: (c) => f.data.campaigns.list(c),
    get: (c, id) => f.data.campaigns.get(c, id),
    update: (c, id) => f.data.campaigns.update(c, id, { name: `Campagne ${unique()}` }),
    remove: (c, id) => f.data.campaigns.delete(c, id),
    createFor: (c, clientId) =>
      f.data.campaigns.create(c, {
        clientId,
        name: "Soldes",
        frequency: "once",
        allDay: true,
        startDate: "2026-12-01",
        endDate: "2026-12-02",
        mode: "rotation",
      }),
    move: (c, id, clientId) => f.data.campaigns.update(c, id, sneaky({ clientId })),
    ownWriter: "a",
  },
  {
    name: "express_broadcasts",
    idA: (i) => i.expressA,
    idB: (i) => i.expressB,
    read: readRow(expressBroadcasts),
    list: (c) => f.data.expressBroadcasts.list(c),
    get: (c, id) => f.data.expressBroadcasts.get(c, id),
    // T10b1 : un client (ou l'admin dans son espace) ne modifie une diffusion
    // qu'en l'annulant par le service, et n'en crée que par le service ; les
    // écritures brutes sont refusées (voir express-raw-writes.test.ts).
    update: (c, id) => f.data.expressBroadcasts.requestCancel(c, id, new Date("2026-11-20T10:30:00Z")),
    remove: (c, id) => f.data.expressBroadcasts.delete(c, id),
    createFor: (c, clientId) =>
      f.data.expressBroadcasts.createWithSyncJob(c, {
        clientId,
        mediaId: clientId === f.ids.B ? f.ids.mediaB : f.ids.mediaA,
        startsAt: new Date("2026-11-21T10:00:00Z"),
        endsAt: new Date("2026-11-21T11:00:00Z"),
        screenIds: [clientId === f.ids.B ? f.ids.screenB : f.ids.screenA],
      }),
    move: (c, id, clientId) => f.data.expressBroadcasts.update(c, id, sneaky({ clientId })),
    ownWriter: "a",
  },
  {
    name: "jobs",
    idA: (i) => i.jobA,
    idB: (i) => i.jobB,
    read: readRow(jobs),
    list: (c) => f.data.jobs.list(c),
    get: (c, id) => f.data.jobs.get(c, id),
    update: (c, id) => f.data.jobs.update(c, id, { attempts: ++n }),
    remove: (c, id) => f.data.jobs.delete(c, id),
    createFor: (c, clientId) => f.data.jobs.create(c, { clientId, type: "publish" }),
    move: (c, id, clientId) => f.data.jobs.update(c, id, sneaky({ clientId })),
    ownWriter: "adminAsA",
  },
  {
    name: "alerts",
    idA: (i) => i.alertA,
    idB: (i) => i.alertB,
    read: readRow(alerts),
    list: (c) => f.data.alerts.list(c),
    get: (c, id) => f.data.alerts.get(c, id),
    update: (c, id) => f.data.alerts.update(c, id, { message: `Message ${unique()}` }),
    remove: (c, id) => f.data.alerts.delete(c, id),
    createFor: (c, clientId) =>
      f.data.alerts.create(c, { clientId, type: "test", message: "Test" }),
    move: (c, id, clientId) => f.data.alerts.update(c, id, sneaky({ clientId })),
    ownWriter: "adminAsA",
  },
];

describe.each(cases)("isolation — table $name", (t) => {
  const idA = () => t.idA(f.ids);
  const idB = () => t.idB(f.ids);

  it("A liste ses lignes et jamais celles de B", async () => {
    const ids = (await t.list(f.ctx.a)).map((r) => r.id);
    expect(ids).toContain(idA());
    expect(ids).not.toContain(idB());
  });

  it("A lit sa ligne mais pas celle de B (introuvable, pas « interdit »)", async () => {
    expect((await t.get(f.ctx.a, idA())).id).toBe(idA());
    await expect(t.get(f.ctx.a, idB())).rejects.toBeInstanceOf(NotFoundError);
  });

  it("A ne peut pas modifier la ligne de B, qui reste inchangée", async () => {
    const before = await t.read(idB());
    await expect(t.update(f.ctx.a, idB())).rejects.toBeInstanceOf(NotFoundError);
    expect(await t.read(idB())).toEqual(before);
  });

  it("A ne peut pas supprimer la ligne de B", async () => {
    await expect(t.remove(f.ctx.a, idB())).rejects.toBeInstanceOf(NotFoundError);
    expect(await t.read(idB())).toBeDefined();
  });

  it("A ne peut pas créer de ligne pour B", async () => {
    await expect(t.createFor(f.ctx.a, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("l'admin dans l'espace de A ne peut pas créer pour B", async () => {
    await expect(t.createFor(f.ctx.adminAsA, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("le propriétaire (côté A) peut modifier sa ligne", async () => {
    await expect(t.update(f.ctx[t.ownWriter], idA())).resolves.toBeDefined();
  });

  it("refuse de déplacer une ligne de A vers B (même pour l'admin)", async () => {
    if (!t.move) return;
    for (const ctx of [f.ctx.a, f.ctx.adminAsA, f.ctx.admin]) {
      const before = await t.read(idA());
      await expect(t.move(ctx, idA(), f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
      expect(await t.read(idA())).toEqual(before);
    }
  });

  it("B ne voit pas non plus les lignes de A (symétrie)", async () => {
    const ids = (await t.list(f.ctx.b)).map((r) => r.id);
    expect(ids).toContain(idB());
    expect(ids).not.toContain(idA());
    await expect(t.get(f.ctx.b, idA())).rejects.toBeInstanceOf(NotFoundError);
  });

  it("l'admin voit les lignes de A et de B", async () => {
    const ids = (await t.list(f.ctx.admin)).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([idA(), idB()]));
    expect((await t.get(f.ctx.admin, idB())).id).toBe(idB());
  });

  it("l'admin dans l'espace de A est limité à A", async () => {
    const ids = (await t.list(f.ctx.adminAsA)).map((r) => r.id);
    expect(ids).toContain(idA());
    expect(ids).not.toContain(idB());
    await expect(t.get(f.ctx.adminAsA, idB())).rejects.toBeInstanceOf(NotFoundError);
    await expect(t.update(f.ctx.adminAsA, idB())).rejects.toBeInstanceOf(NotFoundError);
    await expect(t.remove(f.ctx.adminAsA, idB())).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("isolation — lignes sans client", () => {
  it("écrans non attribués, jobs et alertes techniques : admin global seulement", async () => {
    const { ids, ctx, data } = f;
    for (const c of [ctx.a, ctx.adminAsA]) {
      expect((await data.screens.list(c)).map((s) => s.id)).not.toContain(ids.screenFree);
      await expect(data.screens.get(c, ids.screenFree)).rejects.toBeInstanceOf(NotFoundError);
      expect((await data.jobs.list(c)).map((j) => j.id)).not.toContain(ids.jobSystem);
      expect((await data.alerts.list(c)).map((a) => a.id)).not.toContain(ids.alertSystem);
    }
    const free = await data.screens.list(ctx.admin, { unassignedOnly: true });
    expect(free.map((s) => s.id)).toEqual([ids.screenFree]);
    expect((await data.jobs.list(ctx.admin)).map((j) => j.id)).toContain(ids.jobSystem);
  });

  it("un client ne voit que les utilisateurs de son commerce (pas les admins)", async () => {
    const emails = (await f.data.users.list(f.ctx.a)).map((u) => u.email);
    expect(emails).toEqual(["gerant@comptoir.example.com"]);
  });
});

describe("isolation — écrans : attribution", () => {
  it("seul l'admin global attribue un écran", async () => {
    const { ids, ctx, data } = f;
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.a, ids.screenA, ids.B)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(assignScreenWithoutXiboJob(f.handle.db, ctx.adminAsA, ids.screenA, ids.B)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    expect((await data.screens.get(ctx.admin, ids.screenA)).clientId).toBe(ids.A);
  });

  it("le client ne modifie pas les identifiants Xibo ni l'état de son écran", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.screens.update(ctx.a, ids.screenA, { xiboDisplayGroupId: 999 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.screens.update(ctx.a, ids.screenA, { online: true })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(data.media.update(ctx.a, ids.mediaA, { xiboMediaId: 42 })).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
  });
});

describe("isolation — « ce qui passe sur l'écran » (screen_items)", () => {
  it("A ne lit pas la liste de l'écran de B ni un élément de B", async () => {
    const { ids, ctx, data } = f;
    expect((await data.screenItems.list(ctx.a, ids.screenA)).map((i) => i.id)).toEqual([ids.itemA]);
    await expect(data.screenItems.list(ctx.a, ids.screenB)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.screenItems.get(ctx.a, ids.itemB)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("A ne peut ni ajouter sur l'écran de B, ni modifier ou retirer un élément de B", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.screenItems.add(ctx.a, ids.screenB, { mediaId: ids.mediaA, position: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.screenItems.update(ctx.a, ids.itemB, { durationSeconds: 99 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.screenItems.remove(ctx.a, ids.itemB)).rejects.toBeInstanceOf(NotFoundError);
    expect(await data.screenItems.get(ctx.b, ids.itemB)).toMatchObject({ durationSeconds: null });
  });

  it("refuse le média de B sur l'écran de A (client : introuvable ; admin : interdit)", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.screenItems.add(ctx.a, ids.screenA, { mediaId: ids.mediaB, position: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.screenItems.add(ctx.adminAsA, ids.screenA, { mediaId: ids.mediaB, position: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.screenItems.add(ctx.admin, ids.screenA, { mediaId: ids.mediaB, position: 1 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await data.screenItems.list(ctx.admin, ids.screenA)).toHaveLength(1);
  });

  it("refuse de changer le média d'un élément et d'écrire l'id de widget Xibo côté client", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.screenItems.update(ctx.a, ids.itemA, sneaky({ mediaId: ids.mediaB })),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.screenItems.update(ctx.a, ids.itemA, { xiboWidgetId: 7 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("A ajoute, modifie et retire un de ses médias sur son écran", async () => {
    const { ids, ctx, data } = f;
    const item = await data.screenItems.add(ctx.a, ids.screenA, {
      mediaId: ids.mediaA,
      position: 1,
      durationSeconds: 15,
    });
    expect((await data.screenItems.update(ctx.a, item.id, { position: 2 })).position).toBe(2);
    await data.screenItems.remove(ctx.a, item.id);
    expect((await data.screenItems.list(ctx.a, ids.screenA)).map((i) => i.id)).toEqual([ids.itemA]);
  });
});

describe("isolation — médias et écrans d'une campagne", () => {
  it("A ne lit pas les médias, écrans ni événements Xibo d'une campagne de B", async () => {
    const { ids, ctx, data } = f;
    await expect(data.campaigns.listMedia(ctx.a, ids.campaignB)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.campaigns.listScreens(ctx.a, ids.campaignB)).rejects.toBeInstanceOf(NotFoundError);
    await expect(data.campaigns.listXiboEvents(ctx.a, ids.campaignB)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("A ne modifie pas les médias ni les écrans d'une campagne de B", async () => {
    const { ids, ctx, data } = f;
    await expect(data.campaigns.setMedia(ctx.a, ids.campaignB, [ids.mediaA])).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      data.campaigns.setScreens(ctx.a, ids.campaignB, [ids.screenA]),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await data.campaigns.listMedia(ctx.b, ids.campaignB)).toEqual([ids.mediaB]);
    expect(await data.campaigns.listScreens(ctx.b, ids.campaignB)).toEqual([ids.screenB]);
  });

  it("refuse l'écran ou le média de B dans la campagne de A (y compris pour l'admin)", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.campaigns.setScreens(ctx.a, ids.campaignA, [ids.screenA, ids.screenB]),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaB]),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      data.campaigns.setScreens(ctx.admin, ids.campaignA, [ids.screenB]),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.campaigns.setMedia(ctx.admin, ids.campaignA, [ids.mediaB]),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.campaigns.setScreens(ctx.admin, ids.campaignA, [ids.screenFree]),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await data.campaigns.listScreens(ctx.a, ids.campaignA)).toEqual([ids.screenA]);
    expect(await data.campaigns.listMedia(ctx.a, ids.campaignA)).toEqual([ids.mediaA]);
  });

  it("A règle l'ordre des médias de sa campagne", async () => {
    const { ids, ctx, data } = f;
    const second = await data.media.create(ctx.a, {
      name: "Second",
      type: "image",
      sizeBytes: 1,
      mimeType: "image/webp",
    });
    await data.campaigns.setMedia(ctx.a, ids.campaignA, [second.id, ids.mediaA]);
    expect(await data.campaigns.listMedia(ctx.a, ids.campaignA)).toEqual([second.id, ids.mediaA]);
    await data.campaigns.setMedia(ctx.a, ids.campaignA, [ids.mediaA]);
    await data.media.delete(ctx.a, second.id);
  });

  it("événements Xibo : le client ne peut pas en ajouter ni en retirer", async () => {
    const { ids, ctx, data } = f;
    await expect(
      data.campaigns.addXiboEvent(ctx.a, ids.campaignA, { xiboEventId: 900, displayGroupId: 201 }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.campaigns.removeXiboEvent(ctx.a, ids.campaignA, 501)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(
      data.campaigns.removeXiboEvent(ctx.adminAsA, ids.campaignB, 502),
    ).rejects.toBeInstanceOf(NotFoundError);
    // L'événement de B ne peut pas être retiré via une campagne de A.
    await expect(data.campaigns.removeXiboEvent(ctx.admin, ids.campaignA, 502)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await data.campaigns.listXiboEvents(ctx.b, ids.campaignB)).toHaveLength(1);
  });
});

describe("isolation — écrans d'une diffusion express", () => {
  it("A ne lit pas les écrans d'une diffusion de B", async () => {
    await expect(
      f.data.expressBroadcasts.listScreens(f.ctx.a, f.ids.expressB),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await f.data.expressBroadcasts.listScreens(f.ctx.a, f.ids.expressA)).toEqual([
      f.ids.screenA,
    ]);
  });

  // T10b1 : le client crée par le service (`createWithSyncJob`) ; l'écriture brute reste testée pour l'admin global.
  it("refuse le média ou l'écran de B dans une diffusion de A", async () => {
    const { ids, ctx, data } = f;
    const base = {
      startsAt: new Date("2026-11-22T10:00:00Z"),
      endsAt: new Date("2026-11-22T11:00:00Z"),
    };
    // Tout est « prêt » des deux côtés : seul le propriétaire fait la différence.
    await makeExpressReady(f.handle.db, { mediaIds: [ids.mediaA, ids.mediaB], screenIds: [ids.screenA, ids.screenB] });
    const before = (await data.expressBroadcasts.list(ctx.admin)).length;
    for (const c of [ctx.a, ctx.adminAsA]) {
      await expect(
        data.expressBroadcasts.createWithSyncJob(c, { ...base, mediaId: ids.mediaB, screenIds: [ids.screenA] }),
      ).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        data.expressBroadcasts.createWithSyncJob(c, { ...base, mediaId: ids.mediaA, screenIds: [ids.screenB] }),
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    for (const pair of [
      { mediaId: ids.mediaA, screenIds: [ids.screenB] },
      { mediaId: ids.mediaB, screenIds: [ids.screenA] },
    ]) {
      await expect(
        data.expressBroadcasts.create(ctx.admin, { ...base, clientId: ids.A, ...pair }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await data.expressBroadcasts.list(ctx.admin)).toHaveLength(before);
    await expect(
      data.expressBroadcasts.create(ctx.admin, {
        ...base,
        clientId: ids.A,
        mediaId: ids.mediaA,
        screenIds: [ids.screenB],
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    const { broadcast: created } = await data.expressBroadcasts.createWithSyncJob(ctx.a, {
      ...base,
      mediaId: ids.mediaA,
      screenIds: [ids.screenA],
    });
    expect(created.clientId).toBe(ids.A);
    // T10b1 : suppression refusée au client, faite par l'admin global.
    await expect(data.expressBroadcasts.delete(ctx.a, created.id)).rejects.toThrow(EXPRESS_RAW_WRITE_DENIED);
    await data.expressBroadcasts.delete(ctx.admin, created.id);
  });
});

describe("isolation — journal d'audit", () => {
  it("A ne voit que les lignes de son commerce", async () => {
    const { ids, ctx, data } = f;
    const listed = await data.auditLog.list(ctx.a, { limit: 1000 });
    expect(listed.map((e) => e.id)).toContain(ids.auditA);
    expect(listed.map((e) => e.id)).not.toContain(ids.auditB);
    expect(listed.every((e) => e.clientId === ids.A)).toBe(true);
    await expect(data.auditLog.get(ctx.a, ids.auditB)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("l'admin dans l'espace de A : limité à A, et l'audit enregistre l'admin réel", async () => {
    const { ids, ctx, data } = f;
    await data.screens.update(ctx.adminAsA, ids.screenA, { name: "Vitrine rue" });
    const [last] = await data.auditLog.list(ctx.adminAsA, { limit: 1 });
    expect(last).toMatchObject({
      actorUserId: ids.admin,
      actingAsClientId: ids.A,
      clientId: ids.A,
      action: "screen.update",
      targetType: "screen",
      targetId: ids.screenA,
      details: { name: "Vitrine rue" },
    });
    const visible = await data.auditLog.list(ctx.adminAsA, { limit: 1000 });
    expect(visible.every((e) => e.clientId === ids.A)).toBe(true);
    expect((await data.auditLog.list(ctx.admin, { limit: 1000 })).map((e) => e.id)).toEqual(
      expect.arrayContaining([ids.auditA, ids.auditB]),
    );
  });

  it("une action d'un client est tracée à son nom, sans « en tant que »", async () => {
    const { ids, ctx, data } = f;
    await data.media.update(ctx.a, ids.mediaA, { name: "Promo café du matin" });
    const [last] = await data.auditLog.list(ctx.a, { limit: 1 });
    expect(last).toMatchObject({
      actorUserId: ids.userA,
      actingAsClientId: null,
      clientId: ids.A,
      action: "media.update",
    });
  });

  it("une écriture refusée n'est pas tracée", async () => {
    const { ids, ctx, data } = f;
    const before = (await data.auditLog.list(ctx.admin, { limit: 1000 })).length;
    await expect(data.media.update(ctx.a, ids.mediaB, { name: "x" })).rejects.toThrow();
    expect((await data.auditLog.list(ctx.admin, { limit: 1000 })).length).toBe(before);
  });
});
