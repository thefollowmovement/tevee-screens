// T58b : bouton d'une carte envoyé sans JavaScript (ou avant que la page soit
// prête). Next renvoie alors la page avec la réponse déjà dans l'état du
// formulaire (`formState`) : le message doit y être. Vrai rendu serveur de
// React ; les actions portent les mêmes marques que les vraies actions serveur.
import type { ReactFormState } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server.edge";
import { expect, it, vi } from "vitest";
import { MediaActions } from "./media-actions";

vi.mock("./actions", () => {
  const serverAction = (id: string) => {
    const marks = {
      $$FORM_ACTION: () => ({ name: `$ACTION_${id}`, method: "POST", encType: "multipart/form-data", data: new FormData() }),
      $$IS_SIGNATURE_EQUAL: (reference: string) => reference === id,
    };
    return Object.assign(async () => undefined, marks, { bind: () => Object.assign(async () => undefined, marks) });
  };
  return { supprimerMedia: serverAction("supprimer"), reessayerEnvoi: serverAction("envoyer") };
});

async function html(buttons: { retryUpload: string | null; retryDelete: boolean }, formState?: ReactFormState) {
  const card = <MediaActions mediaId="m-cafe" name="Café" clientId="espace-a" canDelete={false} {...buttons} />;
  const stream = await renderToReadableStream(card, { formState });
  await stream.allReady;
  return new Response(stream).text();
}

it.each([
  ["« Réessayer la suppression »", "supprimer", { retryUpload: null, retryDelete: true }],
  ["« Réessayer » (l'envoi)", "envoyer", { retryUpload: "Réessayer", retryDelete: false }],
])("%s refusé sans JavaScript : la page renvoyée affiche le refus", async (_button, action, buttons) => {
  const before = await html(buttons);
  expect(before).not.toContain('role="alert"');
  const key = /name="\$ACTION_KEY" value="([^"]+)"/.exec(before)![1]!;
  const answer = { status: "error", message: "Demande refusée.", places: ["Vitrine"] };
  const after = await html(buttons, [answer, key, action, 0] as unknown as ReactFormState);
  expect(after).toMatch(/role="alert".*Demande refusée\..*Vitrine/);
});
