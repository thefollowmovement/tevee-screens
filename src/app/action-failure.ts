// Panne imprévue dans une action serveur (T83b). Next écrit au journal
// l'erreur qui sort d'une action, et celle de la base contient la requête et
// ses valeurs (e-mail, nom…). Chaque action lève donc celle-ci à la place :
// « <action> impossible : <étiquette sûre> ». La personne voit la même page
// d'erreur. Une nouvelle action s'ajoute à actions-panne.t83b.test.ts.
import "server-only";
import { safeFailure } from "@/server/auth/safe-log";
import { navigationIn } from "./navigation-error";

/** Erreur à lever : la navigation de Next telle quelle (redirection…), sinon l'erreur sans donnée. */
export function actionFailure(action: string, error: unknown): unknown {
  return navigationIn(error) ?? safeFailure(action, error);
}
