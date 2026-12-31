// T197 : retrait (ou changement de client) et suppression d'un écran retenus
// par une campagne d'un AUTRE client que celui de l'écran, qui a encore un
// passage enregistré sur le groupe de l'écran. Le refus nomme ces campagnes,
// avec le nom de leur client (il n'est montré qu'à l'équipe Tevee : seul
// l'admin global retire ou supprime un écran), et rien n'est modifié. Sans
// passage enregistré, le lien est toujours retiré sans être nommé (T150).
// Garde seule (base PGlite, sans Xibo). Aucune date fixe dans les
// vérifications : campagnes à venir en 2099 ou finies en 2020.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { translateAnyRef, type AdminKey } from "@/i18n/admin";
import {
  auditLog,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  expressBroadcastScreens,
  jobs,
  screens,
} from "@/server/db/schema";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { AccessDeniedError, ScreenInCampaignsError, ValidationError, type AccessContext } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

type CampaignInsert = typeof campaigns.$inferInsert;

let f: Fixture;
let eventIds = 7_000;
/** Groupe donné à l'écran sans client (« Nouvel écran ») pour la suppression. */
const FREE_GROUP = 203;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  // On repart sans aucun lien : chaque test pose les siens.
  await db.delete(campaignScreens);
  await db.delete(expressBroadcastScreens);
  await db.delete(auditLog);
  await db.update(screens).set({ xiboDisplayGroupId: FREE_GROUP }).where(eq(screens.id, f.ids.screenFree));
}, 30_000);
afterEach(async () => {
  await f?.handle.close();
});

async function campaign(
  values: Partial<CampaignInsert> & { name: string; clientId: string },
  options: { screen: string; events?: number[] },
): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ frequency: "once", allDay: true, startDate: "2099-01-06", mode: "replace", ...values })
    .returning();
  await db.insert(campaignScreens).values({ campaignId: row!.id, screenId: options.screen });
  for (const displayGroupId of options.events ?? []) {
    await db.insert(campaignXiboEvents).values({ campaignId: row!.id, xiboEventId: ++eventIds, displayGroupId });
  }
  return row!.id;
}

const release = (ctx: AccessContext = f.ctx.admin) => assignScreenWithoutXiboJob(f.handle.db, ctx, f.ids.screenA, null);
const giveToB = () => assignScreenWithoutXiboJob(f.handle.db, f.ctx.admin, f.ids.screenA, f.ids.B);
const deleteFree = (ctx: AccessContext = f.ctx.admin) => f.data.screens.requestDeletion(ctx, f.ids.screenFree);
const linksOf = async (campaignId: string) =>
  (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();

/** Tout ce qu'un refus ne doit pas toucher. */
async function snapshot() {
  const { db } = f.handle;
  return {
    screens: (await db.select().from(screens)).map((s) => `${s.id}/${s.clientId ?? "-"}/${s.deletingAt?.getTime() ?? "-"}`).sort(),
    links: (await db.select().from(campaignScreens)).map((l) => `${l.campaignId}/${l.screenId}`).sort(),
    campaigns: (await db.select().from(campaigns)).map((c) => `${c.id}/${c.name}/${c.status}/${c.deletingAt?.getTime() ?? "-"}`).sort(),
    events: (await db.select().from(campaignXiboEvents)).map((e) => `${e.campaignId}/${e.displayGroupId}`).sort(),
    jobs: (await db.select().from(jobs)).length,
    audit: (await db.select().from(auditLog)).length,
  };
}

async function refused(run: () => Promise<unknown>): Promise<ScreenInCampaignsError> {
  const before = await snapshot();
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ScreenInCampaignsError);
  expect(await snapshot()).toEqual(before);
  return error as ScreenInCampaignsError;
}

const fr = (key: AdminKey, params: Record<string, string>) => translateAnyRef("fr", { key, params });

describe("retrait de l'écran retenu par une campagne d'un autre client", () => {
  it("passage enregistré sur le groupe de l'écran : refus qui nomme la campagne et son client, rien n'est modifié", async () => {
    const ofB = await campaign({ clientId: f.ids.B, name: "Viennoiseries d'hiver" }, { screen: f.ids.screenA, events: [201] });
    for (const run of [() => release(), () => giveToB()]) {
      const error = await refused(run);
      expect(error.message).toBe(
        "Cet écran est encore lié à des campagnes d'un autre client que le sien (client entre parenthèses)\u00a0: Viennoiseries d'hiver (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
      );
      expect(error.campaigns).toEqual([]);
      expect(error.otherClientCampaigns).toEqual([
        { id: ofB, name: "Viennoiseries d'hiver", clientId: f.ids.B, clientName: "Boulangerie Martin" },
      ]);
    }
    expect(await linksOf(ofB)).toEqual([f.ids.screenA]);
  });

  it("campagne du client actuel + campagnes de B : toutes nommées, chacune triée par nom", async () => {
    const own = await campaign({ clientId: f.ids.A, name: "Galette" }, { screen: f.ids.screenA });
    const b2 = await campaign({ clientId: f.ids.B, name: "Pains" }, { screen: f.ids.screenA, events: [201] });
    const b1 = await campaign({ clientId: f.ids.B, name: "Brioches", status: "paused" }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => release());
    expect(error.message).toBe(
      fr("admin.error.screenInCampaignsAndOtherClients", {
        names: "Galette",
        others: "Brioches (Boulangerie Martin), Pains (Boulangerie Martin)",
      }),
    );
    expect(error.message).toContain("\u00a0: Galette. ");
    expect(error.message).toContain("\u00a0: Brioches (Boulangerie Martin), Pains (Boulangerie Martin). ");
    expect(error.campaigns.map((c) => c.id)).toEqual([own]);
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([b1, b2]);
  });

  it("campagne de B SANS passage enregistré sur le groupe de l'écran : lien retiré comme avant, jamais nommée (T150)", async () => {
    // Passage enregistré sur un AUTRE groupe (celui de l'écran de B) : sans effet sur l'écran de A.
    const ofB = await campaign({ clientId: f.ids.B, name: "Secret de B" }, { screen: f.ids.screenA, events: [202] });
    await release();
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId).toBeNull();
    expect(await linksOf(ofB)).toEqual([]);
    const journal = JSON.stringify(await f.handle.db.select().from(auditLog));
    expect(journal).not.toContain("Secret de B");
    expect(journal).toContain('"removedForeignCampaigns":1');
  });

  it("une campagne de B avec passage, une autre sans : seule la première est nommée, rien n'est retiré", async () => {
    const recorded = await campaign({ clientId: f.ids.B, name: "Pains" }, { screen: f.ids.screenA, events: [201] });
    const silent = await campaign({ clientId: f.ids.B, name: "Secret de B" }, { screen: f.ids.screenA });
    const error = await refused(() => release());
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([recorded]);
    expect(error.message).not.toContain("Secret de B");
    expect(await linksOf(silent)).toEqual([f.ids.screenA]);
  });
});

describe("suppression d'un écran sans client retenu par une campagne d'un client", () => {
  it("passage enregistré sur le groupe de l'écran : refus qui nomme la campagne et son client, rien n'est modifié", async () => {
    const ofA = await campaign({ clientId: f.ids.A, name: "Soldes" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const ofB = await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const error = await refused(() => deleteFree());
    expect(error.message).toBe(
      "Cet écran est encore lié à des campagnes d'un client (client entre parenthèses)\u00a0: Brioches (Boulangerie Martin), Soldes (Le Comptoir). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
    );
    expect(error.campaigns).toEqual([]);
    expect(error.otherClientCampaigns).toEqual([
      { id: ofB, name: "Brioches", clientId: f.ids.B, clientName: "Boulangerie Martin" },
      { id: ofA, name: "Soldes", clientId: f.ids.A, clientName: "Le Comptoir" },
    ]);
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenFree)))[0]!.deletingAt).toBeNull();
  });

  it("SANS passage enregistré sur le groupe de l'écran : lien retiré comme avant, suppression demandée (T150)", async () => {
    const ofB = await campaign({ clientId: f.ids.B, name: "Secret de B" }, { screen: f.ids.screenFree, events: [202] });
    const { alreadyRequested } = await deleteFree();
    expect(alreadyRequested).toBe(false);
    expect(await linksOf(ofB)).toEqual([]);
    expect(JSON.stringify(await f.handle.db.select().from(auditLog))).not.toContain("Secret de B");
  });
});

describe("isolation : un client ne voit jamais ce refus", () => {
  it("comptes de A, de B et admin dans l'espace de A : retrait et suppression refusés sans rien nommer, rien n'est modifié", async () => {
    await campaign({ clientId: f.ids.B, name: "Viennoiseries d'hiver" }, { screen: f.ids.screenA, events: [201] });
    await campaign({ clientId: f.ids.A, name: "Soldes d'hiver" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const before = await snapshot();
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      for (const run of [() => release(ctx), () => deleteFree(ctx)]) {
        const error = await run().then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(AccessDeniedError);
        expect(error).not.toBeInstanceOf(ValidationError);
        for (const secret of ["Viennoiseries", "Soldes", "Boulangerie Martin", "Le Comptoir"]) {
          expect((error as Error).message).not.toContain(secret);
        }
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("textes exacts (français et anglais)", () => {
  const params = { names: "Galette", others: "Pains (Boulangerie Martin)" };
  it("français : espace insécable avant « : » et dans les guillemets ; anglais sans", () => {
    expect(translateAnyRef("fr", { key: "admin.error.screenInOtherClientCampaigns", params })).toBe(
      "Cet écran est encore lié à des campagnes d'un autre client que le sien (client entre parenthèses)\u00a0: Pains (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
    );
    expect(translateAnyRef("en", { key: "admin.error.screenInOtherClientCampaigns", params })).toBe(
      "This screen is still linked to campaigns of another client (client in brackets): Pains (Boulangerie Martin). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
    );
    expect(translateAnyRef("fr", { key: "admin.error.screenInCampaignsAndOtherClients", params })).toBe(
      "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Galette. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression. Il est aussi lié à des campagnes d'un autre client (client entre parenthèses)\u00a0: Pains (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
    );
    expect(translateAnyRef("en", { key: "admin.error.screenInCampaignsAndOtherClients", params })).toBe(
      "This screen is still part of campaigns of its current client: Galette. First remove it from these campaigns (from the client's space), or wait until their deletion is finished. It's also linked to campaigns of another client (client in brackets): Pains (Boulangerie Martin). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
    );
    expect(translateAnyRef("fr", { key: "admin.error.screenDeleteOtherClientCampaigns", params })).toBe(
      "Cet écran est encore lié à des campagnes d'un client (client entre parenthèses)\u00a0: Pains (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
    );
    expect(translateAnyRef("en", { key: "admin.error.screenDeleteOtherClientCampaigns", params })).toBe(
      "This screen is still linked to campaigns of a client (client in brackets): Pains (Boulangerie Martin). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
    );
    expect(translateAnyRef("fr", { key: "admin.error.screenInOtherClientCampaigns.link", params: { client: "Boulangerie Martin", name: "Pains" } })).toBe(
      "Fiche du client «\u00a0Boulangerie Martin\u00a0» (campagne «\u00a0Pains\u00a0»)",
    );
    expect(translateAnyRef("en", { key: "admin.error.screenInOtherClientCampaigns.link", params: { client: "Boulangerie Martin", name: "Pains" } })).toBe(
      "Page of the client “Boulangerie Martin” (campaign “Pains”)",
    );
  });

  it("aucun jargon Xibo, aucun code HTTP, aucun paramètre laissé", () => {
    const keys = [
      "admin.error.screenInOtherClientCampaigns",
      "admin.error.screenInCampaignsAndOtherClients",
      "admin.error.screenDeleteOtherClientCampaigns",
      "admin.error.screenInOtherClientCampaigns.link",
    ] as const;
    for (const key of keys) {
      for (const text of [adminFr[key], adminEn[key]]) {
        expect(text, key).not.toMatch(/xibo|event|événement|layout|playlist|display|groupe|job|tâche|http|\b[1-5]\d\d\b/i);
      }
      for (const locale of ["fr", "en"] as const) {
        const text = translateAnyRef(locale, { key, params: { ...params, client: "C", name: "N" } });
        expect(text, key).not.toMatch(/\{[a-z]+\}/i);
      }
    }
  });
});
