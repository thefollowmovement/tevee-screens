// Fin d'un double clic ignorée (T52, T55) : fenêtre de confirmation commune
// (./confirm-dialog.tsx) et barre de « Modifier l'écran ». Module pur, sans réseau.

/** Second clic (ou suivant) d'une série, où qu'il tombe : sans effet. */
function blockRepeatedClick(event: MouseEvent) {
  if (event.detail <= 1) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** Premier appui d'une nouvelle série : un vrai clic, plus rien à ignorer. */
function stopBlocking(event: MouseEvent) {
  if (event.detail > 1) return;
  window.removeEventListener("click", blockRepeatedClick, true);
  window.removeEventListener("mousedown", stopBlocking, true);
}

/**
 * Ignore la fin d'un double clic dont le premier clic ouvre ou ferme la
 * fenêtre (ou la question de la barre de « Modifier l'écran ») : le second
 * tomberait sur un autre bouton, apparu ou découvert au même endroit.
 * `detail` = rang du clic dans la série, compté par le navigateur ; 0 au
 * clavier, où il n'y a rien à ignorer.
 */
export function ignoreRestOfDoubleClick(event: { detail: number }) {
  if (event.detail === 0) return;
  window.addEventListener("click", blockRepeatedClick, true);
  window.addEventListener("mousedown", stopBlocking, true);
}

/**
 * Double sûreté des boutons : seul un premier clic (ou le clavier) agit, même
 * si la série a commencé ailleurs, sur un bouton qui n'ignore pas la suite
 * (« Ajouter » dans la liste, puis « Publier » arrivé sous le doigt). Un clic
 * de rang 2 ou plus n'envoie pas le formulaire ; renvoie `true` s'il faut agir.
 */
export function acceptFirstClickOnly(event: { detail: number; preventDefault: () => void }): boolean {
  if (event.detail > 1) {
    event.preventDefault();
    return false;
  }
  ignoreRestOfDoubleClick(event);
  return true;
}
