// QA T14q : les clients à part des parcours de bout en bout (scripts/e2e-*.ts,
// lancés par la commande `webServer` de playwright.config.ts) ne se marchent
// pas dessus. Une seule base e2e pour tout le lancement : deux scripts qui
// reprennent le même identifiant, la même adresse e-mail ou la même capture
// feraient échouer le démarrage du serveur (clé primaire) ou mélangeraient les
// données de deux parcours. Règle : docs/decisions.md, « 2026-12-01 — T14q ».
// Lecture du texte des fichiers seulement (aucune base, aucun réseau).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const racine = process.cwd();
const dossierScripts = path.join(racine, "scripts");
/** Aide sans données (image PNG encodée), pas un script de remplissage. */
const AIDES = new Set(["e2e-png.ts"]);

const scripts = readdirSync(dossierScripts)
  .filter((nom) => /^e2e-.*\.ts$/.test(nom) && !AIDES.has(nom))
  .sort()
  .map((nom) => ({ nom, texte: readFileSync(path.join(dossierScripts, nom), "utf8") }));

function valeurs(texte: string, re: RegExp): Set<string> {
  return new Set([...texte.matchAll(re)].map((m) => m[1]!));
}

/** Pour chaque valeur trouvée dans plus d'un script : « valeur : script1, script2 ». */
function chevauchements(extraire: (texte: string) => Set<string>): string[] {
  const proprietaires = new Map<string, string[]>();
  for (const { nom, texte } of scripts) {
    for (const v of extraire(texte)) proprietaires.set(v, [...(proprietaires.get(v) ?? []), nom]);
  }
  return [...proprietaires].filter(([, noms]) => noms.length > 1).map(([v, noms]) => `${v} : ${noms.join(", ")}`);
}

describe("scripts de données e2e (T14q) : aucun chevauchement entre clients à part", () => {
  it("trouve les scripts attendus (le test ne passe pas à vide)", () => {
    const noms = scripts.map((s) => s.nom);
    for (const attendu of ["e2e-editeur.ts", "e2e-langue.ts", "e2e-telephone.ts", "e2e-qa-telephone.ts"]) {
      expect(noms).toContain(attendu);
    }
  });

  it("chaque script de données est lancé par la commande webServer de playwright.config.ts", () => {
    const config = readFileSync(path.join(racine, "playwright.config.ts"), "utf8");
    const commande = config.match(/command:\s*`([^`]*)`/)?.[1] ?? "";
    expect(commande, "commande webServer introuvable").not.toBe("");
    const absents = scripts.map((s) => s.nom).filter((nom) => !commande.includes(`scripts/${nom}`));
    expect(absents).toEqual([]);
  });

  it("identifiants de base `e2e-…` et `0e2e…` : jamais repris par deux scripts", () => {
    const re = /["'`](0e2e[0-9a-f-]{32}|e2e-[a-z0-9-]+)["'`]/g;
    // Garde-fou : chaque script de remplissage déclare bien des identifiants.
    for (const { nom, texte } of scripts.filter((s) => s.nom !== "e2e-capture.ts" && s.nom !== "e2e-alertes.ts")) {
      expect(valeurs(texte, re).size, nom).toBeGreaterThan(0);
    }
    expect(chevauchements((t) => valeurs(t, re))).toEqual([]);
  });

  it("médias : chaque script a sa propre plage `0e2e0000-0000-4000-8000-0000000000<plage><n>`", () => {
    const re = /0e2e0000-0000-4000-8000-0000000000([0-9a-f])[0-9a-f]/g;
    const plages = chevauchements((t) => valeurs(t, re));
    expect(plages).toEqual([]);
    // Chaque script qui crée des médias n'utilise qu'une seule plage.
    for (const { nom, texte } of scripts) {
      expect(valeurs(texte, re).size, nom).toBeLessThanOrEqual(1);
    }
  });

  it("identifiants Xibo factices : centaines distinctes d'un script à l'autre", () => {
    const re = /xibo[A-Za-z]*Id:\s*(\d+)/g;
    const centaines = (t: string) => new Set([...valeurs(t, re)].map((n) => String(Math.floor(Number(n) / 100))));
    expect(chevauchements(centaines)).toEqual([]);
    // Aucun ne retombe sur ceux des données de démonstration (écrans Xibo 1 à 4).
    for (const { nom, texte } of scripts) {
      for (const n of valeurs(texte, re)) expect(Number(n), `${nom} : ${n}`).toBeGreaterThanOrEqual(9000);
    }
  });

  it("adresses e-mail et captures d'écran : jamais partagées entre deux scripts", () => {
    expect(chevauchements((t) => valeurs(t, /["'`]([a-z0-9.+-]+@[a-z0-9.-]+)["'`]/gi))).toEqual([]);
    expect(chevauchements((t) => valeurs(t, /["'`](screenshots\/[^"'`]+)["'`]/g))).toEqual([]);
  });
});
