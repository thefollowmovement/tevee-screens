// Erreur écrite par le client Xibo d'aujourd'hui (T141, partagée par T189).
//
// RÉSERVÉ AUX TESTS. Sert à mettre, à côté d'un ancien texte déjà en base
// (espace ordinaire avant « : »), le même message tel que le vrai code
// (`XiboHttp`) l'écrit aujourd'hui, au lieu de l'écrire à la main.
// Copiée (pas importée) dans deux tests de src/app : la règle d'import de
// src/app (src/architecture/import-boundaries.ts, eslint.config.mjs) refuse
// tout fichier de test, src/test-utils compris.
import { XiboHttp, type XiboMethod } from "@/server/xibo/http";

/**
 * Erreur écrite par le client Xibo d'aujourd'hui pour cette réponse : vrai
 * code (`XiboHttp`), fausse fonction `fetch` (aucun réseau).
 */
export async function currentXiboError(
  method: XiboMethod,
  route: string,
  answer: { status: number; body: unknown },
  retries = 0,
): Promise<Error> {
  const http = new XiboHttp({
    url: "http://localhost:4010",
    clientId: "exemple",
    clientSecret: "valeur-factice-des-tests",
    retries,
    retryBaseDelayMs: 0,
    fetch: async (input) =>
      String(input).endsWith("/authorize/access_token")
        ? Response.json({ access_token: "jeton-factice", expires_in: 3600 })
        : Response.json(answer.body, { status: answer.status }),
  });
  return http.request(method, route, { path: { displayId: 1 } }).then(
    () => new Error(`${method} ${route}\u00a0: aucune erreur`),
    (error: unknown) => error as Error,
  );
}
