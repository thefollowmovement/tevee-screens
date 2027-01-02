// T14n : détail d'erreur des journaux de l'e-mail d'alerte (`safeMessage`)
// coupé à 500 unités sans casser un emoji, identifiants SMTP retirés avant la
// coupe. Base factice qui échoue : aucun envoi, adresses example.com.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { createAlertNotifier, type AlertMailer } from "./notify";

const PASSWORD = "Pw4-smtp-t14n-Qx";
const ENV = {
  ALERT_SMTP_URL: `smtps://alertes%40example.com:${PASSWORD}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
};
const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";

const mailer: AlertMailer = { send: async () => undefined };

/** Détail journalisé quand la lecture des alertes échoue avec `error`. */
async function loggedDetail(error: unknown): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  const notifier = createAlertNotifier({ config: readAlertEmailConfig(ENV), mailer });
  await notifier.run({ db, logger, now: () => new Date("2026-11-30T09:00:00Z") });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  expect(line.endsWith(SUFFIX)).toBe(true);
  return line.slice(PREFIX.length, -SUFFIX.length);
}

const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");
/** « Error: » + message : 7 unités avant le message. */
const HEAD = "Error: ".length;

describe("safeMessage : coupe à 500 unités par graphèmes", () => {
  it("message court : repris tel quel, espaces resserrées", async () => {
    expect(await loggedDetail(new Error("connexion\n  refusée 🥐"))).toBe("Error: connexion refusée 🥐");
  });

  it("emoji à cheval sur la 500e unité : retiré entier", async () => {
    const detail = await loggedDetail(new Error(`${"x".repeat(499 - HEAD)}\u{1F950}suite`));
    expect(detail).toBe(`Error: ${"x".repeat(499 - HEAD)}`);
    expect(wellFormed(detail)).toBe(true);
  });

  it("emoji qui finit à la 500e unité : gardé (même longueur qu'avant)", async () => {
    const detail = await loggedDetail(new Error(`${"x".repeat(498 - HEAD)}\u{1F950}suite`));
    expect(detail).toBe(`Error: ${"x".repeat(498 - HEAD)}\u{1F950}`);
    expect(detail.length).toBe(500);
  });

  it("drapeau à la frontière et moitié d'emoji isolée : résultat bien formé", async () => {
    // Changement voulu par T14zb : la moitié d'emoji isolée (qui ne cache aucun
    // identifiant SMTP) n'est plus retirée mais échappée de façon visible
    // (`\ud83e`, 6 unités), comme dans le reste du journal du worker. 6 « x »
    // de moins pour que le drapeau (4 unités) reste à cheval sur la limite :
    // 7 (« Error: ») + 6 + 484 = 497 unités, drapeau sur les unités 498 à 501.
    const detail = await loggedDetail(new Error(`\ud83e${"x".repeat(491 - HEAD)}\u{1F1EB}\u{1F1F7}`));
    expect(detail).toBe(`Error: \\ud83e${"x".repeat(491 - HEAD)}`);
    expect(wellFormed(detail)).toBe(true);
    // Témoin : un « x » de moins, le drapeau finit pile à la 500e unité et reste entier.
    const fits = await loggedDetail(new Error(`\ud83e${"x".repeat(490 - HEAD)}\u{1F1EB}\u{1F1F7}`));
    expect(fits).toBe(`Error: \\ud83e${"x".repeat(490 - HEAD)}\u{1F1EB}\u{1F1F7}`);
    expect(fits.length).toBe(500);
  });

  it("texte long sans emoji : 500 unités, comme avant", async () => {
    const detail = await loggedDetail(new Error("y".repeat(2000)));
    expect(detail).toBe(`Error: ${"y".repeat(500 - HEAD)}`);
  });

  it.each([3, 7, 12])("mot de passe SMTP avec une moitié d'emoji isolée glissée à l'unité %i : aucun morceau en clair (tour 2)", async (cut) => {
    const piege = `${PASSWORD.slice(0, cut)}\ud800${PASSWORD.slice(cut)}`;
    for (const message of [`auth ${piege} refusée`, `${"a".repeat(490 - HEAD)}${piege}${"b".repeat(50)}`]) {
      const detail = await loggedDetail(new Error(message));
      for (let k = 3; k <= PASSWORD.length; k++) expect(detail).not.toContain(PASSWORD.slice(0, k));
      expect(wellFormed(detail)).toBe(true);
    }
  });

  it("identifiant SMTP coupé par un retour à la ligne dans l'erreur : masqué après resserrage des espaces", async () => {
    const env = { ...ENV, ALERT_SMTP_URL: "smtps://alertes%40example.com:Mot%20de%20passe-t14n@smtp.example.com:465" };
    const errors: string[] = [];
    const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
    const db = { transaction: async () => { throw new Error("auth Mot de\n  passe-t14n refusée"); } } as unknown as Database;
    await createAlertNotifier({ config: readAlertEmailConfig(env), mailer }).run({ db, logger, now: () => new Date("2026-11-30T09:00:00Z") });
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain("passe-t14n");
    expect(errors[0]).toContain("auth *** refusée");
  });

  it.each([480, 490, 495, 499, 500])("mot de passe SMTP placé à l'unité %i : aucun morceau en clair", async (start) => {
    const detail = await loggedDetail(new Error(`${"a".repeat(start - HEAD)}${PASSWORD}${"b".repeat(200)}`));
    expect(detail.length).toBeLessThanOrEqual(500);
    for (let k = 3; k <= PASSWORD.length; k++) expect(detail).not.toContain(PASSWORD.slice(0, k));
  });
});
