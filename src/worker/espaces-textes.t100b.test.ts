// T100b : textes français écrits en dur dans le code (worker, serveur,
// interface), passés à l'espace insécable avant « ; : ? ! ». Pour chaque
// famille : le texte écrit maintenant a l'espace insécable, et l'ANCIEN texte
// (espace ordinaire), déjà enregistré en base avant T100b, est toujours
// reconnu comme le nouveau. Les anciens textes sont écrits ici mot pour mot.
import { describe, expect, it } from "vitest";
import { nameSuffix, translate } from "@/i18n";
import { mediaInUseText } from "@/server/media/delete";
import { clientMessageForJob, DELETE_NEEDS_TEVEE, knownMediaMessageKey } from "@/server/media/library";
import { PUBLISH_CLIENT_INACTIVE, publicationState } from "@/server/publish/state";
import {
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { IN_USE_IN_XIBO, VIDEO_UNREADABLE } from "@/worker/jobs/media";

const NBSP = "\u00a0";

/** Texte écrit après T100b : espace insécable avant chaque « ; : ? ! », jamais d'espace ordinaire. */
function expectNonBreaking(text: string) {
  expect(text, text).not.toMatch(/ [;:?!]/);
  expect(text, text).toMatch(/\u00a0[;:?!]/);
}

describe("T100b — médias : erreurs écrites par le worker", () => {
  const OLD_VIDEO_UNREADABLE =
    "La vidéo n'a pas pu être convertie : le fichier semble abîmé. Importez-la de nouveau ou essayez un autre fichier.";
  const OLD_FILE_MISSING = "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau.";
  const OLD_TOO_LONG =
    "La vidéo est trop longue à préparer (plus de 20 min) : raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.";
  const OLD_IN_USE_IN_XIBO =
    "Xibo indique que ce média est encore utilisé sur un écran : l'équipe Tevee doit vérifier avant de le supprimer.";
  const OLD_STILL_USED =
    "Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord des écrans et des campagnes, même terminées ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";

  it("vidéo abîmée : le nouveau texte est celui du dictionnaire, l'ancien reste reconnu et lisible", () => {
    expectNonBreaking(VIDEO_UNREADABLE);
    expect(VIDEO_UNREADABLE).toBe(translate("fr", "mediaError.videoBroken"));
    for (const error of [OLD_VIDEO_UNREADABLE, VIDEO_UNREADABLE]) {
      expect(knownMediaMessageKey(error)).toBe("mediaError.videoBroken");
      expect(clientMessageForJob({ type: "upload_media", error })).toBe(error);
    }
  });

  it("fichier introuvable : dictionnaire à l'espace insécable, ancien texte reconnu", () => {
    const current = translate("fr", "mediaError.fileMissing");
    expectNonBreaking(current);
    expect(current).toBe(OLD_FILE_MISSING.replace(" :", `${NBSP}:`));
    for (const error of [OLD_FILE_MISSING, current]) {
      expect(knownMediaMessageKey(error)).toBe("mediaError.fileMissing");
      expect(clientMessageForJob({ type: "upload_media", error })).toBe(error);
    }
  });

  it("vidéo trop longue à préparer : l'ancien texte (durée variable) reste reconnu par son début", () => {
    const current = OLD_TOO_LONG.replace(" :", `${NBSP}:`);
    for (const error of [OLD_TOO_LONG, current]) {
      expect(knownMediaMessageKey(error)).toBe("mediaError.videoTooLong");
      expect(clientMessageForJob({ type: "upload_media", error })).toBe(error);
    }
  });

  it("média encore utilisé (notre base) : nouveau texte à l'espace insécable, ancien texte reconnu", () => {
    const current = mediaInUseText([{ kind: "screen", id: "s1", name: "Vitrine" }]);
    expectNonBreaking(current);
    // T112 : décision de Mehdi du 2026-12-25 (nouvelle fin pour la diffusion express ; début et espaces inchangés).
    expect(current).toBe(
      OLD_STILL_USED.replace(" :", `${NBSP}:`)
        .replace(" ;", `${NBSP};`)
        .replace("s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.", "s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans."),
    );
    for (const error of [OLD_STILL_USED, current]) {
      expect(knownMediaMessageKey(error)).toBe("mediaError.stillUsed");
    }
    expect(clientMessageForJob({ type: "delete_media", error: current })).toBe(current);
    // T161 : l'ancien texte (« … il ne peut pas être supprimé », faux depuis T112) est montré avec la fin actuelle ;
    // son début, écrit avec une espace ordinaire, reste tel qu'il est en base.
    expect(clientMessageForJob({ type: "delete_media", error: OLD_STILL_USED })).toBe(
      `Ce média est encore utilisé : l'écran « Vitrine ». Retirez-le d'abord des écrans et des campagnes, même terminées${NBSP}; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.`,
    );
  });

  it("média encore utilisé dans Xibo : nouveau texte à l'espace insécable, les deux → « l'équipe Tevee doit vérifier »", () => {
    expectNonBreaking(IN_USE_IN_XIBO);
    expect(IN_USE_IN_XIBO).toBe(OLD_IN_USE_IN_XIBO.replace(" :", `${NBSP}:`));
    for (const error of [OLD_IN_USE_IN_XIBO, IN_USE_IN_XIBO]) {
      expect(clientMessageForJob({ type: "delete_media", error })).toBe(DELETE_NEEDS_TEVEE);
    }
  });
});

describe("T100b — captures : échecs écrits par le worker", () => {
  const CASES = [
    [CAPTURE_GAVE_UP_OFFLINE, "L'écran est resté hors ligne trop longtemps : la demande de capture est abandonnée.", "capture.failed.offline"],
    [CAPTURE_TIMEOUT, "L'écran n'a pas envoyé sa capture à temps ; nouvel essai prévu.", "capture.failed.timeout"],
    [CAPTURE_TOO_OLD, "Demande de capture trop ancienne (plus de 7 jours) : abandonnée par l'entretien du worker.", "capture.failed.tooOld"],
    [
      CAPTURE_TOO_OLD_REPLACED,
      "Demande de capture trop ancienne (plus de 7 jours) : remplacée par une nouvelle demande du commerçant.",
      "capture.failed.tooOld",
    ],
  ] as const;

  it.each(CASES)("%s : espace insécable ; l'ancien texte donne la même explication", (current, old, key) => {
    expectNonBreaking(current);
    expect(current).toBe(old.replace(/ (?=[;:])/, NBSP));
    for (const locale of ["fr", "en"] as const) {
      expect(clientCaptureFailure(old, locale)).toBe(translate(locale, key));
      expect(clientCaptureFailure(current, locale)).toBe(translate(locale, key));
    }
  });
});

describe("T100b — publication arrêtée (client désactivé)", () => {
  const OLD = "Le client a été désactivé pendant la publication : elle a été arrêtée.";
  const job = (error: string) => ({
    id: "j",
    status: "failed" as const,
    steps: [{ key: "sent", label: "sent", status: "failed" as const }],
    createdAt: new Date("2026-10-25T00:30:00Z"),
    startedAt: new Date("2026-10-25T00:31:00Z"),
    finishedAt: new Date("2026-10-25T01:30:00Z"),
    error,
  });

  it("nouveau texte à l'espace insécable ; ancien et nouveau → « interrompue », sans promettre d'alerte", () => {
    expectNonBreaking(PUBLISH_CLIENT_INACTIVE);
    expect(PUBLISH_CLIENT_INACTIVE).toBe(OLD.replace(" :", `${NBSP}:`));
    for (const error of [OLD, PUBLISH_CLIENT_INACTIVE]) {
      expect(publicationState(job(error)).messageRef).toEqual({ key: "publication.interrupted" });
    }
  });
});

describe("T100b — libellés d'interface composés dans le code", () => {
  it("suffixe lu par les lecteurs d'écran : espace insécable en français, aucune espace en anglais", () => {
    expect(nameSuffix("fr", "Bastille")).toBe(`${NBSP}: Bastille`);
    expect(nameSuffix("en", "Bastille")).toBe(": Bastille");
  });
});
