// T14c — XIBO_CLIENT_SECRET trop court refusé, sans jamais afficher le secret.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "../../../mock-xibo/defaults";
import { readXiboConfigFromEnv } from "./config";
import { XiboConfigError } from "./errors";
import { assertXiboClientSecret, XIBO_SECRET_MIN_LENGTH } from "./secret";

const racine = process.cwd();

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

const base = { XIBO_URL: "http://localhost:4010", XIBO_CLIENT_ID: "exemple" };

describe("XIBO_CLIENT_SECRET : longueur minimale", () => {
  it("seuil de 16 caractères", () => {
    expect(XIBO_SECRET_MIN_LENGTH).toBe(16);
  });

  it.each(["Secret#Court", "k9", "z".repeat(15), `  ${"y".repeat(15)}  `])(
    "secret trop court %j : refus clair, sans afficher le secret",
    (secret) => {
      for (const appel of [
        () => assertXiboClientSecret(secret),
        () => readXiboConfigFromEnv({ ...base, XIBO_CLIENT_SECRET: secret }),
      ]) {
        const erreur = erreurDe(appel);
        expect(erreur).toBeInstanceOf(XiboConfigError);
        expect(erreur.message).toMatch(/XIBO_CLIENT_SECRET est trop court/);
        expect(erreur.message).toMatch(/16 caractères/);
        expect(erreur.message).not.toContain(secret.trim());
      }
    },
  );

  it("16 caractères ou plus : accepté (un secret généré par Xibo est bien plus long)", () => {
    expect(() => assertXiboClientSecret("a".repeat(16))).not.toThrow();
    const long = "Ab3".repeat(85); // 255 caractères
    const config = readXiboConfigFromEnv({ ...base, XIBO_CLIENT_SECRET: long });
    expect(config.clientSecret).toBe(long);
  });

  it("variable absente : toujours le message « variable manquante » (inchangé)", () => {
    expect(() => readXiboConfigFromEnv(base)).toThrow(/manquante\(s\) XIBO_CLIENT_SECRET/);
  });

  it(".env.example et le Xibo simulé lancé seul utilisent la même valeur factice, assez longue", () => {
    // Depuis T14e, les valeurs par défaut du Xibo simulé vivent dans
    // mock-xibo/defaults.ts : on vérifie l'égalité avec .env.example, la
    // longueur du secret, et que `npm run mock:xibo` se replie bien dessus.
    const exemple = readFileSync(path.join(racine, ".env.example"), "utf8");
    const valeur = /^XIBO_CLIENT_SECRET=(.*)$/m.exec(exemple)?.[1] ?? "";
    const identifiant = /^XIBO_CLIENT_ID=(.*)$/m.exec(exemple)?.[1] ?? "";
    expect(() => assertXiboClientSecret(valeur)).not.toThrow();
    expect(valeur).toBe(MOCK_XIBO_CLIENT_SECRET);
    expect(identifiant).toBe(MOCK_XIBO_CLIENT_ID);
    expect(() => assertXiboClientSecret(MOCK_XIBO_CLIENT_SECRET)).not.toThrow();
    const mock = readFileSync(path.join(racine, "mock-xibo/index.ts"), "utf8");
    expect(mock).toMatch(
      /^import \{ MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET \} from "\.\/defaults";$/m,
    );
    expect(mock).toContain("process.env.XIBO_CLIENT_SECRET ?? MOCK_XIBO_CLIENT_SECRET");
    expect(mock).toContain("process.env.XIBO_CLIENT_ID ?? MOCK_XIBO_CLIENT_ID");
  });
});
