// T14t : un nom saisi qui contient un caractère de contrôle (dont le caractère
// nul, refusé par PostgreSQL) ou une moitié d'emoji isolée est refusé par la
// validation — erreur de validation avec un code traduit en français et en
// anglais, jamais une erreur interne de la base — dans chaque domaine : média,
// restaurant, écran, client, utilisateur (gérant), campagne. Les emojis
// complets, les accents et les espaces restent acceptés. L'isolation entre
// clients est inchangée (un autre client reçoit « introuvable »).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@/server/admin/management";
import { checkCampaignRule } from "@/server/campaigns/validate";
import { cleanDisplayName } from "@/server/media/formats";
import { auditLog, clients, media, restaurants, screens, users } from "@/server/db/schema";
import { writeAudit } from "./audit";
import { localizedErrorMessage, NotFoundError, ValidationError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
beforeAll(async () => {
  f = await createFixture();
});
afterAll(async () => {
  await f.handle.close();
});

const PIEGES: [string, string][] = [
  ["caractère nul", "Menu\u0000midi"],
  ["moitié d'emoji isolée", "Menu\ud800 midi"],
  ["contrôle C1 (U+0085)", "Menu\u0085midi"],
];

/** L'appel est refusé par la validation, avec ce code, traduit dans les deux langues. */
async function refuse(promise: Promise<unknown>, key: string, fr: RegExp, en: RegExp): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, "refus attendu").toBeInstanceOf(ValidationError);
  const v = error as ValidationError;
  expect(v.messageRef?.key).toBe(key);
  expect(localizedErrorMessage("fr", v)).toMatch(fr);
  expect(localizedErrorMessage("en", v)).toMatch(en);
  // Message clair, sans détail technique.
  expect(localizedErrorMessage("fr", v)).not.toMatch(/postgres|sql|u0000|0x00/i);
}

async function auditCount(action: string): Promise<number> {
  return (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, action))).length;
}

describe("média : renommer", () => {
  it.each(PIEGES)("%s : refus propre, nom inchangé, aucune ligne d'audit", async (_nom, nom) => {
    const avant = await auditCount("media.update");
    await refuse(
      f.data.media.update(f.ctx.a, f.ids.mediaA, { name: nom }),
      "mediaError.nameInvalid",
      /nom du média contient un caractère invisible non accepté/,
      /file name contains a hidden character that isn't allowed/,
    );
    const [m] = await f.handle.db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(m!.name).not.toContain("Menu");
    expect(await auditCount("media.update")).toBe(avant);
  });

  it("emojis, accents et espaces : renommage accepté tel quel", async () => {
    const nom = "Crêpes 🍕 du midi 🇫🇷 👨‍👩‍👧 à 3 €";
    const m = await f.data.media.update(f.ctx.a, f.ids.mediaA, { name: nom });
    expect(m.name).toBe(nom);
  });

  it("création d'un média par la garde avec un caractère nul : refus propre", async () => {
    await refuse(
      f.data.media.create(f.ctx.a, { name: "Affiche\u0000", type: "image", sizeBytes: 10, mimeType: "image/png" }),
      "mediaError.nameInvalid",
      /caractère invisible non accepté/,
      /isn't allowed/,
    );
  });

  it("nom d'origine d'un fichier envoyé : moitié isolée et caractère nul retirés, le nom passe ensuite la garde", async () => {
    const nom = cleanDisplayName("Pro\u0000mo\ud800 🍕.png");
    expect(nom).toBe("Promo 🍕.png");
    const m = await f.data.media.create(f.ctx.a, { name: nom, type: "image", sizeBytes: 10, mimeType: "image/png" });
    expect(m.name).toBe("Promo 🍕.png");
  });

  it("isolation inchangée : le client B qui renomme le média de A avec un caractère nul reçoit « introuvable »", async () => {
    await expect(f.data.media.update(f.ctx.b, f.ids.mediaA, { name: "Pirate\u0000" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const [m] = await f.handle.db.select().from(media).where(eq(media.id, f.ids.mediaA));
    expect(m!.name).not.toContain("Pirate");
  });
});

describe("restaurant : renommer", () => {
  it.each(PIEGES)("%s : refus propre, nom inchangé", async (_nom, nom) => {
    await refuse(
      f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, nom),
      "error.restaurant.nameInvalidCharacters",
      /nom du restaurant contient un caractère invisible non accepté/,
      /restaurant name contains a hidden character that isn't allowed/,
    );
    const [r] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, f.ids.restaurantA));
    expect(r!.name).toBe("Le Comptoir");
  });

  it("emoji et accents : accepté", async () => {
    const r = await f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, "Côté Mer 🌊");
    expect(r.name).toBe("Côté Mer 🌊");
    await f.data.restaurants.rename(f.ctx.a, f.ids.restaurantA, "Le Comptoir");
  });
});

describe("écran : renommer", () => {
  it.each(PIEGES)("%s : refus propre, nom inchangé", async (_nom, nom) => {
    const [avant] = await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA));
    await refuse(
      f.data.screens.update(f.ctx.a, f.ids.screenA, { name: nom }),
      "admin.error.screenNameInvalid",
      /nom de l'écran contient un caractère invisible non accepté/,
      /screen name contains a hidden character that isn't allowed/,
    );
    const [apres] = await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA));
    expect(apres!.name).toBe(avant!.name);
  });
});

describe("client : créer et modifier (équipe Tevee)", () => {
  it.each(PIEGES)("nom du client, %s : refus propre, aucun client créé", async (_nom, nom) => {
    const avant = (await f.handle.db.select().from(clients)).length;
    await refuse(
      createClient(f.ctx.admin, { name: nom, city: "Paris" }, { data: f.data }),
      "admin.error.clientNameInvalid",
      /nom du client contient un caractère invisible non accepté/,
      /client name contains a hidden character that isn't allowed/,
    );
    expect((await f.handle.db.select().from(clients)).length).toBe(avant);
  });

  it("ville avec une moitié d'emoji isolée : refus propre", async () => {
    await refuse(
      createClient(f.ctx.admin, { name: "Bistrot", city: "Lyon\ud800" }, { data: f.data }),
      "admin.error.cityInvalid",
      /ville contient un caractère invisible non accepté/,
      /city contains a hidden character that isn't allowed/,
    );
  });

  it("garde : créer ou modifier un client avec un caractère nul (nom ou ville) est refusé proprement", async () => {
    await refuse(
      f.data.clients.create(f.ctx.admin, { name: "Bistrot\u0000", city: null }),
      "admin.error.clientNameInvalid",
      /caractère invisible non accepté/,
      /hidden character that isn't allowed/,
    );
    await refuse(
      f.data.clients.update(f.ctx.admin, f.ids.A, { city: "Paris\u0000" }),
      "admin.error.cityInvalid",
      /caractère invisible non accepté/,
      /hidden character that isn't allowed/,
    );
    const [a] = await f.handle.db.select().from(clients).where(eq(clients.id, f.ids.A));
    expect(a).toMatchObject({ name: "Le Comptoir", city: "Paris" });
  });

  it("nom de client long avec un emoji à la limite : le restaurant par défaut garde l'emoji entier ou le retire, jamais « Restaurant »", async () => {
    const nom = `${"a".repeat(99)}🍕`; // 101 unités : la coupe à 100 tombait au milieu de l'emoji
    // Garde directe : le formulaire de l'admin limite le nom du client à 100 unités.
    const client = await f.data.clients.create(f.ctx.admin, { name: nom, city: null });
    const [r] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, client.id));
    expect(r!.name).toBe("a".repeat(99));
  });
});

describe("utilisateur (gérant) créé ou modifié par l'équipe Tevee", () => {
  const input = (patch: { email?: string; name?: string }) => ({
    email: "nouveau.gerant@example.com",
    name: "Nouveau gérant",
    clientId: f.ids.A,
    ...patch,
  });

  it.each(PIEGES)("nom, %s : refus propre, aucun compte créé", async (_nom, nom) => {
    const avant = (await f.handle.db.select().from(users)).length;
    await refuse(
      f.data.users.createClientUserWithPasswordHash(f.ctx.admin, input({ name: nom }), "empreinte"),
      "admin.error.userNameInvalid",
      /nom contient un caractère invisible non accepté/,
      /name contains a hidden character that isn't allowed/,
    );
    expect((await f.handle.db.select().from(users)).length).toBe(avant);
  });

  it("e-mail avec une moitié d'emoji isolée : refus propre", async () => {
    await refuse(
      f.data.users.createClientUserWithPasswordHash(f.ctx.admin, input({ email: "gerant\ud800@example.com" }), "empreinte"),
      "admin.error.emailInvalid",
      /adresse e-mail n'est pas valide/,
      /email address isn't valid/,
    );
  });

  it("modifier le nom ou l'e-mail d'un utilisateur avec un caractère nul : refus propre, rien de changé", async () => {
    await refuse(
      f.data.users.update(f.ctx.admin, f.ids.userA, { name: "Gérant\u0000A" }),
      "admin.error.userNameInvalid",
      /caractère invisible non accepté/,
      /hidden character that isn't allowed/,
    );
    await refuse(
      f.data.users.update(f.ctx.admin, f.ids.userA, { email: "x\u0000@example.com" }),
      "admin.error.emailInvalid",
      /adresse e-mail n'est pas valide/,
      /email address isn't valid/,
    );
    const [u] = await f.handle.db.select().from(users).where(eq(users.id, f.ids.userA));
    expect(u).toMatchObject({ name: "Gérant A", email: "gerant@comptoir.example.com" });
  });

  it("nom avec accents et emoji : accepté", async () => {
    const u = await f.data.users.createClientUserWithPasswordHash(
      f.ctx.admin,
      input({ email: "chloe@example.com", name: "Chloé 👩‍🍳 Lefèvre" }),
      "empreinte",
    );
    expect(u.name).toBe("Chloé 👩‍🍳 Lefèvre");
  });
});

describe("campagne : nom", () => {
  const regle = (name: string) => ({
    name,
    frequency: "daily",
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds: ["m"],
    screenIds: ["s"],
  });
  const NOW = new Date("2026-11-27T10:00:00Z");

  it.each(PIEGES)("%s : refus « caractère invisible non accepté » sur le nom", (_nom, nom) => {
    const r = checkCampaignRule(regle(nom), NOW, { creating: true });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.refs.name).toEqual({ key: "campaignError.nameInvalid" });
  });

  it("nom ordinaire avec accents : accepté", () => {
    expect(checkCampaignRule(regle("Happy hour d'été"), NOW, { creating: true }).ok).toBe(true);
  });
});

describe("journal d'audit : caractère nul dans les détails (T14t)", () => {
  it("constat : PostgreSQL refuse bien `\\u0000` dans un jsonb (sinon ce test ne prouverait rien)", async () => {
    await expect(
      f.handle.db.execute(sql`select ${JSON.stringify({ nom: "a\u0000b" })}::jsonb as v`),
    ).rejects.toThrow();
  });

  it("dans une transaction : l'action et sa ligne d'audit (nul et moitié isolée, valeur et clé) sont enregistrées", async () => {
    await f.handle.db.transaction(async (tx) => {
      await tx.update(clients).set({ city: "Nantes" }).where(eq(clients.id, f.ids.B));
      await writeAudit(tx, f.ctx.admin, {
        action: "t14t.nul",
        targetType: "client",
        targetId: f.ids.B,
        clientId: f.ids.B,
        details: { "ville\u0000": "Nan\u0000tes\ud800", liste: [{ "\u0000k": ["\u0000", "🍕\u0000"] }] },
      });
    });
    const [ligne] = await f.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "t14t.nul"), eq(auditLog.targetId, f.ids.B)));
    expect(ligne!.details).toEqual({ ville: "Nantes", liste: [{ k: ["", "🍕"] }] });
    const [b] = await f.handle.db.select().from(clients).where(eq(clients.id, f.ids.B));
    expect(b!.city).toBe("Nantes");
  });
});
