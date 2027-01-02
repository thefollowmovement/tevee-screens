// Classes communes des pages de l'équipe Tevee (couleurs Tevee, zones
// cliquables d'au moins 44 px, contour visible au clavier).
import type { ConfirmDialogLook } from "@/components/confirm-dialog";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";
export const darkButton = `inline-flex min-h-12 items-center justify-center rounded-xl bg-prune-noir px-5 font-bold text-creme hover:bg-prune disabled:opacity-60 ${focus}`;
export const roseButton = `inline-flex min-h-11 items-center justify-center rounded-xl bg-rose px-5 font-bold text-prune-noir hover:bg-rose/90 disabled:opacity-60 ${focus}`;
export const outlineButton = `inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir bg-white px-5 font-semibold text-prune-noir hover:bg-creme disabled:opacity-60 ${focus}`;
/** Fenêtre de confirmation de l'équipe Tevee (`ConfirmDialog`). */
export const confirmLook: ConfirmDialogLook = {
  width: "w-[min(30rem,calc(100vw-2rem))]",
  cancelButton: outlineButton,
  confirmButton: roseButton,
};
export const field =
  "min-h-11 rounded-xl border border-prune/25 bg-white px-3 text-base font-normal text-prune-noir focus-visible:outline-2 focus-visible:outline-prune-noir";
export const card = "rounded-2xl border border-prune/10 bg-white p-5 shadow-sm";
export const notice = "rounded-xl bg-creme px-4 py-3 font-medium text-prune";
