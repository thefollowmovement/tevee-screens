// QA T100b : captures et publication arrêtée enregistrées avec la fine
// insécable (U+202F) ou l'espace ordinaire : même explication, dans les deux
// langues, que le texte actuel (espace insécable). Un texte voisin inconnu
// reste inconnu (message générique), pour vérifier que la reconnaissance ne
// devient pas trop large.
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { localizeMediaMessage } from "@/server/media/library";
import { PUBLISH_CLIENT_INACTIVE, publicationState } from "@/server/publish/state";
import {
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD,
  CAPTURE_TOO_OLD_REPLACED,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { spaceVariants } from "@/test-utils/espaces";
import { IN_USE_IN_XIBO, VIDEO_UNREADABLE } from "@/worker/jobs/media";

describe("QA T100b — captures", () => {
  const CASES = [
    [CAPTURE_GAVE_UP_OFFLINE, "capture.failed.offline"],
    [CAPTURE_TIMEOUT, "capture.failed.timeout"],
    [CAPTURE_TOO_OLD, "capture.failed.tooOld"],
    [CAPTURE_TOO_OLD_REPLACED, "capture.failed.tooOld"],
  ] as const;

  it.each(CASES)("%s : les trois écritures donnent l'explication précise", (current, key) => {
    expect(current).toMatch(/\u00a0[;:]/);
    for (const error of spaceVariants(current).all) {
      for (const locale of ["fr", "en"] as const) {
        expect(clientCaptureFailure(error, locale)).toBe(translate(locale, key));
        expect(clientCaptureFailure(error, locale)).not.toBe(translate(locale, "capture.failed.generic"));
      }
    }
  });

  it("texte voisin (deux espaces, ou espace retirée) : message générique, pas de faux rapprochement", () => {
    const doubled = CAPTURE_TIMEOUT.replace("\u00a0;", "  ;");
    const glued = CAPTURE_TIMEOUT.replace("\u00a0;", ";");
    for (const error of [doubled, glued, "", null, undefined]) {
      expect(clientCaptureFailure(error, "en")).toBe(translate("en", "capture.failed.generic"));
    }
  });
});

describe("QA T100b — publication arrêtée (client désactivé)", () => {
  const job = (error: string) => ({
    id: "j",
    status: "failed" as const,
    steps: [{ key: "sent", label: "sent", status: "failed" as const }],
    createdAt: new Date("2026-03-29T00:30:00Z"),
    startedAt: new Date("2026-03-29T00:59:00Z"),
    finishedAt: new Date("2026-03-29T01:01:00Z"),
    error,
  });

  it("les trois écritures : « interrompue », sans promettre d'alerte", () => {
    expect(PUBLISH_CLIENT_INACTIVE).toMatch(/\u00a0:/);
    for (const error of spaceVariants(PUBLISH_CLIENT_INACTIVE).all) {
      expect(publicationState(job(error)).messageRef).toEqual({ key: "publication.interrupted" });
    }
  });
});

describe("QA T100b — médias traduits (fine insécable)", () => {
  it("vidéo abîmée et refus de Xibo écrits à la fine insécable : traduction précise en anglais", () => {
    const narrow = spaceVariants(VIDEO_UNREADABLE).nnbsp;
    expect(localizeMediaMessage("en", narrow)).toBe(translate("en", "mediaError.videoBroken"));
    expect(localizeMediaMessage("fr", narrow)).toBe(narrow);
    // Le refus de Xibo n'a pas de clé à lui : le message de suppression générique est attendu en anglais.
    expect(localizeMediaMessage("en", spaceVariants(IN_USE_IN_XIBO).ordinary, "mediaError.deleteFailedGeneric")).toBe(
      translate("en", "mediaError.deleteFailedGeneric"),
    );
  });
});
