// QA T14u tour 3 : `refFor` et `ParamlessMessageKey` déplacés de
// `context.ts` vers `errors.ts` (la garde partagée n'importe plus
// `@/i18n/admin`). On vérifie que rien n'a changé : `refFor` garde la clé
// telle quelle pour les deux dictionnaires ; les refus de caractère interdit
// (écritures brutes des campagnes = clés du commerçant ; écrans et
// utilisateurs = clés de l'équipe Tevee) donnent le bon message, en français
// et en anglais, côté client et côté admin. Caractères invisibles en échappements.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { isAdminKey, translateAdmin } from "@/i18n/admin";
import { assertNoForbiddenCharacters } from "./context";
import { localizedErrorMessage, refFor, ValidationError } from "./errors";
import { createFixture, type Fixture } from "./test-fixtures";

async function erreur(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("QA T14u tour 3 — refFor (déplacé dans errors.ts)", () => {
  it("clé du commerçant : même clé, sans paramètres, pas une clé de l'équipe Tevee", () => {
    const ref = refFor("campaignError.nameInvalid");
    expect(ref).toEqual({ key: "campaignError.nameInvalid" });
    expect(Object.keys(ref)).toEqual(["key"]);
    expect(isAdminKey(ref.key)).toBe(false);
  });

  it("clé de l'équipe Tevee : même clé, sans paramètres, reconnue comme telle", () => {
    const ref = refFor("admin.error.screenNameInvalid");
    expect(ref).toEqual({ key: "admin.error.screenNameInvalid" });
    expect(Object.keys(ref)).toEqual(["key"]);
    expect(isAdminKey(ref.key)).toBe(true);
  });

  it("assertNoForbiddenCharacters : erreur traduite depuis le bon dictionnaire pour chaque sorte de clé", () => {
    const cas = [
      ["campaignError.nameInvalid", translate("fr", "campaignError.nameInvalid"), translate("en", "campaignError.nameInvalid")],
      ["admin.error.userNameInvalid", translateAdmin("fr", "admin.error.userNameInvalid"), translateAdmin("en", "admin.error.userNameInvalid")],
    ] as const;
    for (const [key, fr, en] of cas) {
      let e: unknown = null;
      try {
        assertNoForbiddenCharacters({ name: "x\u0000" }, { name: key });
      } catch (err) {
        e = err;
      }
      expect(e, key).toBeInstanceOf(ValidationError);
      const v = e as ValidationError;
      expect(v.messageRef, key).toEqual({ key });
      expect(v.message, key).toBe(fr);
      expect(localizedErrorMessage("fr", v), key).toBe(fr);
      expect(localizedErrorMessage("en", v), key).toBe(en);
      // Jamais la clé brute affichée.
      expect(localizedErrorMessage("en", v), key).not.toBe(key);
    }
  });

  it("garde partagée : context.ts n'importe toujours rien de @/i18n/admin (ni import dynamique ni require)", async () => {
    const src = await readFile(path.join(process.cwd(), "src/server/auth/context.ts"), "utf8");
    expect(src).not.toMatch(/@\/i18n\/admin/);
    expect(src).not.toMatch(/i18n\/admin/);
  });
});

describe("QA T14u tour 3 — refus traduits de bout en bout (garde réelle)", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await createFixture();
  });
  afterEach(async () => {
    await f.handle.close();
  });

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

  it("campagne brute, client A : nom piégé → message du commerçant en fr et en en", async () => {
    const e = await erreur(f.data.campaigns.create(f.ctx.a, { ...VALIDE, name: "Promo\u0007" }));
    expect(e).toBeInstanceOf(ValidationError);
    const v = e as ValidationError;
    expect(localizedErrorMessage("fr", v)).toBe("Le nom contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.");
    expect(localizedErrorMessage("en", v)).toBe("The name contains a hidden character that isn't allowed: clear the name, then type it again.");
  });

  it("campagne brute, admin dans l'espace de A : heure de fin piégée → même message que pour le client", async () => {
    const e = await erreur(f.data.campaigns.update(f.ctx.adminAsA, f.ids.campaignA, { endTime: "11:00\u009b" }));
    expect(e).toBeInstanceOf(ValidationError);
    const v = e as ValidationError;
    expect(v.messageRef).toEqual({ key: "campaignError.endTimeInvalid" });
    expect(localizedErrorMessage("fr", v)).toBe(translate("fr", "campaignError.endTimeInvalid"));
    expect(localizedErrorMessage("en", v)).toBe(translate("en", "campaignError.endTimeInvalid"));
    expect(localizedErrorMessage("en", v)).not.toBe(localizedErrorMessage("fr", v));
  });

  it("campagne brute, admin global hors espace : date de début piégée → message traduit", async () => {
    const e = await erreur(f.data.campaigns.create(f.ctx.admin, { ...VALIDE, clientId: f.ids.B, startDate: "2037\u0000-01-05" }));
    const v = e as ValidationError;
    expect(v).toBeInstanceOf(ValidationError);
    expect(v.messageRef).toEqual({ key: "campaignError.startDateInvalid" });
    expect(localizedErrorMessage("en", v)).toBe(translate("en", "campaignError.startDateInvalid"));
  });

  it("écran renommé par l'admin avec un caractère interdit : clé de l'équipe Tevee, fr et en", async () => {
    const e = await erreur(f.data.screens.update(f.ctx.adminAsA, f.ids.screenA, { name: "Caisse\ud83d" }));
    expect(e).toBeInstanceOf(ValidationError);
    const v = e as ValidationError;
    expect(v.messageRef).toEqual({ key: "admin.error.screenNameInvalid" });
    expect(localizedErrorMessage("fr", v)).toBe("Le nom de l'écran contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau.");
    expect(localizedErrorMessage("en", v)).toBe("The screen name contains a hidden character that isn't allowed: clear the name, then type it again.");
  });

  it("utilisateur créé par l'admin avec un nom piégé : clé de l'équipe Tevee, fr et en", async () => {
    const e = await erreur(
      f.data.users.create(f.ctx.admin, { email: "qa3@example.test", name: "Jean\u001f", role: "client", clientId: f.ids.A }),
    );
    expect(e).toBeInstanceOf(ValidationError);
    const v = e as ValidationError;
    expect(v.messageRef).toEqual({ key: "admin.error.userNameInvalid" });
    expect(localizedErrorMessage("fr", v)).toBe(translateAdmin("fr", "admin.error.userNameInvalid"));
    expect(localizedErrorMessage("en", v)).toBe(translateAdmin("en", "admin.error.userNameInvalid"));
  });
});
