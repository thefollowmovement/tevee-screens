// T100a : échecs de capture écrits en dur (français) par le worker, reconnus
// quelle que soit l'espace avant « ; : » (tâche déjà en base avec une espace
// ordinaire, ou texte écrit plus tard avec une espace insécable).
import { describe, expect, it } from "vitest";
import { translate, type MessageKey } from "@/i18n";
import { spaceVariants } from "@/test-utils/espaces";
import {
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "./capture-errors";

const KNOWN: readonly (readonly [string, MessageKey])[] = [
  [CAPTURE_GAVE_UP_OFFLINE, "capture.failed.offline"],
  [CAPTURE_TIMEOUT, "capture.failed.timeout"],
  [CAPTURE_TOO_OLD, "capture.failed.tooOld"],
  [CAPTURE_TOO_OLD_REPLACED, "capture.failed.tooOld"],
];

describe("clientCaptureFailure : même explication sous les trois écritures", () => {
  it("échecs connus", () => {
    for (const [text, key] of KNOWN) {
      for (const error of spaceVariants(text).all) {
        for (const locale of ["fr", "en"] as const) {
          expect(clientCaptureFailure(error, locale), JSON.stringify(error)).toBe(translate(locale, key));
        }
      }
    }
  });

  it("texte voisin ou absent : message générique", () => {
    for (const [text] of KNOWN) {
      for (const error of [text.replace(/\s([;:])/, "$1"), text.replace(/\s([;:])/, "\t$1"), text.toUpperCase(), `${text}.`]) {
        expect(clientCaptureFailure(error, "en"), JSON.stringify(error)).toBe(translate("en", "capture.failed.generic"));
      }
    }
    for (const error of [null, undefined, "", "constructor", "__proto__", "toString"]) {
      expect(clientCaptureFailure(error, "fr")).toBe(translate("fr", "capture.failed.generic"));
    }
  });
});
