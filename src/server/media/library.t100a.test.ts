// T100a : messages des médias reconnus par leur texte français (tâche en
// échec, refus enregistré) quelle que soit l'espace avant « ; : ? ! » :
// espace ordinaire (texte déjà en base, d'avant T100b), insécable ou fine
// insécable. Même clé, même traduction anglaise, même message lisible pour le
// commerçant ; en français, le texte est montré tel qu'il a été écrit.
import { describe, expect, it } from "vitest";
import { translate, type MessageKey } from "@/i18n";
import { IN_USE_IN_XIBO, VIDEO_UNREADABLE } from "@/worker/jobs/media";
import { spaceVariants } from "@/test-utils/espaces";
import { mediaInUseText } from "./delete";
import { MOV_NEEDS_CONVERSION, SERVER_FULL_VIDEO, SERVER_PROCESSING_ERROR } from "./formats";
import {
  clientMessageForJob,
  DELETE_FAILED_GENERIC,
  DELETE_NEEDS_TEVEE,
  knownMediaMessageKey,
  localizeMediaMessage,
  UPLOAD_FAILED_GENERIC,
} from "./library";

/** Messages connus dont le texte français a une espace avant « ; : ? ! » (copie de `MEDIA_MESSAGE_KEYS`). */
const KEYS = [
  "mediaError.formatNotSupported",
  "mediaError.emptyFile",
  "mediaError.imageTooLarge",
  "mediaError.videoTooLarge",
  "mediaError.animatedImage",
  "mediaError.videoDimensions",
  "mediaError.movNeedsConversion",
  "mediaError.processing",
  "mediaError.unreadable",
  "mediaError.tooManyPixels",
  "mediaError.invalidFile",
  "mediaError.noFile",
  "mediaError.tooLargeAny",
  "mediaError.serverError",
  "mediaError.serverFull",
  "mediaError.serverFullVideo",
  "mediaError.notSameOrigin",
  "mediaError.interrupted",
  "mediaError.notSignedIn",
  "mediaError.uploadFailedGeneric",
  "mediaError.deleteFailedGeneric",
  "mediaError.deleteNeedsTevee",
  "mediaError.notSent",
  "mediaError.fileMissing",
  "mediaError.videoBroken",
  "mediaError.beingDeleted",
  "mediaError.stillUploading",
  "mediaError.usedElsewhere",
  "error.otherTab",
] as const satisfies readonly MessageKey[];
const WITH_SIGN = KEYS.filter((key) => /[ \u00a0\u202f][;:?!]/.test(translate("fr", key)));

/** Ancien texte MOV (T39), encore enregistré dans des tâches en échec. */
const FORMER_MOV =
  "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.";
const TOO_LONG =
  "La vidéo est trop longue à préparer (plus de 13 min) : raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.";
const IN_USE = mediaInUseText([
  { kind: "screen", id: "ecran-1", name: "Vitrine : entrée" },
  { kind: "campaign", id: "campagne-1", name: "Soldes ?" },
]);

describe("messages connus : même clé et même traduction sous les trois écritures", () => {
  it("la liste vérifie bien quelque chose (au moins 15 messages avec « ; : ? ! »)", () => {
    expect(WITH_SIGN.length).toBeGreaterThanOrEqual(15);
  });

  for (const key of WITH_SIGN) {
    it(key, () => {
      for (const text of spaceVariants(translate("fr", key)).all) {
        expect(knownMediaMessageKey(text), JSON.stringify(text)).toBe(key);
        expect(localizeMediaMessage("en", text)).toBe(translate("en", key));
        expect(localizeMediaMessage("en", text, "mediaError.deleteFailedGeneric")).toBe(translate("en", key));
        // Français : tel qu'écrit, jamais réécrit.
        expect(localizeMediaMessage("fr", text)).toBe(text);
      }
    });
  }

  it("ancien texte MOV (T39) : reconnu, montré avec le texte actuel au commerçant", () => {
    for (const text of spaceVariants(FORMER_MOV).all) {
      expect(knownMediaMessageKey(text)).toBe("mediaError.movNeedsConversion");
      expect(localizeMediaMessage("en", text)).toBe(translate("en", "mediaError.movNeedsConversion"));
      expect(clientMessageForJob({ type: "upload_media", error: text })).toBe(MOV_NEEDS_CONVERSION);
    }
  });

  it("débuts de phrase (durée, liste d'endroits) : reconnus sous les trois écritures", () => {
    for (const text of spaceVariants(TOO_LONG).all) {
      expect(knownMediaMessageKey(text)).toBe("mediaError.videoTooLong");
      expect(localizeMediaMessage("en", text)).toBe(translate("en", "mediaError.videoTooLong"));
    }
    for (const text of spaceVariants(IN_USE).all) {
      expect(knownMediaMessageKey(text)).toBe("mediaError.stillUsed");
      expect(localizeMediaMessage("en", text, "mediaError.deleteFailedGeneric")).toBe(translate("en", "mediaError.stillUsed"));
    }
  });
});

describe("clientMessageForJob : message lisible quelle que soit l'espace", () => {
  it("messages lisibles tels quels (tâche d'envoi) : montrés tels qu'écrits", () => {
    for (const known of [MOV_NEEDS_CONVERSION, SERVER_PROCESSING_ERROR, SERVER_FULL_VIDEO, VIDEO_UNREADABLE, TOO_LONG,
      translate("fr", "mediaError.fileMissing"), translate("fr", "mediaError.videoBroken")]) {
      for (const text of spaceVariants(known).all) {
        expect(clientMessageForJob({ type: "upload_media", error: text }), JSON.stringify(text)).toBe(text);
        expect(clientMessageForJob({ type: "upload_media", error: `  ${text}\n` })).toBe(text);
      }
    }
  });

  it("suppression : liste d'endroits montrée telle quelle ; refus de Xibo → l'équipe Tevee doit vérifier", () => {
    for (const text of spaceVariants(IN_USE).all) {
      expect(clientMessageForJob({ type: "delete_media", error: text })).toBe(text);
    }
    for (const text of spaceVariants(IN_USE_IN_XIBO).all) {
      expect(clientMessageForJob({ type: "delete_media", error: text })).toBe(DELETE_NEEDS_TEVEE);
    }
  });
});

describe("texte inconnu : reste inconnu (pas de faux positif)", () => {
  const near = (text: string) => [
    text.replace(/\s([;:?!])/, "$1"),
    text.replace(/\s([;:?!])/, "\t$1"),
    text.replace(/\s([;:?!])/, "\u2009$1"),
    text.replace(/\s([;:?!])/, "  $1"),
    text.replace(/\s([;:?!])/, (_, sign: string) => ` ${sign === ":" ? ";" : ":"}`),
    text.toUpperCase(),
    `Note : ${text}`,
  ];

  it("voisins d'un message connu : ni clé, ni traduction, message générique", () => {
    for (const key of WITH_SIGN) {
      for (const text of near(translate("fr", key))) {
        if (text === translate("fr", key)) continue;
        expect(knownMediaMessageKey(text), JSON.stringify(text)).toBeUndefined();
        expect(localizeMediaMessage("en", text)).toBe(translate("en", "mediaError.uploadFailedGeneric"));
      }
    }
  });

  it("voisins des messages lisibles : jamais montrés tels quels au commerçant", () => {
    for (const known of [MOV_NEEDS_CONVERSION, SERVER_PROCESSING_ERROR, SERVER_FULL_VIDEO, translate("fr", "mediaError.fileMissing")]) {
      for (const text of near(known)) {
        if (text === known) continue;
        expect(clientMessageForJob({ type: "upload_media", error: text }), JSON.stringify(text)).toBe(UPLOAD_FAILED_GENERIC);
      }
    }
    for (const text of ["Ce média est encore utilisé: l'écran « Vitrine ».", "Ce média est encore utilisé\t: l'écran « Vitrine »."]) {
      expect(clientMessageForJob({ type: "delete_media", error: text })).toBe(DELETE_FAILED_GENERIC);
      expect(knownMediaMessageKey(text)).toBeUndefined();
    }
    expect(clientMessageForJob({ type: "delete_media", error: "Xibo indique que ce média n'existe plus." })).toBe(DELETE_FAILED_GENERIC);
  });
});
