// Dictionnaire français : LA RÉFÉRENCE (T16a). Toute clé ajoutée ici doit
// aussi être ajoutée dans `en.ts` (sinon erreur de typecheck), avec les mêmes
// paramètres `{nom}` (vérifié par `src/i18n/dictionaries.test.ts`).
//
// Règles : vocabulaire simple, aucun mot de Xibo côté commerçant ; les noms
// saisis par les utilisateurs (écrans, restaurants…) ne passent jamais par ici.
// Pluriels : deux clés `….one` / `….other` (voir `translatePlural`).
export const fr = {
  // --- Titres d'onglet -------------------------------------------------------
  "meta.login": "Connexion — Tevee Screens",
  "meta.settings": "Réglages — Tevee Screens",

  // --- Choix de la langue ----------------------------------------------------
  "language.legend": "Langue",
  "language.settingsHelp": "Langue de l'interface, pour votre compte seulement.",

  // --- Connexion -------------------------------------------------------------
  "login.heading": "Connexion",
  "login.intro": "Gérez les écrans de votre commerce.",
  "login.email": "E-mail",
  "login.password": "Mot de passe",
  "login.submit": "Se connecter",
  "login.submitting": "Connexion…",

  // --- Menus et coquille des espaces ----------------------------------------
  "nav.mainMenu": "Menu principal",
  "nav.client.screens": "Mes écrans",
  "nav.client.express": "Diffusion express",
  "nav.client.campaigns": "Campagnes",
  "nav.client.planning": "Planning",
  "nav.client.media": "Médiathèque",
  "nav.admin.overview": "Vue d'ensemble",
  "nav.admin.clients": "Clients",
  "nav.admin.drifts": "Écarts avec Xibo",
  "nav.admin.log": "Journal",
  "shell.teveeTeam": "Équipe Tevee",
  "shell.signOut": "Se déconnecter",
  "banner.label": "Espace client ouvert",
  "banner.text": "Vous êtes dans l'espace de {client}",
  "banner.leave": "Quitter",

  // --- Réglages --------------------------------------------------------------
  "settings.breadcrumb": "Fil d'Ariane",
  "settings.backToScreens": "← Mes écrans",
  "settings.titleSeveral": "Mes restaurants",
  "settings.titleSingle": "Heure de fermeture de votre commerce",
  "settings.help":
    "L'heure de fermeture est utilisée pour la diffusion express « Jusqu'à la fermeture » : la promo s'arrête toute seule à cette heure (heure de Paris). Une heure avant 06:00 veut dire dans la nuit, après minuit (ex. 01:30 = dans la nuit, après minuit) ; 06:00 veut dire le lendemain matin. Laissez vide si vous ne savez pas encore. Cochez « Ouvert 24 h/24 » si vous ne fermez jamais.",
  "settings.nothing": "Rien à régler pour l'instant.",
  "settings.screenCount.one": "{count} écran",
  "settings.screenCount.other": "{count} écrans",
  "settings.openAllDay": "Ouvert 24 h/24",
  "settings.closingNotSet": "Heure de fermeture pas encore indiquée",
  "settings.closesAt": "Ferme à {time}",
  "settings.closesAtAfterMidnight": "Ferme à {time} (dans la nuit, après minuit)",
  "settings.closesAtNextMorning": "Ferme à {time} (le lendemain matin)",
  "settings.restaurantFormLabel": "Réglages de {name}",
  "settings.closingTimeSection": "Heure de fermeture",
  "settings.saved.openAllDay": "Enregistré : ouvert 24 h/24.",
  "settings.saved.cleared": "Enregistré : heure de fermeture effacée.",
  "settings.saved.closesAt": "Enregistré : fermeture à {time}.",

  // --- Formulaire d'un restaurant (heure de fermeture) ----------------------
  "restaurantForm.name": "Nom",
  "restaurantForm.closingTime": "Heure de fermeture",
  "restaurantForm.openAllDay": "Ouvert 24 h/24",
  "restaurantForm.save": "Enregistrer",
  "restaurantForm.saving": "Enregistrement…",
  "restaurantForm.clearTime": "Effacer l'heure",

  // --- Messages d'erreur du serveur (par code) ------------------------------
  "error.generic": "Impossible d'enregistrer. Vérifiez votre saisie puis réessayez.",
  "error.accessDenied": "Vous n'avez pas accès à cette action.",
  "error.otherTab": "Vous avez changé d'espace dans un autre onglet. Rechargez la page.",
  "error.itemNotFound": "Élément introuvable. Rechargez la page.",
  "error.login.invalid": "E-mail ou mot de passe incorrect.",
  "error.login.tooManyAttempts.one": "Trop de tentatives. Réessayez dans {count} minute.",
  "error.login.tooManyAttempts.other": "Trop de tentatives. Réessayez dans {count} minutes.",
  "error.login.tooManyAttemptsLater": "Trop de tentatives, réessayez plus tard.",
  "error.language.invalid": "Langue inconnue.",
  "error.restaurant.nameLength": "Le nom du restaurant doit faire entre 1 et {max} caractères.",
  "error.restaurant.nameInvalidCharacters": "Le nom du restaurant contient des caractères invalides.",
  "error.restaurant.nameTaken": "Un restaurant de ce nom existe déjà.",
  "error.restaurant.closingTimeInvalid": "Indiquez une heure au format HH:MM (ex. 22:30).",
  "error.restaurant.openAllDayInvalid": "Réglage « Ouvert 24 h/24 » invalide.",
} as const;
