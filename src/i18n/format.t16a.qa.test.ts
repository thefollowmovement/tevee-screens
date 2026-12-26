// T16a — QA : formats de date, d'heure et de nombre dans les deux langues, aux
// cas limites (changements d'heure 2026 et 2027, minuit, midi, fin d'année,
// heure « murale » hors format), et dictionnaires (aucun texte français dans
// l'anglais, textes français identiques à ceux d'avant T16a).
import { describe, expect, it } from "vitest";
import { en } from "./en";
import { formatDate, formatDateTime, formatNumber, formatTime, formatWallTime } from "./format";
import { fr } from "./fr";
import { DICTIONARIES, translate, translatePlural, type MessageKey } from "./index";

const NBSP = " ";
const utc = (iso: string) => new Date(iso);

describe("formatDateTime : heure de Paris dans les deux langues", () => {
  it.each([
    // Passage à l'heure d'été 2026 : 02:00 → 03:00 (01:00 UTC).
    ["2026-03-29T00:59:00Z", "29 mars 2026, 01:59", `Mar 29, 2026, 1:59${NBSP}AM`],
    ["2026-03-29T01:00:00Z", "29 mars 2026, 03:00", `Mar 29, 2026, 3:00${NBSP}AM`],
    // Retour à l'heure d'hiver 2026 : 03:00 → 02:00 (01:00 UTC) ; 02:30 vu deux fois.
    ["2026-10-25T00:30:00Z", "25 oct. 2026, 02:30", `Oct 25, 2026, 2:30${NBSP}AM`],
    ["2026-10-25T01:30:00Z", "25 oct. 2026, 02:30", `Oct 25, 2026, 2:30${NBSP}AM`],
    ["2026-10-25T02:00:00Z", "25 oct. 2026, 03:00", `Oct 25, 2026, 3:00${NBSP}AM`],
    // 2027 : 28 mars et 31 octobre.
    ["2027-03-28T00:59:00Z", "28 mars 2027, 01:59", `Mar 28, 2027, 1:59${NBSP}AM`],
    ["2027-03-28T01:00:00Z", "28 mars 2027, 03:00", `Mar 28, 2027, 3:00${NBSP}AM`],
    ["2027-10-31T00:59:00Z", "31 oct. 2027, 02:59", `Oct 31, 2027, 2:59${NBSP}AM`],
    ["2027-10-31T01:00:00Z", "31 oct. 2027, 02:00", `Oct 31, 2027, 2:00${NBSP}AM`],
    // Minuit et midi à Paris (hiver : UTC+1) ; jour de Paris, pas celui d'UTC.
    ["2026-11-26T23:00:00Z", "27 nov. 2026, 00:00", `Nov 27, 2026, 12:00${NBSP}AM`],
    ["2026-11-27T11:00:00Z", "27 nov. 2026, 12:00", `Nov 27, 2026, 12:00${NBSP}PM`],
    ["2026-11-27T10:59:00Z", "27 nov. 2026, 11:59", `Nov 27, 2026, 11:59${NBSP}AM`],
    ["2026-11-27T22:59:00Z", "27 nov. 2026, 23:59", `Nov 27, 2026, 11:59${NBSP}PM`],
    // Exemple du ticket.
    ["2026-11-27T17:00:00Z", "27 nov. 2026, 18:00", `Nov 27, 2026, 6:00${NBSP}PM`],
    // Réveillon : 31 déc. 23:30 UTC = 1er janv. 00:30 à Paris.
    ["2026-12-31T23:30:00Z", "1 janv. 2027, 00:30", `Jan 1, 2027, 12:30${NBSP}AM`],
    // Été : minuit à Paris = 22:00 UTC la veille.
    ["2026-07-13T22:00:00Z", "14 juil. 2026, 00:00", `Jul 14, 2026, 12:00${NBSP}AM`],
  ])("%s → « %s » / « %s »", (iso, expectedFr, expectedEn) => {
    expect(formatDateTime("fr", utc(iso))).toBe(expectedFr);
    expect(formatDateTime("en", utc(iso))).toBe(expectedEn);
  });

  it("aucune espace fine (U+202F) ni espace simple avant AM/PM : pas de retour à la ligne", () => {
    for (let h = 0; h < 24; h++) {
      const d = new Date(Date.UTC(2026, 10, 27, h, 5));
      for (const text of [formatDateTime("en", d), formatTime("en", d)]) {
        expect(text).not.toContain(" ");
        expect(text).toMatch(new RegExp(`\\d${NBSP}(AM|PM)$`));
      }
      // Français : 24 h, jamais AM/PM.
      expect(formatTime("fr", d)).toMatch(/^\d{2}:\d{2}$/);
    }
  });

  it("formatTime : minuit / midi / 13:05 à Paris", () => {
    expect(formatTime("en", utc("2026-11-26T23:00:00Z"))).toBe(`12:00${NBSP}AM`);
    expect(formatTime("en", utc("2026-11-27T11:00:00Z"))).toBe(`12:00${NBSP}PM`);
    expect(formatTime("en", utc("2026-11-27T12:05:00Z"))).toBe(`1:05${NBSP}PM`);
    expect(formatTime("fr", utc("2026-11-26T23:00:00Z"))).toBe("00:00");
    expect(formatTime("fr", utc("2026-11-27T12:05:00Z"))).toBe("13:05");
  });

  it("formatDate : jour de Paris à minuit pile, et à chaque changement d'heure", () => {
    expect(formatDate("fr", utc("2026-03-28T23:00:00Z"))).toBe("29 mars 2026");
    expect(formatDate("en", utc("2026-03-28T23:00:00Z"))).toBe("Mar 29, 2026");
    // 25 oct. 2026 à 22:59 UTC = 23:59 Paris (heure d'hiver) : encore le 25.
    expect(formatDate("fr", utc("2026-10-25T22:59:00Z"))).toBe("25 oct. 2026");
    expect(formatDate("en", utc("2026-10-25T23:00:00Z"))).toBe("Oct 26, 2026");
    expect(formatDate("en", utc("2026-12-31T23:00:00Z"))).toBe("Jan 1, 2027");
  });

  it("valeurs qui ne sont pas des dates → texte vide, jamais « Invalid Date »", () => {
    for (const bad of [new Date(Number.NaN), new Date("2026-02-30T25:00:00Z"), "2026-11-27" as unknown as Date, null as unknown as Date]) {
      expect(formatDateTime("en", bad)).toBe("");
      expect(formatDate("fr", bad)).toBe("");
      expect(formatTime("en", bad)).toBe("");
    }
  });

  it("indépendant du fuseau du serveur (TZ du processus)", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      expect(formatDateTime("en", utc("2026-11-27T17:00:00Z"))).toBe(`Nov 27, 2026, 6:00${NBSP}PM`);
      process.env.TZ = "Asia/Tokyo";
      expect(formatDateTime("fr", utc("2026-03-29T01:00:00Z"))).toBe("29 mars 2026, 03:00");
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });
});

describe("formatWallTime : heure de fermeture (déjà à Paris)", () => {
  it.each([
    ["00:00", "00:00", `12:00${NBSP}AM`],
    ["00:30", "00:30", `12:30${NBSP}AM`],
    ["01:30", "01:30", `1:30${NBSP}AM`],
    ["02:30", "02:30", `2:30${NBSP}AM`], // heure qui n'existe pas le 29 mars : rendu tel quel, sans fuseau
    ["06:00", "06:00", `6:00${NBSP}AM`],
    ["11:59", "11:59", `11:59${NBSP}AM`],
    ["12:00", "12:00", `12:00${NBSP}PM`],
    ["12:01", "12:01", `12:01${NBSP}PM`],
    ["23:59", "23:59", `11:59${NBSP}PM`],
  ])("%s → %s / %s", (wall, expectedFr, expectedEn) => {
    expect(formatWallTime("fr", wall)).toBe(expectedFr);
    expect(formatWallTime("en", wall)).toBe(expectedEn);
  });

  it.each([["24:00"], ["1:30"], [" 01:30"], ["01:30 "], ["01:60"], [""], ["01h30"], ["<b>01:30</b>"]])(
    "%j : pas une heure HH:MM → rendu tel quel (jamais transformé en autre heure)",
    (wall) => {
      expect(formatWallTime("en", wall)).toBe(wall);
      expect(formatWallTime("fr", wall)).toBe(wall);
    },
  );
});

describe("formatNumber : milliers et décimales", () => {
  it.each([
    [0, "0", "0"],
    [999, "999", "999"],
    [1000, "1 000", "1,000"],
    [1234.5, "1 234,5", "1,234.5"],
    [1234567, "1 234 567", "1,234,567"],
    [-2500, "-2 500", "-2,500"],
  ])("%d → %j / %j", (value, expectedFr, expectedEn) => {
    expect(formatNumber("fr", value)).toBe(expectedFr);
    expect(formatNumber("en", value)).toBe(expectedEn);
  });
});

describe("dictionnaires : cas limites", () => {
  const keys = Object.keys(fr) as MessageKey[];

  it("anglais : aucune lettre accentuée française, aucun guillemet « »", () => {
    for (const key of keys) {
      expect(en[key], key).not.toMatch(/[àâçéèêëîïôûùüÿœæ«»]/i);
    }
  });

  it("anglais : aucun mot français courant (traduction oubliée)", () => {
    const frenchWords = /\b(le|la|les|des|du|de|votre|vos|écran|écrans|restaurant de|fermeture|réglages|connexion|mot de passe|enregistr\w*|heure|quitter|langue|vous|est|pas|une|un)\b/i;
    for (const key of keys) {
      expect(en[key], `${key} : « ${en[key]} »`).not.toMatch(frenchWords);
    }
  });

  it("textes identiques dans les deux langues : seulement des noms propres ou des mots communs", () => {
    const same = keys.filter((k) => fr[k] === en[k]);
    expect(same.sort()).toEqual(["nav.admin.clients"]);
  });

  it("aucun texte vide ni d'espace en trop au début ou à la fin, dans les deux langues", () => {
    for (const dictionary of [fr, en]) {
      for (const key of keys) {
        expect(dictionary[key].trim(), key).toBe(dictionary[key]);
        expect(dictionary[key].length, key).toBeGreaterThan(0);
      }
    }
  });

  it("valeur de paramètre contenant un autre paramètre ou du HTML : insérée telle quelle", () => {
    expect(translate("en", "settings.restaurantFormLabel", { name: "{name} <b>x</b>" })).toBe("Settings for {name} <b>x</b>");
    expect(translate("fr", "banner.text", { client: "$& $1 {client}" })).toBe("Vous êtes dans l'espace de $& $1 {client}");
  });

  it("pluriels : 0, 1, 2 dans les deux langues (0 écran / 0 screens)", () => {
    expect(translatePlural("fr", "settings.screenCount", 0)).toBe("0 écran");
    expect(translatePlural("fr", "settings.screenCount", 1)).toBe("1 écran");
    expect(translatePlural("fr", "settings.screenCount", 2)).toBe("2 écrans");
    expect(translatePlural("en", "settings.screenCount", 0)).toBe("0 screens");
    expect(translatePlural("en", "settings.screenCount", 1)).toBe("1 screen");
    expect(translatePlural("en", "settings.screenCount", 2)).toBe("2 screens");
    expect(translatePlural("en", "error.login.tooManyAttempts", 1)).toBe("Too many attempts. Try again in 1 minute.");
    expect(translatePlural("en", "error.login.tooManyAttempts", 15)).toBe("Too many attempts. Try again in 15 minutes.");
  });

  it("DICTIONARIES pointe bien sur les deux dictionnaires", () => {
    expect(DICTIONARIES.fr).toBe(fr);
    expect(DICTIONARIES.en).toBe(en);
  });
});

describe("français par défaut : textes identiques à ceux d'avant T16a (deux refus réécrits en T39)", () => {
  // Textes écrits en dur dans le code de `develop` avant T16a (f108ac4).
  it.each<[MessageKey, string]>([
    ["meta.login", "Connexion — Tevee Screens"],
    ["meta.settings", "Réglages — Tevee Screens"],
    ["login.heading", "Connexion"],
    ["login.intro", "Gérez les écrans de votre commerce."],
    ["login.email", "E-mail"],
    ["login.password", "Mot de passe"],
    ["login.submit", "Se connecter"],
    ["login.submitting", "Connexion…"],
    ["nav.mainMenu", "Menu principal"],
    ["nav.client.screens", "Mes écrans"],
    ["nav.client.express", "Diffusion express"],
    ["nav.client.campaigns", "Campagnes"],
    ["nav.client.planning", "Planning"],
    ["nav.client.media", "Médiathèque"],
    ["nav.admin.overview", "Vue d'ensemble"],
    ["nav.admin.clients", "Clients"],
    ["nav.admin.drifts", "Écarts avec Xibo"],
    ["nav.admin.log", "Journal"],
    ["shell.teveeTeam", "Équipe Tevee"],
    ["shell.signOut", "Se déconnecter"],
    ["banner.label", "Espace client ouvert"],
    ["banner.leave", "Quitter"],
    ["settings.breadcrumb", "Fil d'Ariane"],
    ["settings.backToScreens", "← Mes écrans"],
    ["settings.titleSeveral", "Mes restaurants"],
    ["settings.titleSingle", "Heure de fermeture de votre commerce"],
    ["settings.nothing", "Rien à régler pour l'instant."],
    ["settings.openAllDay", "Ouvert 24 h/24"],
    ["settings.closingNotSet", "Heure de fermeture pas encore indiquée"],
    ["settings.saved.openAllDay", "Enregistré\u00a0: ouvert 24 h/24."],
    ["settings.saved.cleared", "Enregistré\u00a0: heure de fermeture effacée."],
    ["restaurantForm.name", "Nom"],
    ["restaurantForm.closingTime", "Heure de fermeture"],
    ["restaurantForm.openAllDay", "Ouvert 24 h/24"],
    ["restaurantForm.save", "Enregistrer"],
    ["restaurantForm.saving", "Enregistrement…"],
    ["restaurantForm.clearTime", "Effacer l'heure"],
    ["error.accessDenied", "Vous n'avez pas accès à cette action."],
    ["error.otherTab", "Vous avez changé d'espace dans un autre onglet. Rechargez la page."],
    ["error.itemNotFound", "Élément introuvable. Rechargez la page."],
    ["error.login.invalid", "E-mail ou mot de passe incorrect."],
    ["error.login.tooManyAttemptsLater", "Trop de tentatives, réessayez plus tard."],
    ["error.restaurant.nameTaken", "Un restaurant de ce nom existe déjà."],
    ["error.restaurant.closingTimeInvalid", "Indiquez une heure au format HH:MM (ex. 22:30)."],
    ["error.restaurant.openAllDayInvalid", "Le réglage « Ouvert 24 h/24 » n'a pas pu être lu\u00a0: rechargez la page, puis recommencez."],
    ["error.restaurant.nameInvalidCharacters", "Le nom du restaurant contient un caractère invisible non accepté\u00a0: effacez le nom, puis tapez-le à nouveau."],
  ])("%s = « %s »", (key, previous) => {
    expect(fr[key]).toBe(previous);
  });

  it("phrases construites identiques : bandeau, fermeture, nom trop long, trop de tentatives", () => {
    expect(translate("fr", "banner.text", { client: "Le Comptoir" })).toBe("Vous êtes dans l'espace de Le Comptoir");
    expect(translate("fr", "settings.closesAt", { time: formatWallTime("fr", "22:30") })).toBe("Ferme à 22:30");
    expect(translate("fr", "settings.closesAtAfterMidnight", { time: formatWallTime("fr", "01:30") })).toBe(
      "Ferme à 01:30 (dans la nuit, après minuit)",
    );
    expect(translate("fr", "settings.closesAtNextMorning", { time: formatWallTime("fr", "06:00") })).toBe(
      "Ferme à 06:00 (le lendemain matin)",
    );
    expect(translate("fr", "settings.saved.closesAt", { time: formatWallTime("fr", "01:30") })).toBe(
      "Enregistré\u00a0: fermeture à 01:30.",
    );
    expect(translate("fr", "error.restaurant.nameLength", { max: 100 })).toBe(
      "Le nom du restaurant doit faire entre 1 et 100 caractères.",
    );
    expect(translatePlural("fr", "error.login.tooManyAttempts", 1)).toBe("Trop de tentatives. Réessayez dans 1 minute.");
    expect(translatePlural("fr", "error.login.tooManyAttempts", 15)).toBe("Trop de tentatives. Réessayez dans 15 minutes.");
  });
});
