// T59 : bouton d'une campagne envoyé sans JavaScript (ou avant que la page soit
// prête). Next renvoie alors la page avec la réponse déjà dans l'état du
// formulaire (`formState`) : le message doit y être. Même montage que la
// médiathèque (T58b) : vrai rendu serveur de React, actions marquées comme les vraies.
import type { ReactFormState } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server.edge";
import { expect, it, vi } from "vitest";
import { CampaignRowActions, RetryDeletion } from "./row-actions";

vi.mock("./actions", () => {
  const serverAction = (id: string) => {
    const marks = {
      $$FORM_ACTION: () => ({ name: `$ACTION_${id}`, method: "POST", encType: "multipart/form-data", data: new FormData() }),
      $$IS_SIGNATURE_EQUAL: (reference: string) => reference === id,
    };
    return Object.assign(async () => undefined, marks, { bind: () => Object.assign(async () => undefined, marks) });
  };
  return {
    mettreEnPause: serverAction("pause"),
    reprendre: serverAction("reprendre"),
    dupliquer: serverAction("dupliquer"),
    supprimer: serverAction("supprimer"),
  };
});

type Row = { paused: boolean; retry: boolean };
const actions = (row: Row) => <CampaignRowActions campaignId="c-1" name="Promo" espaceClientId="espace-a" {...row} />;

async function html(element: React.ReactElement, formState?: ReactFormState) {
  const stream = await renderToReadableStream(element, { formState });
  await stream.allReady;
  return new Response(stream).text();
}
/** Clé du formulaire dont le bouton porte ce nom. */
function keyOf(page: string, button: string) {
  const form = page.split("<form").find((part) => part.includes(`aria-label="${button}`))!;
  return /name="\$ACTION_KEY" value="([^"]+)"/.exec(form)![1]!;
}

const LIVE: Row = { paused: false, retry: false };
const PAUSED: Row = { paused: true, retry: false };

it.each<[string, string, string, Row, Row]>([
  ["« Pause » acceptée", "Pause", "pause", LIVE, PAUSED],
  ["« Reprendre » accepté", "Reprendre", "reprendre", PAUSED, LIVE],
  ["« Dupliquer »", "Dupliquer", "dupliquer", LIVE, LIVE],
  ["« Réessayer la mise à jour »", "Réessayer la mise à jour", "reprendre", { paused: false, retry: true }, LIVE],
])("%s sans JavaScript : la page renvoyée affiche la réponse", async (_case, button, action, before, after) => {
  const first = await html(actions(before));
  expect(first).not.toMatch(/role="(status|alert)"/);
  const key = keyOf(first, button);
  const state = (status: string) => [{ status, message: "Réponse du serveur." }, key, action, 0] as unknown as ReactFormState;
  expect(await html(actions(after), state("ok"))).toMatch(/role="status"[^>]*>Réponse du serveur\./);
  // Refus : la campagne n'a pas changé.
  expect(await html(actions(before), state("error"))).toMatch(/role="alert"[^>]*>Réponse du serveur\./);
});

it("« Réessayer la suppression » refusé sans JavaScript : la page renvoyée affiche le refus", async () => {
  const button = <RetryDeletion campaignId="c-1" name="Promo" espaceClientId="espace-a" />;
  const key = keyOf(await html(button), "Réessayer");
  const answer = [{ status: "error", message: "Demande refusée." }, key, "supprimer", 0] as unknown as ReactFormState;
  expect(await html(button, answer)).toMatch(/role="alert"[^>]*>Demande refusée\./);
});
