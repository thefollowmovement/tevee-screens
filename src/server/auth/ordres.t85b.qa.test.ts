// QA T85b : toutes les listes de la garde (pas seulement celles corrigées) et
// les pages qui s'en servent, avec des lignes à égalité que la base range dans
// un autre ordre entre deux lectures. Deux clients et deux gérants : personne
// ne voit une ligne de l'autre, et chacun a toujours le même ordre.
import { asc, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadAdminOverview } from "@/server/admin/overview";
import { listCampaignRows } from "@/server/campaigns/overview";
import {
  alerts,
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  clients,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
} from "@/server/db/schema";
import { listExpressBroadcasts } from "@/server/express/service";
import { loadPlanningWeek } from "@/server/planning/load";
import { loadScreensOverview } from "@/server/screens/overview";
import type { AccessContext } from "./context";
import { createFixture, type Fixture } from "./test-fixtures";

const state = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => ({ db: state.db }),
}));

const N = 30;
// Heure répétée du passage à l'heure d'hiver.
const DATE = new Date("2026-10-25T01:00:00Z");
const NOW = new Date("2026-10-25T01:30:00Z");
const num = (i: number) => String(i).padStart(2, "0");
/** Rang mélangé (7 et 30 n'ont pas de diviseur commun). */
const mel = (i: number) => (i * 7 + 11) % N;

let f: Fixture;
let ailleurs = "";
const who = {} as Record<"client A" | "client B" | "admin dans A" | "gérant Bastille" | "gérant Montmartre", AccessContext>;

/** Écran d'une ligne : A alterne entre ses deux restaurants, B n'en a qu'un. */
const ecranDe = (c: "a" | "b", i: number) => (c === "b" ? f.ids.screenB : i % 2 === 0 ? "zz-bastille" : "aa-montmartre");

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  state.db = db;
  ailleurs = (await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning())[0]!.id;
  await db.insert(screens).values([
    { id: "zz-bastille", clientId: f.ids.A, restaurantId: f.ids.restaurantA, name: "Écran", xiboDisplayId: 901, xiboDisplayGroupId: 9001 },
    { id: "aa-montmartre", clientId: f.ids.A, restaurantId: ailleurs, name: "Écran", xiboDisplayId: 902, xiboDisplayGroupId: 9002 },
  ]);
  for (let k = 0; k < N; k++) {
    const i = mel(k);
    for (const c of ["a", "b"] as const) {
      const clientId = c === "a" ? f.ids.A : f.ids.B;
      const id = `${c}-${num(i)}`;
      const mediaId = c === "a" ? f.ids.mediaA : f.ids.mediaB;
      await db.insert(campaigns).values({ id, clientId, name: "Même nom", frequency: "daily", allDay: true, startDate: "2026-10-20", mode: "replace", createdAt: DATE });
      await db.insert(campaignMedia).values({ campaignId: id, mediaId, position: 0 });
      await db.insert(campaignScreens).values({ campaignId: id, screenId: ecranDe(c, i) });
      await db.insert(expressBroadcasts).values({ id, clientId, mediaId, startsAt: DATE, endsAt: new Date("2026-10-25T01:20:00Z"), status: "ended" });
      await db.insert(expressBroadcastScreens).values({ broadcastId: id, screenId: ecranDe(c, i) });
      await db.insert(media).values({ id, clientId, name: "Même nom", type: "image", sizeBytes: 1, mimeType: "image/png", createdAt: DATE });
      await db.insert(jobs).values({ id, clientId, type: "screenshot", status: "succeeded", payload: { screenId: ecranDe(c, i) }, createdAt: DATE });
      await db.insert(alerts).values({ id, clientId, type: `essai_${id}`, message: "Même texte", createdAt: DATE });
      await db.insert(auditLog).values({ id, clientId, actorUserId: f.ids.admin, action: "essai", targetType: "essai", createdAt: DATE });
    }
    await db.insert(clients).values({ id: `client-${num(i)}`, name: "Même client" });
  }
  who["client A"] = f.ctx.a;
  who["client B"] = f.ctx.b;
  who["admin dans A"] = f.ctx.adminAsA;
  who["gérant Bastille"] = { ...f.ctx.a, restaurantIds: [f.ids.restaurantA] };
  who["gérant Montmartre"] = { ...f.ctx.a, restaurantIds: [ailleurs] };
}, 120_000);
afterAll(() => f.handle.close());

/**
 * Réécrit les lignes dans un autre ordre : leur place dans la base change, pas leur contenu.
 * Lues ensuite une fois sur deux sans index : sinon l'index (qui garde l'ancienne place) cacherait le changement.
 */
async function remuer(pas: number) {
  const { db } = f.handle;
  for (const reglage of ["enable_indexscan", "enable_bitmapscan", "enable_indexonlyscan"]) {
    await db.execute(sql.raw(`set ${reglage} = ${pas % 2 === 0 ? "off" : "on"}`));
  }
  for (const table of ["campaigns", "express_broadcasts", "media", "jobs", "alerts", "audit_log", "clients", "screens", "express_broadcast_screens", "campaign_screens", "restaurants", "users"]) {
    const rows = ((await db.execute(sql.raw(`select ctid::text as place from ${table} order by md5(ctid::text || '${pas}')`))) as unknown as { rows: { place: string }[] }).rows;
    const colonne = ["express_broadcast_screens", "campaign_screens"].includes(table) ? "screen_id" : "id";
    for (const { place } of rows) await db.execute(sql.raw(`update ${table} set ${colonne} = ${colonne} where ctid = '${place}'`));
  }
}

const brut = (v: unknown) => JSON.stringify(v, (_, x: unknown) => (x instanceof Map || x instanceof Set ? [...x] : x));
const deNous = (rows: readonly { id: string }[]) => rows.map((r) => r.id).filter((id) => /^[ab]-\d\d$/.test(id));
const attendus = (nom: keyof typeof who) =>
  Array.from({ length: N }, (_, i) => i)
    .filter((i) => (nom === "gérant Bastille" ? i % 2 === 0 : nom === "gérant Montmartre" ? i % 2 === 1 : true))
    .map((i) => `${nom === "client B" ? "b" : "a"}-${num(i)}`);

describe("QA T85b : ordre stable à égalité", () => {
  it("campagnes et diffusions express : chaque compte a ses seules lignes, dans l'ordre, après chaque remue-ménage", async () => {
    for (let pas = 0; pas < 3; pas++) {
      for (const nom of Object.keys(who) as (keyof typeof who)[]) {
        expect(deNous(await f.data.campaigns.list(who[nom])), `${nom}, campagnes, ${pas}`).toEqual(attendus(nom));
        expect(deNous(await f.data.expressBroadcasts.list(who[nom])), `${nom}, express, ${pas}`).toEqual(attendus(nom));
      }
      await remuer(pas);
    }
  }, 60_000);

  it("gérant sans restaurant : listes vides, même quand tout est à égalité", async () => {
    const vide = { ...f.ctx.a, restaurantIds: [] };
    expect(await f.data.campaigns.list(vide)).toEqual([]);
    expect(await f.data.expressBroadcasts.list(vide)).toEqual([]);
    expect(await f.data.screens.list(vide)).toEqual([]);
  });

  it("toutes les listes de la garde et les pages : même résultat, au caractère près, après un remue-ménage", async () => {
    const lire = async () => {
      const out: Record<string, string> = {};
      for (const [nom, ctx] of [...Object.entries(who), ["équipe Tevee", f.ctx.admin] as const]) {
        const d = f.data;
        const listes: Record<string, () => Promise<unknown>> = {
          campagnes: () => d.campaigns.list(ctx),
          express: () => d.expressBroadcasts.list(ctx),
          écrans: () => d.screens.list(ctx),
          restaurants: () => d.restaurants.list(ctx),
          clients: () => d.clients.list(ctx),
          médias: () => d.media.list(ctx),
          tâches: () => d.jobs.list(ctx),
          alertes: () => d.alerts.list(ctx, { limit: 17 }),
          journal: () => d.auditLog.list(ctx, { limit: 17 }),
          "utilisation du média": () => d.media.usage(ctx, nom === "client B" ? f.ids.mediaB : f.ids.mediaA),
        };
        if (nom === "équipe Tevee") {
          listes.comptes = () => d.users.list(ctx);
          listes["vue d'ensemble"] = () => loadAdminOverview(ctx, NOW, { data: d });
        } else {
          listes["page campagnes"] = () => listCampaignRows(ctx, NOW, { data: d });
          listes["page planning"] = () => loadPlanningWeek(ctx, {}, NOW, d);
          listes["page écrans"] = () => loadScreensOverview(ctx, NOW, { data: d });
          listes["page express"] = () => listExpressBroadcasts(ctx, { data: d, now: NOW });
        }
        for (const [liste, run] of Object.entries(listes)) {
          out[`${nom} : ${liste}`] = brut(await run().catch((e: unknown) => `refus ${(e as Error).name}`));
        }
      }
      return out;
    };
    const avant = await lire();
    // Le test ne prouve rien si les listes sont vides ou refusées.
    for (const cle of ["client A : campagnes", "client B : page express", "équipe Tevee : clients", "équipe Tevee : vue d'ensemble", "client A : utilisation du média"]) {
      expect(avant[cle]!.length, cle).toBeGreaterThan(500);
    }
    for (const pas of [10, 11]) {
      await remuer(pas);
      const apres = await lire();
      for (const cle of Object.keys(avant)) expect(apres[cle], cle).toBe(avant[cle]);
    }
    // Rien de B chez A, rien de A chez B, rien d'un restaurant chez l'autre.
    for (const [cle, texte] of Object.entries(avant)) {
      if (cle.startsWith("équipe Tevee")) continue;
      if (cle.startsWith("client B")) expect(texte, cle).not.toMatch(/"a-\d\d"|zz-bastille|aa-montmartre/);
      else expect(texte, cle).not.toMatch(/"b-\d\d"/);
      if (cle.startsWith("gérant Bastille")) expect(texte, cle).not.toContain("aa-montmartre");
      if (cle.startsWith("gérant Montmartre")) expect(texte, cle).not.toContain("zz-bastille");
    }
  }, 120_000);

  it("diffusions express récentes coupées à 20 : toujours les 20 mêmes, les premières par identifiant", async () => {
    for (let pas = 20; pas < 23; pas++) {
      const { recent, current, upcoming } = await listExpressBroadcasts(f.ctx.a, { data: f.data, now: NOW });
      expect(deNous([...current, ...upcoming])).toEqual([]);
      expect(deNous(recent)).toEqual(attendus("client A").slice(0, 20));
      await remuer(pas);
    }
  }, 60_000);

  it("journal lu page par page, tout à la même date : aucune ligne en double, aucune perdue", async () => {
    const vus: string[] = [];
    for (let page = 1; page <= 4; page++) {
      const r = await f.data.auditLog.search(f.ctx.admin, { clientId: f.ids.A, action: "essai", page, pageSize: 10 });
      vus.push(...deNous(r.rows));
      await remuer(30 + page);
    }
    expect([...vus].sort()).toEqual(attendus("client A"));
  }, 60_000);

  it("une seconde d'écart compte plus que l'identifiant", async () => {
    const { db } = f.handle;
    const plusTot = new Date(DATE.getTime() - 1000);
    try {
      await db.update(campaigns).set({ createdAt: plusTot }).where(eq(campaigns.id, "a-00"));
      await db.update(expressBroadcasts).set({ startsAt: plusTot }).where(eq(expressBroadcasts.id, "a-00"));
      const attendu = [...attendus("client A").slice(1), "a-00"];
      expect(deNous(await f.data.campaigns.list(f.ctx.a))).toEqual(attendu);
      expect(deNous(await f.data.expressBroadcasts.list(f.ctx.a))).toEqual(attendu);
      // « Où ce média est utilisé » : la plus ancienne d'abord.
      // T112 : décision de Mehdi du 2026-12-25 — une diffusion terminée et retirée de Xibo n'y figure plus
      // (elle ne bloque plus la suppression). Le temps de cette lecture, les diffusions du client A
      // gardent un événement Xibo (pas encore retirées) : l'attente d'ordre est la même qu'avant.
      const ofA = sql`${expressBroadcasts.clientId} = ${f.ids.A}`;
      await db.execute(sql`UPDATE ${expressBroadcasts} SET xibo_event_id = 880000 + n FROM (
        SELECT id AS bid, row_number() OVER (ORDER BY id) AS n FROM ${expressBroadcasts} WHERE ${ofA}) r WHERE ${expressBroadcasts.id} = r.bid`);
      try {
        const usage = (await f.data.media.usage(f.ctx.a, f.ids.mediaA)).filter((u) => u.kind === "express");
        expect(usage.length).toBeGreaterThan(1);
        expect(deNous(usage)[0]).toBe("a-00");
      } finally {
        await db.execute(sql`UPDATE ${expressBroadcasts} SET xibo_event_id = NULL WHERE ${ofA}`);
      }
    } finally {
      // T161 : a-00 retrouve la date des autres lignes (cas suivants inchangés).
      await db.update(campaigns).set({ createdAt: DATE }).where(eq(campaigns.id, "a-00"));
      await db.update(expressBroadcasts).set({ startsAt: DATE }).where(eq(expressBroadcasts.id, "a-00"));
    }
  });

  it("la base ne garantit pas l'ordre sans l'identifiant (les données de ce test le montrent)", async () => {
    const lire = (stable: boolean) =>
      f.handle.db.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.clientId, f.ids.A)).orderBy(desc(campaigns.createdAt), ...(stable ? [asc(campaigns.id)] : []));
    const stable = await lire(true);
    const autres = new Set<string>();
    for (let pas = 40; pas < 43; pas++) {
      autres.add(brut(await lire(false)));
      expect(await lire(true)).toEqual(stable);
      await remuer(pas);
    }
    expect(autres.size).toBeGreaterThan(1);
  }, 60_000);
});
