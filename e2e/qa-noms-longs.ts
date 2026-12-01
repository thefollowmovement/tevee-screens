// QA T14o — noms très longs sans espace du client « QA Noms longs »
// (rempli par scripts/e2e-qa-telephone.ts, vérifié par
// e2e/qa-telephone-donnees.spec.ts et, côté équipe Tevee,
// e2e/admin-telephone.spec.ts). Longueurs = maximum accepté par les
// formulaires (commerce/restaurant/écran 100, média 120, campagne 80).
// Pas un fichier de test.

/** Mot sans espace de `length` caractères (préfixe lisible pour les assertions). */
export function longWord(prefix: string, length: number): string {
  return (prefix + "Brasseriedugrandcafedelagarepartdieu".repeat(10)).slice(0, length);
}

export const QA_LONG = {
  client: longWord("QANomslongs", 100),
  restaurantA: longWord("RestoA", 100),
  restaurantB: longWord("RestoB", 100),
  screenA: longWord("EcranA", 100),
  screenB: longWord("EcranB", 100),
  /** Écran détecté pas encore attribué (pages de l'équipe Tevee, T14r). */
  screenNew: longWord("EcranNouveau", 100),
  mediaA: longWord("MediaA", 120),
  mediaB: longWord("MediaB", 120),
  mediaC: longWord("MediaC", 120),
  campaignLive: longWord("CampagneLive", 80),
  campaignLive2: longWord("CampagneMidi", 80),
  campaignNext: longWord("CampagneNext", 80),
  campaignEnded: longWord("CampagneFin", 80),
} as const;
