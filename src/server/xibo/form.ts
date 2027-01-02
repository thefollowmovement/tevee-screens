// Encodage des paramètres au format attendu par Xibo (formulaire PHP) :
// - tableaux en `nom[]=a&nom[]=b` ;
// - objets en `nom[clé]=valeur` (ex. `widgets[12]=1` pour l'ordre d'une playlist) ;
// - booléens en 1 / 0 ; `undefined` = paramètre non envoyé ; `null` = valeur vide.

export type XiboScalar = string | number | boolean;
export type XiboParamValue =
  | XiboScalar
  | null
  | undefined
  | readonly XiboScalar[]
  | Readonly<Record<string | number, XiboScalar>>;
export type XiboParams = Record<string, XiboParamValue>;

function scalar(value: XiboScalar | null): string {
  if (value === null) return "";
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}

/** Liste des paires (nom encodé, valeur) dans l'ordre. */
export function flattenParams(params: XiboParams): [string, string][] {
  const paires: [string, string][] = [];
  for (const [nom, valeur] of Object.entries(params)) {
    if (valeur === undefined) continue;
    if (Array.isArray(valeur)) {
      for (const element of valeur as readonly XiboScalar[]) paires.push([`${nom}[]`, scalar(element)]);
    } else if (valeur !== null && typeof valeur === "object") {
      for (const [cle, element] of Object.entries(valeur)) paires.push([`${nom}[${cle}]`, scalar(element)]);
    } else {
      paires.push([nom, scalar(valeur as XiboScalar | null)]);
    }
  }
  return paires;
}

export function toSearchParams(params: XiboParams): URLSearchParams {
  return new URLSearchParams(flattenParams(params));
}

/** Noms « de base » des paramètres réellement envoyés (sans `[]` ni `[clé]`). */
export function paramNames(params: XiboParams): string[] {
  return Object.entries(params)
    .filter(([, valeur]) => valeur !== undefined)
    .map(([nom]) => nom);
}
