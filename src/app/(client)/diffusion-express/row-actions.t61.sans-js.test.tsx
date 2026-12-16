// T61 : arrêt d'une diffusion envoyé sans JavaScript (ou avant que la page soit
// prête). Next renvoie la page avec la réponse déjà dans l'état du formulaire :
// le message doit y être. Même montage que les campagnes (T59).
import type { ReactFormState } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server.edge";
import { expect, it, vi } from "vitest";
import { ExpressRowActions } from "./row-actions";

vi.mock("./actions", () => {
  const marks = {
    $$FORM_ACTION: () => ({ name: "$ACTION_annuler", method: "POST", encType: "multipart/form-data", data: new FormData() }),
    $$IS_SIGNATURE_EQUAL: (reference: string) => reference === "annuler",
  };
  return {
    annulerDiffusion: Object.assign(async () => undefined, marks, { bind: () => Object.assign(async () => undefined, marks) }),
  };
});

async function html(stopping: boolean, formState?: ReactFormState) {
  const row = <ExpressRowActions broadcastId="d-1" mediaName="Promo café" espaceClientId="espace-a" stopping={stopping} />;
  const stream = await renderToReadableStream(row, { formState });
  await stream.allReady;
  return new Response(stream).text();
}

it.each<[string, boolean]>([
  ["« Arrêter »", false],
  ["« Réessayer l'arrêt »", true],
])("%s sans JavaScript : la page renvoyée affiche la réponse", async (_case, stopping) => {
  const first = await html(stopping);
  expect(first).not.toMatch(/role="(status|alert)"/);
  const key = /name="\$ACTION_KEY" value="([^"]+)"/.exec(first)![1]!;
  const state = (status: string) => [{ status, message: "Réponse du serveur." }, key, "annuler", 0] as unknown as ReactFormState;
  // Acceptée : la diffusion est ensuite « Arrêt en cours ».
  expect(await html(true, state("ok"))).toMatch(/role="status"[^>]*>Réponse du serveur\./);
  expect(await html(stopping, state("error"))).toMatch(/role="alert"[^>]*>Réponse du serveur\./);
});
