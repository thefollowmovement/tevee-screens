// T100a : refus du worker et messages d'une publication reconnus par leur
// texte français quelle que soit l'espace avant « ; : ? ! » (tâche déjà en
// base avec une espace ordinaire, ou écrite après T100b avec une espace
// insécable). Le nom du média est repris tel qu'il a été écrit.
import { describe, expect, it } from "vitest";
import { translate, translateRef } from "@/i18n";
import { NBSP, NNBSP, spaceVariants, withSpaceBeforeSigns } from "@/test-utils/espaces";
import {
  PUBLISH_CLIENT_INACTIVE,
  PUBLISH_MEDIA_DELETING,
  PUBLISH_MEDIA_NOT_READY,
  PUBLISH_MEDIA_PREPARING_TIMEOUT,
  PUBLISH_MEDIA_TOO_LARGE,
  PUBLISH_WAITING_MEDIA,
  publicationState,
  readableRefusal,
  refusalRef,
  SCREEN_NOT_READY,
} from "./state";

type Status = "pending" | "running" | "succeeded" | "failed" | "waiting";
type Step = { key: string; label: string; status: "pending" | "running" | "succeeded" | "failed" | "waiting" | "skipped" };
const job = (status: Status, error: string | null, steps: Step[] = [{ key: "sent", label: "sent", status: "failed" }]) => ({
  id: "j",
  status,
  steps,
  createdAt: new Date("2026-10-25T00:30:00Z"),
  finishedAt: status === "failed" ? new Date("2026-10-25T01:30:00Z") : null,
  startedAt: new Date("2026-10-25T00:31:00Z"),
  error,
});

const NAMED = [
  [PUBLISH_MEDIA_DELETING, "publication.mediaDeleting"],
  [PUBLISH_MEDIA_NOT_READY, "publication.mediaNotReady"],
  [PUBLISH_MEDIA_TOO_LARGE, "publication.mediaTooLarge"],
  [PUBLISH_MEDIA_PREPARING_TIMEOUT, "publication.mediaPreparingTimeout"],
] as const;
const SPACES = [" ", NBSP, NNBSP] as const;

describe("refusalRef / readableRefusal : refus reconnus sous les trois écritures", () => {
  it("écran pas prêt", () => {
    for (const error of spaceVariants(SCREEN_NOT_READY).all) {
      expect(refusalRef(error)).toEqual({ key: "publication.screenNotReady" });
      expect(readableRefusal(error)).toBe(SCREEN_NOT_READY);
    }
  });

  it("refus nommés : bonne clé, nom du média repris tel qu'écrit (même avec « : » ou une espace insécable)", () => {
    for (const [build, key] of NAMED) {
      for (const space of SPACES) {
        for (const name of ["Vitrine", "Promo : été", `Menu${NBSP}?`, "Soldes ; -50 %"]) {
          // Gabarit à l'espace donnée, nom inséré tel quel (il n'est jamais réécrit).
          const error = withSpaceBeforeSigns(build("\u0000"), space).replace("\u0000", name);
          expect(refusalRef(error), JSON.stringify(error)).toEqual({ key, params: { name } });
          expect(translateRef("en", refusalRef(error)!)).toBe(translateRef("en", { key, params: { name } }));
        }
      }
    }
  });

  it("ancien texte d'avant T73 (gabarit écrit en dur) : reconnu sous les trois écritures", () => {
    const former = (name: string) =>
      `Le média « ${name} » n'a pas pu être préparé à temps : publiez à nouveau dans quelques minutes. L'équipe Tevee est prévenue si le problème persiste.`;
    for (const space of SPACES) {
      const error = withSpaceBeforeSigns(former("\u0000"), space).replace("\u0000", "Vitrine");
      expect(refusalRef(error)).toEqual({ key: "publication.mediaPreparingTimeout", params: { name: "Vitrine" } });
    }
  });

  it("texte inconnu (voisin) : pas un refus connu", () => {
    for (const error of [
      SCREEN_NOT_READY.replace(/\s:/, ":"),
      SCREEN_NOT_READY.replace(/\s:/, "\t:"),
      SCREEN_NOT_READY.replace(/\s:/, " ;"),
      SCREEN_NOT_READY.toUpperCase(),
      PUBLISH_MEDIA_DELETING("Vitrine").replace(/\s:/, ":"),
      PUBLISH_MEDIA_DELETING("Vitrine").replace(/\s:/, "\u2009:"),
      PUBLISH_MEDIA_DELETING("").replace("«  »", "«»"),
    ]) {
      expect(refusalRef(error), JSON.stringify(error)).toBeNull();
      expect(readableRefusal(error)).toBeNull();
    }
  });
});

describe("publicationState : messages reconnus sous les trois écritures", () => {
  it("en attente d'un visuel en préparation", () => {
    for (const error of spaceVariants(PUBLISH_WAITING_MEDIA).all) {
      const state = publicationState(job("waiting", error, [{ key: "sent", label: "sent", status: "waiting" }]));
      expect(state.messageRef).toEqual({ key: "publication.waitingMedia" });
      expect(state.status).toBe("in_progress");
    }
    // Voisin : simple publication en cours.
    const near = publicationState(job("waiting", PUBLISH_WAITING_MEDIA.replace(/\s:/, ":"), [{ key: "sent", label: "sent", status: "waiting" }]));
    expect(near.messageRef).toEqual({ key: "publication.inProgress" });
  });

  it("arrêtée par l'équipe Tevee (client désactivé, texte écrit en dur) : « interrompue »", () => {
    for (const error of spaceVariants(PUBLISH_CLIENT_INACTIVE).all) {
      const state = publicationState(job("failed", error));
      expect(state.messageRef).toEqual({ key: "publication.interrupted" });
      expect(state.message).toBe(translate("fr", "publication.interrupted"));
    }
    expect(publicationState(job("failed", PUBLISH_CLIENT_INACTIVE.replace(/\s:/, ":"))).messageRef.key).not.toBe("publication.interrupted");
  });
});
