// État du formulaire « Changer mon mot de passe » (T67), partagé avec l'action
// serveur. Ne contient jamais un mot de passe saisi.
export type PasswordFormState =
  | { status: "idle" }
  | { status: "ok"; message: string }
  | { status: "error"; field: "current" | "new" | "confirm" | null; message: string };

export const PASSWORD_FORM_IDLE: PasswordFormState = { status: "idle" };
