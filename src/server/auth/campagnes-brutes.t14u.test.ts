// T14u : écritures brutes de la garde `campaigns.create` et `campaigns.update`.
// Un nom (ou une heure, une date, une fréquence, un mode) qui contient un
// caractère interdit (`hasForbiddenCharacters` : caractère nul, moitié
// d'emoji isolée, contrôles) est refusé par la validation avec le même code
// que le formulaire des campagnes (`src/server/campaigns/validate.ts`),
// jamais une erreur de la base ; rien n'est écrit, ni en base ni au journal
// d'audit. Un nom normal avec emoji et accents est accepté (la garde ne
// refuse pas les emojis ; c'est le formulaire qui le fait). Caractères
// invisibles écrits en échappements.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkCampaignRule } from "@/server/campaigns/validate";
import { auditLog, campaigns } from "@/server/db/schema";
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
  ["caractère nul", "Happy\u0000hour"],
  ["moitié d'emoji isolée (haute)", "Happy hour \ud83c"],
  ["moitié d'emoji isolée (basse)", "\udf55 Happy hour"],
  ["contrôle C1 (U+0085)", "Happy\u0085hour"],
  ["retour à la ligne", "Happy\nhour"],
];

const BASE = { frequency: "once", allDay: true, startDate: "2026-12-24", mode: "replace" } as const;

/** L'appel est refusé par la validation, avec ce code, traduit dans les deux langues. */
async function refuse(promise: Promise<unknown>, key: string, fr: RegExp, en: RegExp): Promise<void> {
  const error: unknown = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error, "refus attendu").toBeInstanceOf(ValidationError);
  const v = error as ValidationError;
  expect(v.messageRef).toEqual({ key });
  expect(localizedErrorMessage("fr", v)).toMatch(fr);
  expect(localizedErrorMessage("en", v)).toMatch(en);
  expect(localizedErrorMessage("fr", v)).not.toMatch(/postgres|sql|u0000|0x00|\{/i);
}

async function auditCount(action: string): Promise<number> {
  return (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, action))).length;
}

async function campaignCount(): Promise<number> {
  return (await f.handle.db.select({ id: campaigns.id }).from(campaigns)).length;
}

describe("campaigns.create (écriture brute) : caractère interdit", () => {
  it.each(PIEGES)("nom avec %s : refus propre, rien en base ni au journal", async (_label, nom) => {
    const avant = { campagnes: await campaignCount(), audit: await auditCount("campaign.create") };
    await refuse(
      f.data.campaigns.create(f.ctx.a, { ...BASE, name: nom }),
      "campaignError.nameInvalid",
      /Le nom contient un caractère invisible non accepté/,
      /name contains a hidden character that isn't allowed/,
    );
    expect(await campaignCount()).toBe(avant.campagnes);
    expect(await auditCount("campaign.create")).toBe(avant.audit);
  });

  it("admin dans l'espace d'un client : même refus, rien d'écrit", async () => {
    const avant = await campaignCount();
    await refuse(
      f.data.campaigns.create(f.ctx.adminAsA, { ...BASE, name: "\u202eHappy\u0000" }),
      "campaignError.nameInvalid",
      /caractère invisible non accepté/,
      /isn't allowed/,
    );
    expect(await campaignCount()).toBe(avant);
  });

  it.each([
    ["startTime", "campaignError.startTimeInvalid", /heure de début/],
    ["endTime", "campaignError.endTimeInvalid", /heure de fin/],
    ["startDate", "campaignError.startDateInvalid", /date de début/],
    ["endDate", "campaignError.endDateInvalid", /date de fin/],
    ["frequency", "campaignError.frequency", /Choisissez quand la campagne passe/],
    ["mode", "campaignError.mode", /./],
  ] as const)("%s avec un caractère nul : refus propre avec le code du formulaire", async (champ, key, fr) => {
    const avant = { campagnes: await campaignCount(), audit: await auditCount("campaign.create") };
    const valeurs = { startTime: "10:00", endTime: "11:00", startDate: "2026-12-24", endDate: "2026-12-31" } as Record<string, string>;
    const input = { ...BASE, name: "Happy hour", allDay: false, ...valeurs, [champ]: `${valeurs[champ] ?? "x"}\u0000` };
    await refuse(f.data.campaigns.create(f.ctx.a, input as never), key, fr, /./);
    expect(await campaignCount()).toBe(avant.campagnes);
    expect(await auditCount("campaign.create")).toBe(avant.audit);
  });

  it("nom normal avec emoji et accents : accepté tel quel", async () => {
    const c = await f.data.campaigns.create(f.ctx.a, { ...BASE, name: "Crêpes d'été 🍕 👨\u200d👩\u200d👧 à 3 €" });
    expect(c.name).toBe("Crêpes d'été 🍕 👨\u200d👩\u200d👧 à 3 €");
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, c.id));
    expect(row!.name).toBe(c.name);
  });
});

describe("inversion du sens d'écriture (U+202E)", () => {
  it("avec un caractère nul : refusé (le caractère nul suffit)", async () => {
    const avant = await campaignCount();
    await refuse(
      f.data.campaigns.create(f.ctx.a, { ...BASE, name: "Promo\u202e\u0000gpj.exe" }),
      "campaignError.nameInvalid",
      /caractère invisible non accepté/,
      /isn't allowed/,
    );
    expect(await campaignCount()).toBe(avant);
  });

  it("seul : pas un caractère interdit pour la garde (règle T14t partagée, comme media.update) ; refusé par le formulaire", async () => {
    // La garde ne refuse que ce que la base ne sait pas écrire ou qui casse le
    // stockage (`hasForbiddenCharacters`) ; les caractères invisibles sont
    // refusés plus tôt, par le formulaire (`checkCampaignRule`).
    const nom = "Promo\u202egpj.exe";
    expect(checkCampaignRule({ ...BASE, name: nom }, new Date("2026-12-01T10:00:00Z"), { creating: true })).toMatchObject({
      ok: false,
      refs: { name: { key: "campaignError.nameInvalid" } },
    });
    const c = await f.data.campaigns.create(f.ctx.a, { ...BASE, name: nom });
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, c.id));
    expect(row!.name).toBe(nom);
  });
});

describe("campaigns.update (écriture brute) : caractère interdit", () => {
  it.each(PIEGES)("nom avec %s : refus propre, nom inchangé, rien au journal", async (_label, nom) => {
    const avant = await auditCount("campaign.update");
    await refuse(
      f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { name: nom }),
      "campaignError.nameInvalid",
      /Le nom contient un caractère invisible non accepté/,
      /name contains a hidden character that isn't allowed/,
    );
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
    expect(row!.name).toBe("Petit-déj");
    expect(await auditCount("campaign.update")).toBe(avant);
  });

  it("heure de début avec une moitié d'emoji isolée : refus propre, heure inchangée", async () => {
    const avant = await auditCount("campaign.update");
    await refuse(
      f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { startTime: "10:00\ud800" }),
      "campaignError.startTimeInvalid",
      /heure de début n'est pas valide/,
      /start time isn't valid/,
    );
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
    expect(row!.startTime).toBe("08:00");
    expect(await auditCount("campaign.update")).toBe(avant);
  });

  it("nom normal avec emoji et accents : accepté", async () => {
    const nom = "Petit-déj gourmand 🥐 ☕";
    const c = await f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { name: nom });
    expect(c.name).toBe(nom);
    await f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { name: "Petit-déj" });
  });

  it("isolation inchangée : le client B qui renomme la campagne de A avec un caractère nul reçoit « introuvable »", async () => {
    await expect(f.data.campaigns.update(f.ctx.b, f.ids.campaignA, { name: "Pirate\u0000" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, f.ids.campaignA));
    expect(row!.name).toBe("Petit-déj");
  });
});
