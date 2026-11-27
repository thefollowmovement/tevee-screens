// Dictionnaire anglais (T16a). Le type impose EXACTEMENT les clés du
// dictionnaire français : une clé oubliée ou en trop = erreur de typecheck.
// Écrit pour un lecteur anglais (pas mot à mot), même vocabulaire simple,
// aucun mot de Xibo côté commerçant. Heures : format anglais usuel (6:00 PM),
// toujours heure de Paris.
import type { fr } from "./fr";

export type Dictionary = { readonly [K in keyof typeof fr]: string };

export const en: Dictionary = {
  // --- Tab titles ------------------------------------------------------------
  "meta.login": "Sign in — Tevee Screens",
  "meta.settings": "Settings — Tevee Screens",

  // --- Language choice -------------------------------------------------------
  "language.legend": "Language",
  "language.settingsHelp": "Interface language, for your account only.",

  // --- Sign in ---------------------------------------------------------------
  "login.heading": "Sign in",
  "login.intro": "Manage the screens of your business.",
  "login.email": "Email",
  "login.password": "Password",
  "login.submit": "Sign in",
  "login.submitting": "Signing in…",

  // --- Menus and space shell -------------------------------------------------
  "nav.mainMenu": "Main menu",
  "nav.client.screens": "My screens",
  "nav.client.express": "Express broadcast",
  "nav.client.campaigns": "Campaigns",
  "nav.client.planning": "Schedule",
  "nav.client.media": "Media library",
  "nav.admin.overview": "Overview",
  "nav.admin.clients": "Clients",
  "nav.admin.drifts": "Differences with Xibo",
  "nav.admin.log": "Activity log",
  "shell.teveeTeam": "Tevee team",
  "shell.signOut": "Sign out",
  "banner.label": "Client space open",
  "banner.text": "You are in the space of {client}",
  "banner.leave": "Leave",

  // --- Settings --------------------------------------------------------------
  "settings.breadcrumb": "Breadcrumb",
  "settings.backToScreens": "← My screens",
  "settings.titleSeveral": "My restaurants",
  "settings.titleSingle": "Closing time of your business",
  "settings.help":
    "The closing time is used by the “Until closing” express broadcast: the promotion stops by itself at that time (Paris time). A time before 6:00 AM means during the night, after midnight (e.g. 1:30 AM = during the night, after midnight); 6:00 AM means the next morning. Leave it empty if you don't know yet. Tick “Open 24/7” if you never close.",
  "settings.nothing": "Nothing to set up for now.",
  "settings.screenCount.one": "{count} screen",
  "settings.screenCount.other": "{count} screens",
  "settings.openAllDay": "Open 24/7",
  "settings.closingNotSet": "Closing time not set yet",
  "settings.closesAt": "Closes at {time}",
  "settings.closesAtAfterMidnight": "Closes at {time} (during the night, after midnight)",
  "settings.closesAtNextMorning": "Closes at {time} (the next morning)",
  "settings.restaurantFormLabel": "Settings for {name}",
  "settings.closingTimeSection": "Closing time",
  "settings.saved.openAllDay": "Saved: open 24/7.",
  "settings.saved.cleared": "Saved: closing time cleared.",
  "settings.saved.closesAt": "Saved: closes at {time}.",

  // --- Restaurant form (closing time) ----------------------------------------
  "restaurantForm.name": "Name",
  "restaurantForm.closingTime": "Closing time",
  "restaurantForm.openAllDay": "Open 24/7",
  "restaurantForm.save": "Save",
  "restaurantForm.saving": "Saving…",
  "restaurantForm.clearTime": "Clear time",

  // --- Server error messages (by code) ---------------------------------------
  "error.generic": "Could not save. Check what you entered and try again.",
  "error.accessDenied": "You don't have access to this action.",
  "error.otherTab": "You switched to another space in another tab. Reload the page.",
  "error.itemNotFound": "Item not found. Reload the page.",
  "error.login.invalid": "Incorrect email or password.",
  "error.login.tooManyAttempts.one": "Too many attempts. Try again in {count} minute.",
  "error.login.tooManyAttempts.other": "Too many attempts. Try again in {count} minutes.",
  "error.login.tooManyAttemptsLater": "Too many attempts, please try again later.",
  "error.language.invalid": "Unknown language.",
  "error.restaurant.nameLength": "The restaurant name must be between 1 and {max} characters long.",
  "error.restaurant.nameInvalidCharacters": "The restaurant name contains characters that are not allowed.",
  "error.restaurant.nameTaken": "A restaurant with this name already exists.",
  "error.restaurant.closingTimeInvalid": "Enter a time in the HH:MM format (e.g. 22:30).",
  "error.restaurant.openAllDayInvalid": "Invalid “Open 24/7” setting.",
};
