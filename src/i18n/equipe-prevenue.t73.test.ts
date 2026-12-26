// T73 : aucun texte du commerçant ne promet que l'équipe Tevee est prévenue,
// sauf ceux choisis d'après l'état réel des e-mails d'alerte. Les anciens
// textes, encore enregistrés dans des tâches en échec, restent reconnus et
// s'affichent avec le texte actuel.
import { describe, expect, it } from "vitest";
import { campaignSyncFailureMessage } from "@/server/campaigns/sync-messages";
import { EXPRESS_MESSAGES, expressSyncFailureMessage } from "@/server/express/rules";
import { publicationState, readableRefusal } from "@/server/publish/state";
import { translate, translateRef, type MessageKey } from ".";
import { en } from "./en";
import { fr } from "./fr";

const OLD = "L'équipe Tevee est prévenue si le problème persiste.";

it("seuls les textes liés à l'état des e-mails disent « prévenue » / « notified »", () => {
  const depending = ["publication.failed.confirmed", "publication.failed.downloaded", "publication.failed.sent", "screens.teamNotified"];
  for (const dictionary of [fr, en]) {
    const found = Object.entries(dictionary).filter(([, text]) => /prévenue|notified/i.test(JSON.stringify(text)));
    expect(found.map(([key]) => key).sort()).toEqual(depending);
  }
});

describe("ancien texte enregistré dans une tâche : le texte actuel s'affiche", () => {
  const cases: [string, MessageKey, (error: string, locale: "fr" | "en") => string][] = [
    [`La mise à jour de la campagne sur vos écrans n'a pas pu se faire. ${OLD}`, "campaignSync.failed", campaignSyncFailureMessage],
    [
      `Un design de la campagne n'a pas pu être préparé à temps : réessayez dans quelques minutes. ${OLD}`,
      "campaignSync.mediaPreparingTimeout",
      campaignSyncFailureMessage,
    ],
    // Repli volontairement différent : c'est bien l'ancien texte qui est reconnu.
    [
      `La diffusion express n'a pas pu être lancée sur vos écrans. ${OLD}`,
      "expressSync.failed",
      (error, locale) => expressSyncFailureMessage(error, EXPRESS_MESSAGES.cancelFailed, locale),
    ],
    [
      `L'arrêt de la diffusion express n'a pas pu se faire sur vos écrans. ${OLD}`,
      "expressSync.cancelFailed",
      (error, locale) => expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, locale),
    ],
    [
      `Votre visuel n'a pas pu être préparé à temps : lancez une nouvelle diffusion dans quelques minutes. ${OLD}`,
      "expressSync.mediaPreparingTimeout",
      (error, locale) => expressSyncFailureMessage(error, EXPRESS_MESSAGES.failed, locale),
    ],
  ];
  it.each(cases)("%s", (old, key, show) => {
    expect(show(old, "fr")).toBe(translateRef("fr", { key }));
    expect(show(old, "en")).toBe(translateRef("en", { key }));
  });

  it("publication : le nom du média est gardé", () => {
    const old = `Le média « Menu « midi ».mp4 » n'a pas pu être préparé à temps : publiez à nouveau dans quelques minutes. ${OLD}`;
    const params = { name: "Menu « midi ».mp4" };
    const now = translate("fr", "publication.mediaPreparingTimeout", params);
    const state = publicationState({ id: "j", status: "failed", steps: [], createdAt: new Date(), finishedAt: null, error: old });
    expect(state.message).toBe(now);
    expect(now).toContain("Si cela continue, contactez l'équipe Tevee.");
    expect(translateRef("en", state.messageRef)).toBe(translate("en", "publication.mediaPreparingTimeout", params));
    expect(readableRefusal(old)).toBe(now);
    expect(readableRefusal(now)).toBe(now);
  });
});
