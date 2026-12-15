import type { ReactNode } from "react";
import { Logo } from "./logo";

/** Bouton principal (rose) et bouton secondaire des pages « introuvable » et « erreur » : 48 px de haut. */
const actionBase =
  "inline-flex min-h-12 items-center justify-center rounded-xl px-5 text-center text-lg font-bold text-prune-noir focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";
export const primaryAction = `${actionBase} bg-rose hover:bg-rose/90 aria-disabled:cursor-default aria-disabled:opacity-60`;
export const secondaryAction = `${actionBase} border-2 border-prune/30 hover:bg-creme`;

/**
 * Page pleine avec un seul message (T40) : logo, titre, phrase, boutons. Sans
 * menu ni nom de commerce. Utilisable côté serveur et dans le navigateur :
 * reçoit ses textes, n'importe aucun dictionnaire. `alert` : message annoncé
 * aux lecteurs d'écran dès qu'il apparaît (page d'erreur).
 */
export function MessagePage({
  heading,
  text,
  alert = false,
  children,
}: {
  heading: string;
  text: string;
  alert?: boolean;
  children: ReactNode;
}) {
  return (
    <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
        <Logo />
        <div role={alert ? "alert" : undefined} className="flex flex-col gap-2">
          <h1 className="text-3xl font-bold tracking-tight text-prune">{heading}</h1>
          <p className="text-prune/80">{text}</p>
        </div>
        <div className="flex flex-col gap-3">{children}</div>
      </div>
    </main>
  );
}
