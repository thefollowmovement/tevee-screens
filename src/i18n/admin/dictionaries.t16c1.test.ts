// T16c1 : dictionnaire des pages de l'équipe Tevee. Le français est la
// référence ; chaque clé existe dans les deux langues, non vide, avec les mêmes
// paramètres. L'anglais ne contient ni lettre accentuée française ni mot
// français courant. Ce dictionnaire peut nommer Xibo : il n'est importé que
// par le code de l'équipe Tevee (vérifié ici sur les sources), et le
// dictionnaire du commerçant, lui, ne nomme jamais Xibo (test de T16a).
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findProgrammingJargon } from "@/test-utils/jargon";
import { fr } from "../fr";
import { adminEn } from "./en";
import { adminFr } from "./fr";
import {
  ADMIN_DICTIONARIES,
  adminTranslator,
  isAdminKey,
  srName,
  translateAdmin,
  translateAdminPlural,
  translateAnyRef,
  type AdminKey,
} from "./index";

const keys = Object.keys(adminFr) as AdminKey[];
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("dictionnaire de l'équipe Tevee : parité français / anglais", () => {
  it("mêmes clés dans les deux langues, toutes préfixées « admin. », aucune en commun avec le commerçant", () => {
    expect(Object.keys(adminEn).sort()).toEqual([...keys].sort());
    expect(keys.length).toBeGreaterThan(300);
    for (const key of keys) {
      expect(key.startsWith("admin."), key).toBe(true);
      expect(Object.hasOwn(fr, key), key).toBe(false);
    }
    expect(ADMIN_DICTIONARIES.fr).toBe(adminFr);
    expect(ADMIN_DICTIONARIES.en).toBe(adminEn);
  });

  it("chaque valeur est un texte non vide, mêmes paramètres {nom} dans les deux langues", () => {
    for (const key of keys) {
      for (const dictionary of [adminFr, adminEn]) {
        expect(typeof dictionary[key], key).toBe("string");
        expect(dictionary[key].trim(), key).not.toBe("");
      }
      expect(placeholders(adminEn[key]), key).toEqual(placeholders(adminFr[key]));
    }
  });

  it("pluriels : paires `.one` / `.other` avec {count}", () => {
    for (const key of keys) {
      if (!key.endsWith(".one") && !key.endsWith(".other")) continue;
      const base = key.slice(0, key.lastIndexOf("."));
      expect(keys, key).toContain(`${base}.one`);
      expect(keys, key).toContain(`${base}.other`);
      expect(placeholders(adminFr[key]), key).toContain("count");
    }
  });

  it("anglais : aucune lettre accentuée française, aucun guillemet « », aucun mot français courant", () => {
    const frenchWords =
      /\b(le|la|les|des|du|de|votre|vos|écran|écrans|fermeture|réglages|connexion|mot de passe|enregistr\w*|heure|quitter|langue|vous|est|pas|une|un|aucun|aucune|tâche|média|écart|client inconnu|introuvable)\b/i;
    for (const key of keys) {
      expect(adminEn[key], key).not.toMatch(/[àâçéèêëîïôûùüÿœæ«»]/i);
      expect(adminEn[key], `${key} : « ${adminEn[key]} »`).not.toMatch(frenchWords);
    }
  });

  it("textes identiques dans les deux langues : seulement des mots communs (liste fermée)", () => {
    const same = keys.filter((k) => adminFr[k] === adminEn[k]);
    expect(same.sort()).toEqual(
      [
        "admin.assign.client",
        "admin.clients.title",
        "admin.log.action",
        "admin.log.client",
        "admin.log.col.action",
        "admin.log.col.client",
        "admin.log.col.date",
        "admin.log.roleClient",
        "admin.meta.clients",
        "admin.meta.client",
        "admin.move.restaurant",
        "admin.overview.col.actions",
        "admin.overview.col.client",
        "admin.client.restaurants",
        "admin.newUser.access",
      ].sort(),
    );
  });

  it("aucun terme technique (code d'erreur, chemin, programmation) ; Xibo peut être nommé (T39)", () => {
    const found: string[] = [];
    for (const [locale, dictionary] of Object.entries(ADMIN_DICTIONARIES)) {
      for (const key of keys) {
        const jargon = findProgrammingJargon(dictionary[key]);
        if (jargon !== null) found.push(`${locale} ${key} : « ${jargon} » dans « ${dictionary[key]} »`);
      }
    }
    expect(found).toEqual([]);
  });

  it("le dictionnaire du commerçant ne contient toujours aucun mot de Xibo (hors menu admin)", () => {
    for (const [key, value] of Object.entries(fr)) {
      if (key.startsWith("nav.admin.")) continue;
      expect(value.toLowerCase(), key).not.toMatch(/xibo|display group|layout|playlist|widget/);
    }
  });
});

describe("fonctions de traduction de l'équipe Tevee", () => {
  it("translateAdmin / adminTranslator : texte de la langue, paramètres remplacés sans cascade", () => {
    expect(translateAdmin("fr", "admin.overview.noMatch", { term: "Gare" })).toBe("Aucun client ne correspond à « Gare ».");
    expect(translateAdmin("en", "admin.overview.noMatch", { term: "Gare" })).toBe("No client matches “Gare”.");
    expect(adminTranslator("en")("admin.screenLine", { id: 12, state: "Offline", lastContact: "2 hr ago" })).toBe(
      "Xibo display #12 · Offline · last seen 2 hr ago",
    );
    expect(translateAdmin("en", "admin.quoted", { name: "{name} $&" })).toBe("“{name} $&”");
  });

  it("pluriels : français au nombre brut (comme avant), anglais formaté ; 0, 1, 2, 1 234", () => {
    expect(translateAdminPlural("fr", "admin.log.rows", 0)).toBe("0 ligne");
    expect(translateAdminPlural("fr", "admin.log.rows", 1)).toBe("1 ligne");
    expect(translateAdminPlural("fr", "admin.log.rows", 2)).toBe("2 lignes");
    expect(translateAdminPlural("fr", "admin.log.rows", 1234)).toBe("1234 lignes");
    expect(translateAdminPlural("en", "admin.log.rows", 0)).toBe("0 entries");
    expect(translateAdminPlural("en", "admin.log.rows", 1)).toBe("1 entry");
    expect(translateAdminPlural("en", "admin.log.rows", 1234)).toBe("1,234 entries");
    expect(translateAdminPlural("fr", "admin.overview.badge.missing", 2)).toBe("2 introuvables");
    expect(translateAdminPlural("en", "admin.overview.badge.missing", 2)).toBe("2 missing");
  });

  it("srName : espace avant les deux-points en français seulement", () => {
    expect(srName("fr", "Vitrine")).toBe("\u00a0: Vitrine");
    expect(srName("en", "Vitrine")).toBe(": Vitrine");
  });

  it("translateAnyRef : code du commerçant ou de l'équipe Tevee", () => {
    expect(isAdminKey("admin.error.emailTaken")).toBe(true);
    expect(isAdminKey("error.otherTab")).toBe(false);
    expect(translateAnyRef("en", { key: "admin.error.userNameLength", params: { max: 100 } })).toBe(
      "The name must be between 1 and 100 characters long.",
    );
    expect(translateAnyRef("fr", { key: "admin.error.userNameLength", params: { max: 100 } })).toBe(
      "Le nom doit faire entre 1 et 100 caractères.",
    );
    expect(translateAnyRef("en", { key: "error.restaurant.nameTaken" })).not.toMatch(/[éèà]/);
  });
});

describe("le dictionnaire de l'équipe Tevee n'est importé que par du code de l'équipe Tevee", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  /** Fichiers autorisés : pages, actions et modules de l'équipe Tevee, refus de la garde réservés à l'équipe. */
  const ALLOWED = [
    /^src\/app\/admin\//,
    /^src\/server\/admin\//,
    /^src\/server\/alerts\/(types|view)\.ts$/,
    /^src\/server\/auth\/(errors|session)\.ts$/,
    /^src\/server\/auth\/repositories\/(users|screens|restaurants)\.ts$/,
    // Note réservée à l'équipe Tevee dans l'espace d'un client (affichée seulement à un admin).
    /^src\/app\/\(client\)\/mediatheque\/page\.tsx$/,
    /^src\/i18n\/admin\//,
  ];

  async function sources(dir: string): Promise<string[]> {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...(await sources(full)));
      else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it("aucun composant ni page du commerçant (hors note admin de la médiathèque) ne l'importe", async () => {
    const files = await sources(path.join(root, "src"));
    const importers: string[] = [];
    for (const file of files) {
      if (/from "@\/i18n\/admin"/.test(await readFile(file, "utf8"))) {
        importers.push(path.relative(root, file).split(path.sep).join("/"));
      }
    }
    expect(importers.length).toBeGreaterThan(10);
    for (const file of importers) {
      expect(ALLOWED.some((re) => re.test(file)), file).toBe(true);
    }
  });
});
