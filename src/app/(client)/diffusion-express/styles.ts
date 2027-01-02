// Classes partagées de la page « Diffusion express » (T10b2a) : module simple,
// importable par la page (serveur) et par les composants du navigateur.
import type { ConfirmDialogLook } from "@/components/confirm-dialog";

const buttonBase =
  "inline-flex min-h-11 items-center justify-center rounded-lg px-4 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir disabled:opacity-60";
/** Bouton principal : fond rose, texte foncé. */
export const primaryButton = `${buttonBase} bg-rose text-prune-noir hover:bg-rose/90`;
export const secondaryButton = `${buttonBase} border border-prune/30 bg-white text-prune-noir hover:bg-creme`;
/** Fenêtre de confirmation (`ConfirmDialog`). */
export const confirmLook: ConfirmDialogLook = {
  width: "w-[min(28rem,calc(100vw-2rem))]",
  cancelButton: secondaryButton,
  confirmButton: primaryButton,
};
export const sectionClass = "flex min-w-0 flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white p-4";
export const inputClass =
  "min-h-11 rounded-lg border border-prune/30 bg-white px-3 text-prune-noir focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose aria-[invalid=true]:border-[#A11A10]";
export const choiceClass =
  "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-prune/20 bg-fond px-3 py-2 has-[:checked]:border-prune-noir has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-rose has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";
export const linkClass =
  "inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose";
