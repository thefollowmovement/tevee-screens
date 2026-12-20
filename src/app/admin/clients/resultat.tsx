"use client";
// Message de résultat en haut de la fiche d'un client. Après « Oui, désactiver »
// (T78), il prend le focus : le bouton utilisé a disparu et le focus clavier
// retombait en haut de la page. Le message plutôt que « Réactiver » : il est
// visible, il est lu, et une touche Entrée de trop ne réactive rien.
import { useEffect, useRef, type ReactNode } from "react";

/** Une désactivation vient d'être envoyée depuis cette page. */
let awaited = false;

/** À appeler à l'envoi : le prochain message affiché prendra le focus. */
export function focusNextResult() {
  awaited = true;
}

/** Premier geste de la personne après le résultat : on ne déplace plus le focus. */
function release() {
  awaited = false;
  for (const type of GESTURES) window.removeEventListener(type, release, true);
}
const GESTURES = ["keydown", "pointerdown", "focusin"] as const;

export function ResultMessage({ role, className, children }: { role: "status" | "alert"; className: string; children: ReactNode }) {
  const ref = useRef<HTMLParagraphElement>(null);
  // À chaque affichage : après la redirection, Next peut recréer la page en deux
  // fois, et le message recréé doit reprendre le focus tant que rien n'a été
  // touché. Fenêtre encore ouverte : le navigateur refuse le focus, on attend.
  useEffect(() => {
    const message = ref.current;
    if (!awaited || !message || document.activeElement === message) return;
    for (const type of GESTURES) window.removeEventListener(type, release, true);
    message.focus();
    if (document.activeElement !== message) return;
    for (const type of GESTURES) window.addEventListener(type, release, true);
  });
  return (
    <p
      ref={ref}
      role={role}
      tabIndex={-1}
      className={`${className} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir`}
    >
      {children}
    </p>
  );
}
