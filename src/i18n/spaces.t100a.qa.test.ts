// QA T100a : cas limites de l'aide commune (`src/i18n/spaces.ts`) et des
// reconnaissances pures qui s'en servent. Seules U+0020, U+00A0 et U+202F
// sont rendues identiques ; tout le reste (autres espaces, caractères sans
// chasse, ponctuation, casse) garde un texte inconnu inconnu. Les découpes par
// indice (nom d'un média dans un refus, reste après un préfixe) rendent le
// texte tel qu'il était écrit.
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { endsWithText, normalizeSpaces, sameText, startsWithText, TextMap, withoutTextPrefix } from "@/i18n/spaces";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "@/server/admin/reconcile-check";
import { CAMPAIGN_MESSAGES, campaignSyncFailureKey } from "@/server/campaigns/sync-messages";
import { expressDisplayStatus } from "@/server/express/display";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "@/server/express/rules";
import { clientMessageForJob, knownMediaMessageKey, localizeMediaMessage } from "@/server/media/library";
import { PUBLISH_MEDIA_DELETING, PUBLISH_MEDIA_NOT_READY, refusalRef, SCREEN_NOT_READY } from "@/server/publish/state";
import { CAPTURE_TIMEOUT, clientCaptureFailure } from "@/server/screens/capture-errors";
import { NBSP, NNBSP, spaceVariants } from "@/test-utils/espaces";

/** Caractères qui ressemblent à une espace mais ne doivent JAMAIS être confondus avec elle. */
const OTHER_BLANKS = ["\t", "\n", "\r", "\u2007", "\u2009", "\u200a", "\u2002", "\u3000", "\u205f", "\u200b", "\u2060", "\ufeff", "\u180e"];

describe("normalizeSpaces : longueur et positions préservées", () => {
  it("chaque caractère garde sa position ; seules les deux insécables changent", () => {
    const text = `a${NBSP}b${NNBSP}c d\u2009e😀f${NBSP}${NBSP}`;
    const out = normalizeSpaces(text);
    expect(out.length).toBe(text.length);
    for (let i = 0; i < text.length; i++) {
      const before = text[i]!;
      expect(out[i], `position ${i}`).toBe(before === NBSP || before === NNBSP ? " " : before);
    }
    // Idempotent ; texte vide inchangé.
    expect(normalizeSpaces(out)).toBe(out);
    expect(normalizeSpaces("")).toBe("");
  });

  it("aucun autre blanc n'est touché (sinon un texte inconnu deviendrait connu)", () => {
    for (const blank of OTHER_BLANKS) {
      expect(normalizeSpaces(`x${blank}:`), JSON.stringify(blank)).toBe(`x${blank}:`);
      expect(sameText(`x${blank}:`, "x :"), JSON.stringify(blank)).toBe(false);
    }
  });

  it("une forme normalisée qui s'écrirait avec des paires de substitution (emoji) garde la même longueur", () => {
    const text = `🎉${NBSP}: promo ${NNBSP}! 🍕`;
    expect(normalizeSpaces(text)).toHaveLength(text.length);
    expect(normalizeSpaces(text)).toBe("🎉 : promo  ! 🍕");
  });
});

describe("sameText : bords", () => {
  it("vide, absent, espaces seules", () => {
    expect(sameText("", "")).toBe(true);
    expect(sameText("", null)).toBe(false);
    expect(sameText(undefined, "")).toBe(false);
    expect(sameText(null, undefined)).toBe(false);
    expect(sameText(null, null)).toBe(true);
    expect(sameText(" ", NBSP)).toBe(true);
    expect(sameText(NNBSP, NBSP)).toBe(true);
    expect(sameText(" ", "")).toBe(false);
    expect(sameText("  ", " ")).toBe(false);
  });

  it("pas de rognage implicite : espace en tête ou en fin = autre texte", () => {
    expect(sameText(` ${SCREEN_NOT_READY}`, SCREEN_NOT_READY)).toBe(false);
    expect(sameText(`${SCREEN_NOT_READY}${NBSP}`, SCREEN_NOT_READY)).toBe(false);
  });
});

describe("startsWithText / endsWithText / withoutTextPrefix : bords", () => {
  const PREFIX = "Vérification impossible : ";

  it("préfixe seul : reconnu, reste vide", () => {
    for (const p of spaceVariants(PREFIX).all) {
      expect(startsWithText(p, PREFIX)).toBe(true);
      expect(withoutTextPrefix(p, PREFIX)).toBe("");
      // Et dans l'autre sens : préfixe écrit avec l'insécable, texte avec l'ordinaire.
      expect(withoutTextPrefix(`${PREFIX}reste`, p)).toBe("reste");
    }
  });

  it("texte plus court que le préfixe, texte vide, préfixe vide", () => {
    expect(startsWithText("Vérification", PREFIX)).toBe(false);
    expect(withoutTextPrefix("Vérification", PREFIX)).toBe("Vérification");
    expect(startsWithText("", PREFIX)).toBe(false);
    expect(withoutTextPrefix("", PREFIX)).toBe("");
    expect(startsWithText("abc", "")).toBe(true);
    expect(withoutTextPrefix(`a${NBSP}b`, "")).toBe(`a${NBSP}b`);
    expect(endsWithText("", "")).toBe(true);
    expect(endsWithText("", ".")).toBe(false);
  });

  it("reste rendu tel qu'écrit, avec ses propres insécables, ses « ; » et ses espaces de fin", () => {
    const rest = `Xibo${NBSP}; réessayez${NNBSP}!${NBSP}`;
    for (const p of spaceVariants(PREFIX).all) expect(withoutTextPrefix(`${p}${rest}`, PREFIX)).toBe(rest);
  });

  it("début voisin : jamais retiré", () => {
    for (const near of ["Vérification impossible: x", "Vérification impossible\u2009: x", "vérification impossible : x", " Vérification impossible : x"]) {
      expect(withoutTextPrefix(near, PREFIX), JSON.stringify(near)).toBe(near);
    }
  });
});

describe("TextMap : bords", () => {
  it("clé vide, clé faite d'espaces, objet prototype : pas de confusion", () => {
    const map = new TextMap<number>([
      ["", 1],
      [" : ", 2],
    ]);
    expect(map.get("")).toBe(1);
    expect(map.get(`${NBSP}:${NNBSP}`)).toBe(2);
    expect(map.get(" :")).toBeUndefined();
    expect(map.has("constructor")).toBe(false);
    expect(map.get("__proto__")).toBeUndefined();
    expect(map.get("toString")).toBeUndefined();
  });
});

describe("reconnaissances : rien de connu ne naît d'un texte vide ou voisin", () => {
  it("texte vide ou blanc : inconnu partout", () => {
    for (const empty of ["", " ", NBSP, NNBSP, "\n"]) {
      expect(knownMediaMessageKey(empty), JSON.stringify(empty)).toBeUndefined();
      expect(refusalRef(empty)).toBeNull();
      expect(clientCaptureFailure(empty, "en")).toBe(translate("en", "capture.failed.generic"));
      expect(campaignSyncFailureKey(empty)).toBe("campaignSync.failed");
      expect(expressSyncFailureMessage(empty, EXPRESS_MESSAGES.failed, "fr")).toBe(EXPRESS_MESSAGES.failed);
      expect(clientMessageForJob({ type: "upload_media", error: empty })).toBe(translate("fr", "mediaError.uploadFailedGeneric"));
    }
  });

  it("un texte connu suivi ou précédé d'un mot n'est pas reconnu (le préfixe, si)", () => {
    const known = translate("fr", "mediaError.fileMissing");
    for (const near of [`${known} Merci.`, `Note : ${known}`, known.slice(0, -1), known.replace(/\s:/, `${NBSP}${NBSP}:`)]) {
      expect(knownMediaMessageKey(near), JSON.stringify(near)).toBeUndefined();
      expect(localizeMediaMessage("en", near)).toBe(translate("en", "mediaError.uploadFailedGeneric"));
    }
    expect(clientCaptureFailure(`${CAPTURE_TIMEOUT} (2)`, "en")).toBe(translate("en", "capture.failed.generic"));
    expect(campaignSyncFailureKey(`${CAMPAIGN_MESSAGES.mediaNotReady}!`)).toBe("campaignSync.failed");
  });

  it("espaces en tête et en fin (texte relu de la base) : rognées là où la lecture rognait déjà, y compris insécables", () => {
    const known = translate("fr", "mediaError.fileMissing");
    for (const variant of spaceVariants(known).all) {
      const padded = `${NBSP} ${variant}${NNBSP}\n`;
      // `clientMessageForJob` rogne (String.prototype.trim enlève aussi U+00A0 et U+202F) : montré rogné.
      expect(clientMessageForJob({ type: "upload_media", error: padded })).toBe(variant);
    }
    for (const variant of spaceVariants(RECONCILE_XIBO_FAILED).all) {
      for (const locale of ["fr", "en"] as const) {
        expect(reconcileCheckView(failedCheck(`${NNBSP}${variant} `), CHECK_NOW, locale, { showCampaigns: true }).text).toBe(
          translateAdmin(locale, "admin.check.xiboFailed"),
        );
      }
    }
  });

  it("revérification : préfixe « Vérification impossible : » suivi d'un reste à insécables, cité une seule fois", () => {
    const rest = `lecture${NBSP}: en échec${NNBSP}!`;
    for (const prefix of spaceVariants("Vérification impossible : ").all) {
      const text = reconcileCheckView(failedCheck(`${prefix}${rest}`), CHECK_NOW, "fr", { showCampaigns: true }).text;
      expect(text).toBe(translateAdmin("fr", "admin.check.failed", { reason: rest }));
    }
  });
});

// Juste avant le passage à l'heure d'été (dernier dimanche de mars, heure de Paris).
const CHECK_AT = new Date("2026-03-29T00:59:00Z");
const CHECK_NOW = new Date("2026-03-29T01:01:00Z");

function failedCheck(error: string) {
  return { id: "t", status: "failed" as const, payload: {}, error, finishedAt: CHECK_AT, updatedAt: CHECK_AT };
}

describe("refus de publication : nom du média découpé par indice, tel qu'écrit", () => {
  const NAMES = [
    "Menu : midi",
    `Menu${NBSP}: midi`,
    `Promo${NNBSP}! été`,
    "a ; b ; c",
    " espace en tête",
    "espace en fin ",
    `${NBSP}`,
    "«",
    "x » y",
    "😀 Pizza ; 🍕",
    "Le média « b » n'est",
  ];

  it("chaque nom, sous les trois écritures du gabarit : même clé, nom rendu octet pour octet", () => {
    for (const [build, key] of [
      [PUBLISH_MEDIA_NOT_READY, "publication.mediaNotReady"],
      [PUBLISH_MEDIA_DELETING, "publication.mediaDeleting"],
    ] as const) {
      for (const name of NAMES) {
        const written = build(name);
        // Gabarit seul réécrit avec l'autre espace (comme après T100b) ; le nom n'est pas touché.
        const template = build("\u0000");
        for (const variant of spaceVariants(template).all) {
          const error = variant.replace("\u0000", name);
          const ref = refusalRef(error);
          expect(ref, JSON.stringify(error)).toEqual({ key, params: { name } });
        }
        expect(refusalRef(written)).toEqual({ key, params: { name } });
      }
    }
  });

  it("nom vide : jamais un refus connu, sous les trois écritures", () => {
    for (const variant of spaceVariants(PUBLISH_MEDIA_NOT_READY("")).all) expect(refusalRef(variant)).toBeNull();
  });
});

describe("diffusion express en préparation (page Diffusion express) : attente reconnue sous les trois écritures", () => {
  // Nuit du passage à l'heure d'hiver (heure de Paris), toutes les dates passées en paramètre.
  const NOW = new Date("2026-10-25T00:30:00Z");
  const broadcast = {
    status: "pending" as const,
    startsAt: new Date("2026-10-25T01:30:00Z"),
    endsAt: new Date("2026-10-25T03:00:00Z"),
    xiboEventId: null,
  };

  it("texte du worker (ordinaire), insécable, fine insécable, avec espaces autour : message d'attente dans la langue", () => {
    // Ce texte n'a pas de « ; : ? ! » : les espaces sont remplacées partout (l'aide les rend identiques où qu'elles soient).
    const known = EXPRESS_MESSAGES.mediaPreparing;
    expect(known).toContain(" ");
    for (const variant of [known, known.replace(/ /g, NBSP), known.replace(/ /g, NNBSP)]) {
      for (const error of [variant, ` ${variant}${NBSP}`]) {
        for (const locale of ["fr", "en"] as const) {
          expect(expressDisplayStatus(broadcast, { status: "waiting", error }, NOW, locale), JSON.stringify(error)).toEqual({
            status: "preparing",
            label: expect.any(String),
            message: translate(locale, "expressSync.mediaPreparing"),
          });
        }
      }
    }
  });

  it("texte voisin : « En préparation » sans message d'attente (jamais un faux « visuel en préparation »)", () => {
    const known = EXPRESS_MESSAGES.mediaPreparing;
    for (const error of [known.replace(" ", ""), known.replace(" ", "\u2009"), known.toUpperCase(), `${known} (2)`]) {
      expect(expressDisplayStatus(broadcast, { status: "waiting", error }, NOW, "en"), JSON.stringify(error)).toMatchObject({
        status: "preparing",
        message: null,
      });
    }
  });
});
