// QA T14u : écritures brutes `campaigns.create` / `campaigns.update` de la
// garde avec un caractère interdit (`hasForbiddenCharacters` : C0, DEL, C1,
// moitiés d'emoji isolées). Chaque champ texte × chaque piège ; mêmes codes
// que le formulaire (`checkCampaignRule`) ; rien en base ni au journal
// d'audit ; isolation : client B, gérant hors restaurant, gérant sans
// restaurant, gérant d'un autre client → jamais « nom invalide » ; parcours
// réel de création (service) inchangé. Caractères invisibles en échappements.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCampaign, CampaignFormError, type CampaignFormInput } from "@/server/campaigns/service";
import { checkCampaignRule } from "@/server/campaigns/validate";
import { auditLog, campaigns, jobs, media, restaurants, screens } from "@/server/db/schema";
import type { AccessContext } from "./context";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let montmartre: string;
let gerantBastille: AccessContext;
let gerantMontmartre: AccessContext;
let gerantSansRestaurant: AccessContext;
let gerantB: AccessContext;

beforeEach(async () => {
  f = await createFixture();
  const { db } = f.handle;
  // Écran de la campagne de A rangé dans le restaurant « Bastille » de A ; un 2e restaurant vide.
  await db.update(screens).set({ restaurantId: f.ids.restaurantA }).where(eq(screens.id, f.ids.screenA));
  const [m] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Montmartre" }).returning();
  montmartre = m!.id;
  gerantBastille = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [f.ids.restaurantA] };
  gerantMontmartre = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [montmartre] };
  gerantSansRestaurant = { userId: f.ids.userA, role: "client", clientId: f.ids.A, restaurantIds: [] };
  gerantB = { userId: f.ids.userB, role: "client", clientId: f.ids.B, restaurantIds: [f.ids.restaurantB] };
});
afterEach(async () => {
  await f.handle.close();
});

const PIEGES: [string, string][] = [
  ["NUL", "\u0000"],
  ["U+001F", "\u001f"],
  ["tabulation", "\t"],
  ["retour chariot", "\r"],
  ["DEL", "\u007f"],
  ["C1 U+0080", "\u0080"],
  ["C1 U+009F", "\u009f"],
  ["moitié haute", "\ud83d"],
  ["moitié basse", "\udc4d"],
  ["moitiés inversées", "\udc4d\ud83d"],
];

const CHAMPS = [
  ["name", "campaignError.nameInvalid"],
  ["frequency", "campaignError.frequency"],
  ["mode", "campaignError.mode"],
  ["startTime", "campaignError.startTimeInvalid"],
  ["endTime", "campaignError.endTimeInvalid"],
  ["startDate", "campaignError.startDateInvalid"],
  ["endDate", "campaignError.endDateInvalid"],
] as const;

/** Valeurs valides d'une campagne « tous les jours de 10 h à 11 h ». */
const VALIDE = {
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "10:00",
  endTime: "11:00",
  startDate: "2037-01-05",
  endDate: "2037-01-31",
  mode: "replace",
} as const;

/** Valeur valide du champ avec le piège au milieu (ou à la fin). */
function piege(champ: (typeof CHAMPS)[number][0], c: string): string {
  const v = VALIDE[champ];
  return `${v.slice(0, 2)}${c}${v.slice(2)}`;
}

async function erreur(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

async function etat() {
  const { db } = f.handle;
  return {
    campagnes: JSON.stringify(await db.select().from(campaigns).orderBy(campaigns.id)),
    audit: (await db.select({ id: auditLog.id }).from(auditLog)).length,
  };
}

describe("QA T14u — campaigns.create brut : chaque champ × chaque caractère interdit", () => {
  it.each(CHAMPS)("%s : refus propre avec %s, même code que le formulaire, rien écrit", async (champ, key) => {
    for (const [label, c] of PIEGES) {
      const avant = await etat();
      const input = { ...VALIDE, [champ]: piege(champ, c) };
      const e = await erreur(f.data.campaigns.create(f.ctx.a, input as never));
      expect(e, `${champ} / ${label}`).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).messageRef, `${champ} / ${label}`).toEqual({ key });
      expect(await etat(), `${champ} / ${label}`).toEqual(avant);
      // Même code que le formulaire pour le même champ.
      const form = checkCampaignRule(input, new Date("2036-12-01T10:00:00Z"), { creating: true });
      expect(form.ok, `${champ} / ${label}`).toBe(false);
      if (!form.ok) expect(form.refs[champ]?.key, `formulaire ${champ} / ${label}`).toBe(key);
    }
  });

  it("admin global (hors espace) qui vise le client B : même refus, rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.create(f.ctx.admin, { ...VALIDE, clientId: f.ids.B, name: "x\u0000" }));
    expect((e as ValidationError).messageRef).toEqual({ key: "campaignError.nameInvalid" });
    expect(await etat()).toEqual(avant);
  });

  it("client A qui crée pour le client B avec un nom piégé : refusé pour l'accès, jamais « nom invalide »", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.create(f.ctx.a, { ...VALIDE, clientId: f.ids.B, name: "x\u0000" }));
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(ValidationError);
    expect(await etat()).toEqual(avant);
  });

  it("gérant (même dans son restaurant) : refusé pour l'accès avant le contrôle des caractères", async () => {
    for (const ctx of [gerantBastille, gerantMontmartre, gerantSansRestaurant]) {
      const e = await erreur(f.data.campaigns.create(ctx, { ...VALIDE, name: "x\u0000" }));
      expect(e).toBeInstanceOf(AccessDeniedError);
    }
  });

  it("champ inconnu et caractère interdit ensemble : refus du champ inconnu, rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.create(f.ctx.a, { ...VALIDE, name: "x\u0000", pirate: 1 } as never));
    expect(e).toBeInstanceOf(Error);
    expect(await etat()).toEqual(avant);
  });

  it("statut piégé (non saisi, non contrôlé par la garde) : refusé par la base, rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.create(f.ctx.a, { ...VALIDE, status: "active\u0000" } as never));
    expect(e).toBeInstanceOf(Error);
    expect(await etat()).toEqual(avant);
  });

  it("insécables, liants, U+202E et emojis composés : acceptés par la garde (le formulaire filtre)", async () => {
    const nom = "Prix\u202f: 10\u00a0€ 👨\u200d👩\u200d👧 \u202e";
    const c = await f.data.campaigns.create(f.ctx.a, { ...VALIDE, name: nom });
    const [row] = await f.handle.db.select().from(campaigns).where(eq(campaigns.id, c.id));
    expect(row!.name).toBe(nom);
  });
});

describe("QA T14u — campaigns.update brut", () => {
  it.each(CHAMPS)("%s piégé : refus propre avec %s, campagne inchangée, rien au journal", async (champ, key) => {
    for (const [label, c] of PIEGES) {
      const avant = await etat();
      const e = await erreur(f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { [champ]: piege(champ, c) } as never));
      expect(e, `${champ} / ${label}`).toBeInstanceOf(ValidationError);
      expect((e as ValidationError).messageRef, `${champ} / ${label}`).toEqual({ key });
      expect(await etat(), `${champ} / ${label}`).toEqual(avant);
    }
  });

  it("plusieurs champs dont un valide : rien n'est écrit, pas même le champ valide", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.update(f.ctx.a, f.ids.campaignA, { name: "Nouveau nom", endTime: "12:00\u0085" }));
    expect((e as ValidationError).messageRef).toEqual({ key: "campaignError.endTimeInvalid" });
    expect(await etat()).toEqual(avant);
  });

  it("admin dans l'espace de A : même refus, rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.update(f.ctx.adminAsA, f.ids.campaignA, { name: "x\ud800" }));
    expect((e as ValidationError).messageRef).toEqual({ key: "campaignError.nameInvalid" });
    expect(await etat()).toEqual(avant);
  });

  it("gérant du restaurant de la campagne : même refus (il y a accès), rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(f.data.campaigns.update(gerantBastille, f.ids.campaignA, { name: "x\u0000" }));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as ValidationError).messageRef).toEqual({ key: "campaignError.nameInvalid" });
    expect(await etat()).toEqual(avant);
  });

  it.each([
    ["client B", () => f.ctx.b],
    ["gérant d'un autre restaurant du même client", () => gerantMontmartre],
    ["gérant sans restaurant", () => gerantSansRestaurant],
    ["gérant du client B", () => gerantB],
    ["admin dans l'espace de B", () => ({ ...f.ctx.admin, actingAsClientId: f.ids.B })],
  ])("%s : « introuvable », jamais « nom invalide » (n'en révèle pas l'existence), rien écrit", async (_label, ctx) => {
    for (const [, c] of PIEGES) {
      const avant = await etat();
      const e = await erreur(f.data.campaigns.update(ctx(), f.ids.campaignA, { name: `x${c}` }));
      expect(e).toBeInstanceOf(NotFoundError);
      expect(await etat()).toEqual(avant);
    }
  });

  it("même réponse « introuvable » pour une campagne d'autrui et une campagne qui n'existe pas", async () => {
    const autrui = await erreur(f.data.campaigns.update(f.ctx.b, f.ids.campaignA, { name: "x\u0000" }));
    const absente = await erreur(f.data.campaigns.update(f.ctx.b, "00000000-0000-4000-8000-000000000000", { name: "x\u0000" }));
    expect(autrui).toBeInstanceOf(NotFoundError);
    expect(absente).toBeInstanceOf(NotFoundError);
    expect((autrui as Error).message).toBe((absente as Error).message);
  });

  it("identifiant de campagne piégé (caractère nul) : « introuvable », jamais une erreur de la base", async () => {
    const e = await erreur(f.data.campaigns.update(f.ctx.a, `${f.ids.campaignA}\u0000`, { name: "x\u0000" }));
    expect(e).toBeInstanceOf(NotFoundError);
  });
});

describe("QA T14u — parcours réel de création de campagne (service) inchangé", () => {
  beforeEach(async () => {
    const { db } = f.handle;
    await db.update(media).set({ xiboMediaId: 9001 }).where(eq(media.id, f.ids.mediaA));
    await db.update(screens).set({ xiboPlaylistId: 301 }).where(eq(screens.id, f.ids.screenA));
    await db
      .insert(jobs)
      .values({ clientId: f.ids.A, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: f.ids.screenA } });
  });
  const NOW = new Date("2036-12-01T09:00:00Z");
  const form = (patch: Partial<CampaignFormInput> = {}): CampaignFormInput => ({
    ...VALIDE,
    mediaIds: [f.ids.mediaA],
    screenIds: [f.ids.screenA],
    ...patch,
  });

  it("nom avec insécables et accents : créé, tâche de synchronisation, journal", async () => {
    const nom = "Apéro\u202f! 2\u00a0€ la bière";
    const { campaign, job } = await createCampaign(f.ctx.a, form({ name: nom }), { data: f.data, now: NOW });
    expect(campaign.name).toBe(nom);
    expect(job).toMatchObject({ type: "sync_campaign", status: "pending" });
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, campaign.id));
    expect(audits.map((a) => a.action)).toContain("campaign.create");
  });

  it.each(CHAMPS)("%s piégé (caractère nul) : refus du formulaire sur ce champ, rien écrit", async (champ, key) => {
    const avant = await etat();
    const e = await erreur(createCampaign(f.ctx.a, form({ [champ]: piege(champ, "\u0000") }), { data: f.data, now: NOW }));
    expect(e).toBeInstanceOf(CampaignFormError);
    expect((e as CampaignFormError).errors[champ]).toBeDefined();
    // Code du formulaire = code de la garde pour ce champ.
    const check = checkCampaignRule(form({ [champ]: piege(champ, "\u0000") }), NOW, { creating: true });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.refs[champ]?.key).toBe(key);
    expect(await etat()).toEqual(avant);
  });

  it("nom avec U+202E seul : refusé par le formulaire (nom invalide), rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(createCampaign(f.ctx.a, form({ name: "Promo\u202egpj" }), { data: f.data, now: NOW }));
    expect(e).toBeInstanceOf(CampaignFormError);
    expect((e as CampaignFormError).errors.name).toMatch(/caractère invisible non accepté/);
    expect(await etat()).toEqual(avant);
  });

  it("client B qui crée une campagne avec l'écran et le média de A : refusé, rien écrit", async () => {
    const avant = await etat();
    const e = await erreur(createCampaign(f.ctx.b, form({ name: "Pirate" }), { data: f.data, now: NOW }));
    expect(e).toBeInstanceOf(Error);
    expect(await etat()).toEqual(avant);
  });
});
