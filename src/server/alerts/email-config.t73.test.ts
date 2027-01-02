// T73 : l'identifiant SMTP seul en base64 (AUTH LOGIN) est masqué, sans abîmer
// un texte ordinaire quand il est très court.
import { describe, expect, it } from "vitest";
import { redactSmtpSecrets } from "./email-config";

const base64 = (text: string) => Buffer.from(text).toString("base64");

describe("identifiant SMTP en base64", () => {
  it("masqué seul, avec ou sans mot de passe réglé, y compris encodé dans l'adresse", () => {
    for (const user of ["alertes@example.com", "é+b/c?", "abc"]) {
      for (const auth of [encodeURIComponent(user), `${encodeURIComponent(user)}:mdp-factice`]) {
        const url = `smtp://${auth}@smtp.example.com:587`;
        expect(redactSmtpSecrets(`334 refus de ${base64(user)} ici`, url)).toBe("334 refus de *** ici");
      }
    }
  });

  it("mot de passe mal encodé dans l'adresse : l'identifiant est masqué quand même", () => {
    expect(redactSmtpSecrets(`refus ${base64("alertes")}`, "smtp://alertes:50%zz@smtp.example.com")).toBe("refus ***");
  });

  it("identifiant de 1 ou 2 caractères : texte ordinaire inchangé", () => {
    const text = `Le serveur a refusé : a, ab, ${base64("a")}, ${base64("ab")}, code 535.`;
    for (const user of ["a", "ab", "é"]) expect(redactSmtpSecrets(text, `smtp://${encodeURIComponent(user)}:mdp-factice@smtp.example.com`)).toBe(text);
    expect(redactSmtpSecrets(text, "smtp://smtp.example.com")).toBe(text);
  });
});
