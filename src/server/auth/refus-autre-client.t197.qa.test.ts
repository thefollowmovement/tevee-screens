// T197 (QA) : cas limites du refus « écran retenu par la campagne d'un autre
// client » (passage encore enregistré sur le groupe de l'écran), au niveau de
// la garde (base PGlite, sans Xibo). Couvre : attribution d'un écran sans
// client, passage à un troisième client, plusieurs clients tiers (ordre,
// toutes nommées), campagne en suppression ou finie, écran sans groupe, noms
// spéciaux, base entièrement inchangée, comptes clients (A, B, troisième
// client, gérant limité, admin dans l'espace d'un client), et la consigne
// donnée (une fois le lien retiré, le retrait passe). Aucune date fixe dans
// les vérifications : campagnes à venir en 2099 ou finies en 2020.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translateAnyRef, type AdminKey } from "@/i18n/admin";
import {
  auditLog,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcastScreens,
  jobs,
  restaurants,
  screenItems,
  screens,
  users,
} from "@/server/db/schema";
import { assignScreenWithoutXiboJob } from "@/test-utils/screens-assign";
import { localizedErrorMessage } from "./errors";
import { assignInTx } from "./repositories/screens";
import { AccessDeniedError, ScreenInCampaignsError, ValidationError, type AccessContext } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

type CampaignInsert = typeof campaigns.$inferInsert;

let f: Fixture;
let eventIds = 9_000;
/** Groupe donné à l'écran sans client (« Nouvel écran »). */
const FREE_GROUP = 203;
/** Troisième client, créé à chaque test. */
let C = "";
let restaurantC = "";

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  await db.delete(campaignScreens);
  await db.delete(expressBroadcastScreens);
  await db.delete(auditLog);
  await db.update(screens).set({ xiboDisplayGroupId: FREE_GROUP }).where(eq(screens.id, f.ids.screenFree));
  C = (await db.insert(clients).values({ name: "Fromagerie Dupont", city: "Lille" }).returning())[0]!.id;
  restaurantC = (await db.insert(restaurants).values({ clientId: C, name: "Fromagerie Dupont" }).returning())[0]!.id;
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

const assign = (screenId: string, clientId: string | null, ctx: AccessContext = f.ctx.admin) =>
  assignScreenWithoutXiboJob(f.handle.db, ctx, screenId, clientId);
const deleteFree = (ctx: AccessContext = f.ctx.admin) => f.data.screens.requestDeletion(ctx, f.ids.screenFree);
const linksOf = async (campaignId: string) =>
  (await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, campaignId))).map((l) => l.screenId).sort();

/** Toutes les lignes de toutes les tables qu'un retrait, une attribution ou une suppression peuvent toucher. */
async function fullSnapshot() {
  const { db } = f.handle;
  const sorted = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
  return {
    screens: sorted(await db.select().from(screens)),
    screenItems: sorted(await db.select().from(screenItems)),
    links: sorted(await db.select().from(campaignScreens)),
    campaigns: sorted(await db.select().from(campaigns)),
    events: sorted(await db.select().from(campaignXiboEvents)),
    express: sorted(await db.select().from(expressBroadcastScreens)),
    jobs: sorted(await db.select().from(jobs)),
    audit: sorted(await db.select().from(auditLog)),
  };
}

async function refused(run: () => Promise<unknown>): Promise<ScreenInCampaignsError> {
  const before = await fullSnapshot();
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ScreenInCampaignsError);
  expect(await fullSnapshot()).toEqual(before);
  return error as ScreenInCampaignsError;
}

const tr = (locale: "fr" | "en", key: AdminKey, params: Record<string, string>) => translateAnyRef(locale, { key, params });

describe("attribution et changement de client (pas seulement « retirer »)", () => {
  it("écran de A donné à un troisième client : campagnes de B et de C avec passage, et campagne de A → toutes nommées, A d'abord, puis par nom", async () => {
    const ownA = await campaign({ clientId: f.ids.A, name: "Menu midi" }, { screen: f.ids.screenA });
    const ofC = await campaign({ clientId: C, name: "Affinage" }, { screen: f.ids.screenA, events: [201] });
    const ofB = await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenA, events: [201, 202] });
    const ofC2 = await campaign({ clientId: C, name: "Comté 24 mois" }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => assign(f.ids.screenA, C));
    expect(error.campaigns.map((c) => c.id)).toEqual([ownA]);
    expect(error.otherClientCampaigns).toEqual([
      { id: ofC, name: "Affinage", clientId: C, clientName: "Fromagerie Dupont" },
      { id: ofB, name: "Brioches", clientId: f.ids.B, clientName: "Boulangerie Martin" },
      { id: ofC2, name: "Comté 24 mois", clientId: C, clientName: "Fromagerie Dupont" },
    ]);
    const others = "Affinage (Fromagerie Dupont), Brioches (Boulangerie Martin), Comté 24 mois (Fromagerie Dupont)";
    expect(error.message).toBe(tr("fr", "admin.error.screenInCampaignsAndOtherClients", { names: "Menu midi", others }));
    expect(localizedErrorMessage("en", error)).toBe(tr("en", "admin.error.screenInCampaignsAndOtherClients", { names: "Menu midi", others }));
  });

  it("écran de A donné à B, campagne de B avec passage sur l'écran de A : refusé (B est pourtant le nouveau client), rien n'est modifié", async () => {
    const ofB = await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => assign(f.ids.screenA, f.ids.B));
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([ofB]);
    expect(await linksOf(ofB)).toEqual([f.ids.screenA]);
  });

  it("écran SANS client attribué à A, campagne de B avec passage : le refus ne prétend pas que l'écran a un client (« que le sien », « another client »)", async () => {
    const ofB = await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const error = await refused(() => assign(f.ids.screenFree, f.ids.A));
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([ofB]);
    expect(error.message).toContain("Brioches (Boulangerie Martin)");
    // L'écran n'a pas de client : même texte que la suppression d'un écran sans client.
    expect(error.message).not.toContain("que le sien");
    expect(localizedErrorMessage("en", error)).not.toContain("another client");
  });

  it("écran SANS client attribué à A, campagne de A elle-même avec passage : le refus ne la dit pas « d'un autre client »", async () => {
    await campaign({ clientId: f.ids.A, name: "Soldes" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const error = await refused(() => assign(f.ids.screenFree, f.ids.A));
    expect(error.message).toContain("Soldes (Le Comptoir)");
    expect(error.message).not.toContain("autre client");
    expect(localizedErrorMessage("en", error)).not.toContain("another client");
  });
});

describe("état des campagnes de l'autre client", () => {
  it("campagne de B en cours de suppression, avec passage : nommée, ni la campagne ni son lien ne bougent", async () => {
    const ofB = await campaign(
      { clientId: f.ids.B, name: "Brioches", deletingAt: new Date(Date.now() - 60_000) },
      { screen: f.ids.screenA, events: [201] },
    );
    const error = await refused(() => assign(f.ids.screenA, null));
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([ofB]);
    expect(await linksOf(ofB)).toEqual([f.ids.screenA]);
  });

  it("campagne de B finie depuis longtemps, mais passage encore enregistré : nommée (quelque chose existe peut-être dans Xibo)", async () => {
    const ofB = await campaign(
      { clientId: f.ids.B, name: "Rentrée 2020", startDate: "2020-09-01", endDate: "2020-09-02", frequency: "daily" },
      { screen: f.ids.screenA, events: [201] },
    );
    const error = await refused(() => assign(f.ids.screenA, null));
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([ofB]);
  });

  it("écran SANS groupe : aucun passage ne peut y être enregistré, le lien de B est retiré sans être nommé (T150)", async () => {
    await f.handle.db.update(screens).set({ xiboDisplayGroupId: null }).where(eq(screens.id, f.ids.screenA));
    const ofB = await campaign({ clientId: f.ids.B, name: "Secret de B" }, { screen: f.ids.screenA, events: [201, 202] });
    await assign(f.ids.screenA, null);
    expect(await linksOf(ofB)).toEqual([]);
    const journal = JSON.stringify(await f.handle.db.select().from(auditLog));
    expect(journal).not.toContain("Secret de B");
    expect(journal).not.toContain("Boulangerie Martin");
    expect(journal).toContain('"removedForeignCampaigns":1');
  });

  it("une campagne de A finie (lien retirable) à côté d'une campagne de B avec passage : refus, le lien de A n'est PAS retiré", async () => {
    const endedA = await campaign(
      { clientId: f.ids.A, name: "Été 2020", startDate: "2020-07-01", endDate: "2020-07-02", frequency: "daily" },
      { screen: f.ids.screenA },
    );
    await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => assign(f.ids.screenA, null));
    expect(error.campaigns).toEqual([]);
    expect(await linksOf(endedA)).toEqual([f.ids.screenA]);
  });
});

describe("suppression d'un écran sans client", () => {
  it("campagnes de trois clients avec passage, plus une sans passage : les trois nommées par nom, la quatrième ni nommée ni retirée", async () => {
    const ofA = await campaign({ clientId: f.ids.A, name: "Zeste" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const ofB = await campaign({ clientId: f.ids.B, name: "Baguette" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const ofC = await campaign({ clientId: C, name: "Mimolette" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const silent = await campaign({ clientId: C, name: "Secret de C" }, { screen: f.ids.screenFree });
    const error = await refused(() => deleteFree());
    expect(error.otherClientCampaigns.map((c) => c.id)).toEqual([ofB, ofC, ofA]);
    expect(error.message).toBe(
      tr("fr", "admin.error.screenDeleteOtherClientCampaigns", {
        others: "Baguette (Boulangerie Martin), Mimolette (Fromagerie Dupont), Zeste (Le Comptoir)",
      }),
    );
    expect(error.message).not.toContain("Secret de C");
    expect(await linksOf(silent)).toEqual([f.ids.screenFree]);
  });

  it("en anglais : même liste, même ordre, sans espace insécable", async () => {
    await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    await campaign({ clientId: C, name: "Abondance" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const error = await refused(() => deleteFree());
    expect(localizedErrorMessage("en", error)).toBe(
      "This screen is still linked to campaigns of a client (client in brackets): Abondance (Fromagerie Dupont), Brioches (Boulangerie Martin). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
    );
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenFree)))[0]!.deletingAt).toBeNull();
  });
});

describe("noms spéciaux : repris tels quels dans le texte (l'échappement est celui de la page)", () => {
  it("guillemets, balise, espaces insécables, nom très long : intacts, dans le message et dans la liste", async () => {
    const weirdCampaign = `"Soldes" <script>alert('x')</script> & co\u00a0!`;
    const longName = "Très longue campagne ".repeat(20).trim();
    await f.handle.db.update(clients).set({ name: `Chez "Lulu" <b>gras</b>\u00a0& fils` }).where(eq(clients.id, f.ids.B));
    const weird = await campaign({ clientId: f.ids.B, name: weirdCampaign }, { screen: f.ids.screenA, events: [201] });
    const long = await campaign({ clientId: C, name: longName }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => assign(f.ids.screenA, null));
    expect(error.otherClientCampaigns.map((c) => c.id).sort()).toEqual([weird, long].sort());
    expect(error.message).toContain(`${weirdCampaign} (Chez "Lulu" <b>gras</b>\u00a0& fils)`);
    expect(error.message).toContain(`${longName} (Fromagerie Dupont)`);
    expect(error.message).not.toMatch(/\{[a-z]+\}/);
  });
});

describe("isolation : aucun compte client ni admin dans un espace n'atteint ce refus", () => {
  it("A, B, troisième client, gérant limité à son restaurant, admin dans l'espace de B ou de C : refus d'accès sans aucun nom, base inchangée", async () => {
    const managerId = (
      await f.handle.db.insert(users).values({ email: "equipe@fromagerie.example.com", name: "Équipier C", role: "client", clientId: C }).returning()
    )[0]!.id;
    await campaign({ clientId: f.ids.B, name: "Viennoiseries d'hiver" }, { screen: f.ids.screenA, events: [201] });
    await campaign({ clientId: C, name: "Raclette" }, { screen: f.ids.screenFree, events: [FREE_GROUP] });
    const contexts: AccessContext[] = [
      f.ctx.a,
      f.ctx.b,
      { userId: managerId, role: "client", clientId: C },
      { userId: managerId, role: "client", clientId: C, restaurantIds: [restaurantC] },
      f.ctx.adminAsA,
      { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B },
      { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: C },
    ];
    const before = await fullSnapshot();
    for (const ctx of contexts) {
      const runs = [
        () => assign(f.ids.screenA, null, ctx),
        () => assign(f.ids.screenA, C, ctx),
        () => assign(f.ids.screenFree, C, ctx),
        () => deleteFree(ctx),
      ];
      for (const run of runs) {
        const error = await run().then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(AccessDeniedError);
        expect(error).not.toBeInstanceOf(ValidationError);
        const seen = `${(error as Error).message} ${JSON.stringify(error)} ${localizedErrorMessage("en", error as AccessDeniedError)}`;
        for (const secret of ["Viennoiseries", "Raclette", "Boulangerie Martin", "Fromagerie Dupont", "Le Comptoir"]) {
          expect(seen).not.toContain(secret);
        }
      }
    }
    expect(await fullSnapshot()).toEqual(before);
  });

  it("cœur de l'attribution appelé directement (sans l'aide de test qui vérifie déjà l'admin) : comptes clients refusés sans aucun nom", async () => {
    await campaign({ clientId: f.ids.B, name: "Viennoiseries d'hiver" }, { screen: f.ids.screenA, events: [201] });
    const before = await fullSnapshot();
    for (const ctx of [f.ctx.a, f.ctx.b, f.ctx.adminAsA]) {
      for (const target of [null, f.ids.B]) {
        const error = await f.handle.db.transaction((tx) => assignInTx(tx, ctx, f.ids.screenA, target)).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(AccessDeniedError);
        expect((error as Error).message).not.toMatch(/Viennoiseries|Boulangerie/);
      }
    }
    expect(await fullSnapshot()).toEqual(before);
  });

  it("l'erreur de refus ne sérialise pas les campagnes (champs non énumérables) : rien ne fuit par un JSON.stringify accidentel", async () => {
    await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenA, events: [201] });
    const error = await refused(() => assign(f.ids.screenA, null));
    expect(Object.keys(error)).not.toContain("otherClientCampaigns");
    expect(JSON.stringify(error)).not.toContain(f.ids.B);
  });
});

describe("la consigne du refus mène au bout", () => {
  it("après « retirez-en cet écran » dans l'espace de B (lien supprimé), le retrait passe ; après « supprimez la campagne », aussi", async () => {
    const ofB = await campaign({ clientId: f.ids.B, name: "Brioches" }, { screen: f.ids.screenA, events: [201] });
    const ofC = await campaign({ clientId: C, name: "Raclette" }, { screen: f.ids.screenA, events: [201] });
    await refused(() => assign(f.ids.screenA, null));
    // B retire l'écran de sa campagne : ne reste que C.
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.campaignId, ofB));
    const second = await refused(() => assign(f.ids.screenA, null));
    expect(second.otherClientCampaigns.map((c) => c.id)).toEqual([ofC]);
    expect(second.message).not.toContain("Brioches");
    // C supprime sa campagne (suppression finie : ligne et passages partis).
    await f.handle.db.delete(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, ofC));
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.campaignId, ofC));
    await f.handle.db.delete(campaigns).where(eq(campaigns.id, ofC));
    await assign(f.ids.screenA, null);
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId).toBeNull();
  });
});
