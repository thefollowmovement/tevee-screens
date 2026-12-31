// T198 — tests QA de l'e-mail « adresse changée » après la simplification de
// `email-change-email.ts` : identique à l'octet près au code d'avant T198 pour
// 144 cas qui ne sont pas dans le test du développeur : `hasPassword` absent
// (vrai par défaut), noms vides, avec retours à la ligne, tabulations,
// caractère de contrôle C1, espaces insécables, emoji, balises, nom très long ;
// adresses avec `+`, guillemets, chevrons et retour à la ligne. L'empreinte
// attendue a été calculée avec `git show 3f007732:src/worker/email-change-email.ts`.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildEmailChangeEmail } from "./email-change-email";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const NAMES = ["", "  Jean\r\n\tDupont\u0085  ", "Ana\u00a0María \u{1F600} <script>&amp;", "x".repeat(300)];
const EMAILS = ["a+b@example.com", "\"quoted\"@example.com\n", "<x@example.com>"];
/** Empreinte de l'ensemble des 144 résultats du code d'avant T198. */
const BEFORE_T198 = "931b6b1ad436d0c99a7cc4d070f235133a5b179d4f7e495072d8743d34fc72a0";

function fingerprint(): { digest: string; count: number } {
  const out: Record<string, string> = {};
  for (const locale of ["fr", "en"] as const)
    for (const kind of ["old", "new"] as const)
      for (const hasPassword of [undefined, true, false])
        NAMES.forEach((name, ni) =>
          EMAILS.forEach((email, ei) => {
            const r = buildEmailChangeEmail({ locale, kind, name, email, ...(hasPassword === undefined ? {} : { hasPassword }) });
            out[`${locale}-${kind}-${String(hasPassword)}-${ni}-${ei}`] = sha(JSON.stringify(r));
          }),
        );
  return { digest: sha(JSON.stringify(out)), count: Object.keys(out).length };
}

describe("T198 QA — e-mail « adresse changée » identique au code d'avant", () => {
  it("144 cas (fr/en × ancienne/nouvelle × mot de passe absent/vrai/faux × noms × adresses) : même empreinte", () => {
    expect(fingerprint()).toEqual({ digest: BEFORE_T198, count: 144 });
  });

  it("`hasPassword` absent = vrai : la ligne sur le mot de passe est là (texte et HTML)", () => {
    for (const locale of ["fr", "en"] as const)
      for (const kind of ["old", "new"] as const) {
        const absent = buildEmailChangeEmail({ locale, kind, name: "Zoé", email: "zoe@example.com" });
        expect(absent).toEqual(buildEmailChangeEmail({ locale, kind, name: "Zoé", email: "zoe@example.com", hasPassword: true }));
        expect(absent).not.toEqual(buildEmailChangeEmail({ locale, kind, name: "Zoé", email: "zoe@example.com", hasPassword: false }));
      }
  });

  it("sans mot de passe : aucune ligne vide en double dans le texte, aucun paragraphe vide dans le HTML", () => {
    for (const locale of ["fr", "en"] as const)
      for (const kind of ["old", "new"] as const) {
        const mail = buildEmailChangeEmail({ locale, kind, name: "Zoé", email: "zoe@example.com", hasPassword: false });
        expect(mail.text).not.toContain("\n\n\n");
        expect(mail.html).not.toMatch(/<p[^>]*>\s*<\/p>/);
        expect(mail.html).not.toContain("\n\n");
      }
  });
});
