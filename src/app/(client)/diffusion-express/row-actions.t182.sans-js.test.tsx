// T182 : « Arrêter maintenant » rendu sans JavaScript (ou avant que la page
// soit prête) : vrai formulaire envoyable avec ses champs cachés et l'aide en
// texte ; la page renvoyée avec la réponse l'affiche. Même montage que T61.
import type { ReactFormState } from "react-dom/client";
import { renderToReadableStream } from "react-dom/server.edge";
import { expect, it, vi } from "vitest";
import type { Locale } from "@/i18n";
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

async function html(stopping: boolean, waitingReplacement: boolean, locale: Locale = "fr", formState?: ReactFormState) {
  const row = (
    <ExpressRowActions
      broadcastId="d-1"
      mediaName="Promo café"
      espaceClientId="espace-a"
      stopping={stopping}
      waitingReplacement={waitingReplacement}
      locale={locale}
    />
  );
  const stream = await renderToReadableStream(row, { formState });
  await stream.allReady;
  return (await new Response(stream).text()).replace(/&#x27;/g, "'");
}

const HELP = {
  fr: "L'écran reviendra au contenu habituel jusqu'au démarrage de la nouvelle diffusion.",
  en: "The screen will go back to its usual content until the new broadcast starts.",
};

it.each<[Locale, string, string]>([
  ["fr", "Arrêter maintenant", "Arrêter maintenant « Promo café »"],
  ["en", "Stop now", "Stop “Promo café” now"],
])("%s : formulaire envoyable, bouton, étiquette et aide dans la page", async (locale, text, label) => {
  const first = await html(true, true, locale);
  expect(first).toMatch(/<form[^>]*method="POST"/);
  expect(first).toContain('<input type="hidden" name="id" value="d-1"/>');
  expect(first).toContain('<input type="hidden" name="espaceClientId" value="espace-a"/>');
  const button = /<button[^>]*>[^<]*<\/button>/.exec(first)![0];
  expect(button).toContain('type="submit"');
  expect(button).toContain(`aria-label="${label}"`);
  expect(button).toContain(`>${text}</button>`);
  const describedBy = /aria-describedby="([^"]+)"/.exec(button)![1]!;
  expect(first).toContain(`id="${describedBy}"`);
  expect(first).toMatch(new RegExp(`id="${describedBy.replace(/[^\w-]/g, "\\$&")}"[^>]*>${HELP[locale]}</p>`));
  expect(first).not.toContain("<dialog");
  expect(first).not.toMatch(/Réessayer|Try stopping/);
  expect(first).not.toMatch(/role="(status|alert)"/);

  // Réponse renvoyée par le serveur après l'envoi sans JavaScript.
  const key = /name="\$ACTION_KEY" value="([^"]+)"/.exec(first)![1]!;
  const state = (status: string) => [{ status, message: "Réponse du serveur." }, key, "annuler", 0] as unknown as ReactFormState;
  expect(await html(true, true, locale, state("ok"))).toMatch(/role="status"[^>]*>Réponse du serveur\./);
  expect(await html(true, true, locale, state("error"))).toMatch(/role="alert"[^>]*>Réponse du serveur\./);
});

it("retrait en cours ou en échec : « Réessayer l'arrêt » sans aide ; en cours : « Arrêter » + confirmation", async () => {
  const retry = await html(true, false);
  expect(retry).toContain(">Réessayer l'arrêt</button>");
  expect(retry).not.toContain("aria-describedby");
  expect(retry).not.toContain(HELP.fr);
  const live = await html(false, true);
  expect(live).toContain(">Arrêter</button>");
  expect(live).toContain("<dialog");
  expect(live).not.toContain("maintenant");
  expect(live).not.toContain(HELP.fr);
});
