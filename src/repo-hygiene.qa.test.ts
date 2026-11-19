// Tests QA (T01) : aucun secret ni URL de Xibo réel dans le code, la config et
// l'exemple d'environnement ; scripts npm attendus présents.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const racine = process.cwd();

const DOSSIERS_SURVEILLES = ["src", "mock-xibo", "drizzle", ".github"];
const FICHIERS_SURVEILLES = [
  ".env.example",
  "package.json",
  "next.config.ts",
  "drizzle.config.ts",
  "vitest.config.mts",
  "eslint.config.mjs",
  "README.md",
];
const EXTENSIONS_TEXTE = /\.(ts|tsx|mts|mjs|js|cjs|json|sql|css|md|ya?ml)$/;
// Hôtes autorisés dans le code : uniquement locaux ou exemples réservés.
const HOTES_AUTORISES = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|([a-z0-9-]+\.)*example\.(com|org|net)|hote|host|db\.local)(:\d+)?$/i;

function listerFichiers(dossier: string): string[] {
  const absolu = path.join(racine, dossier);
  const resultat: string[] = [];
  for (const nom of readdirSync(absolu)) {
    const relatif = path.join(dossier, nom);
    if (statSync(path.join(racine, relatif)).isDirectory()) resultat.push(...listerFichiers(relatif));
    else if (EXTENSIONS_TEXTE.test(nom)) resultat.push(relatif);
  }
  return resultat;
}

const fichiers = [
  ...DOSSIERS_SURVEILLES.flatMap(listerFichiers),
  ...FICHIERS_SURVEILLES,
];

describe("hygiène du dépôt", () => {
  it("n'utilise que des URL locales ou d'exemple (aucun Xibo réel)", () => {
    const fautes: string[] = [];
    for (const fichier of fichiers) {
      const contenu = readFileSync(path.join(racine, fichier), "utf8");
      for (const [, hote] of contenu.matchAll(/\b(?:https?|wss?):\/\/(?:[^@\s/]+@)?([^/\s"'`)>]+)/g)) {
        if (!hote || HOTES_AUTORISES.test(hote)) continue;
        fautes.push(`${fichier}: ${hote}`);
      }
    }
    expect(fautes).toEqual([]);
  });

  it("ne contient aucune clé ou jeton reconnaissable", () => {
    const motifs = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
      /\bsk-[A-Za-z0-9]{20,}\b/,
      /\bxox[abps]-[A-Za-z0-9-]{10,}\b/,
    ];
    const fautes = fichiers.filter((f) => {
      const contenu = readFileSync(path.join(racine, f), "utf8");
      return motifs.some((m) => m.test(contenu));
    });
    expect(fautes).toEqual([]);
  });

  it(".env.example ne contient que des valeurs factices et pointe vers le Xibo simulé", () => {
    const lignes = readFileSync(path.join(racine, ".env.example"), "utf8")
      .split("\n")
      .filter((l) => /^[A-Z_]+=/.test(l));
    const env = Object.fromEntries(lignes.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

    expect(env.DATABASE_URL).toMatch(/^pglite:/);
    expect(new URL(env.XIBO_URL ?? "").hostname).toBe("localhost");
    for (const cle of ["XIBO_CLIENT_ID", "XIBO_CLIENT_SECRET", "BETTER_AUTH_SECRET"]) {
      // Une valeur factice est courte et lisible ; un vrai secret serait long et aléatoire.
      expect(env[cle], cle).toBeDefined();
      expect((env[cle] ?? "").length, cle).toBeLessThan(20);
    }
    expect(env.APP_TIMEZONE).toBe("Europe/Paris");
  });

  it("aucun fichier .env réel n'est versionné à la racine", () => {
    const presents = readdirSync(racine).filter((n) => /^\.env(\..+)?$/.test(n) && n !== ".env.example");
    // Les .env locaux peuvent exister sur un poste, mais doivent être ignorés par git.
    const gitignore = readFileSync(path.join(racine, ".gitignore"), "utf8");
    for (const nom of presents) {
      expect(gitignore, nom).toMatch(/^\.env(\.local|\.\*\.local)?$/m);
    }
    expect(gitignore).toMatch(/^\.env$/m);
    expect(gitignore).toMatch(/^\.env\.local$/m);
  });
});

describe("scripts npm", () => {
  const pkg = JSON.parse(readFileSync(path.join(racine, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
    engines?: { node?: string };
  };

  it.each(["dev", "build", "lint", "typecheck", "test", "check", "mock:xibo"])(
    "définit le script %s",
    (nom) => {
      expect(pkg.scripts[nom]).toBeTruthy();
    },
  );

  it("check enchaîne lint, typecheck et test", () => {
    expect(pkg.scripts.check).toMatch(/lint[\s\S]*typecheck[\s\S]*test/);
  });

  it("exige Node 22 ou plus (comme la CI)", () => {
    expect(pkg.engines?.node).toMatch(/>=\s*22/);
    const ci = readFileSync(path.join(racine, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/node-version:\s*['"]?22/);
    expect(ci).toMatch(/npm ci/);
    expect(ci).toMatch(/npm run check/);
  });
});
