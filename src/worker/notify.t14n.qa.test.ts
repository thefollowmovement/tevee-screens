// QA T14n : `safeMessage` (journaux de l'e-mail d'alerte) — identifiants SMTP
// piégeux (emoji, encodés, plus longs que 500, répétés) retirés avant la coupe
// par graphèmes. Base factice qui échoue : aucun envoi, adresses example.com.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { createAlertNotifier, type AlertMailer } from "./notify";

const PREFIX = "E-mail d'alerte : lecture des alertes impossible (";
const SUFFIX = ").";
const mailer: AlertMailer = { send: async () => undefined };
const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");

const env = (password: string, user = "alertes%40example.com") => ({
  ALERT_SMTP_URL: `smtps://${user}:${password}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

async function loggedDetail(error: unknown, vars: Record<string, string>): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  const notifier = createAlertNotifier({ config: readAlertEmailConfig(vars), mailer });
  await notifier.run({ db, logger, now: () => new Date("2026-11-30T09:00:00Z") });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  return line.slice(PREFIX.length, -SUFFIX.length);
}

describe("QA T14n — safeMessage, identifiants SMTP piégeux", () => {
  it("mot de passe avec emoji (encodé dans l'URL), à cheval sur la 500e unité : jamais en clair, bien formé", async () => {
    const password = "Pw\u{1F950}smtp-t14n-qa";
    const vars = env(encodeURIComponent(password));
    for (const start of [480, 488, 490, 492, 495]) {
      const detail = await loggedDetail(new Error(`${"a".repeat(start)}${password}${"b".repeat(100)}`), vars);
      expect(detail.length).toBeLessThanOrEqual(500);
      expect(wellFormed(detail)).toBe(true);
      expect(detail).not.toContain("\u{1F950}smtp");
      expect(detail).not.toContain("Pw\u{1F950}");
      expect(detail).not.toContain(encodeURIComponent(password).slice(0, 8));
    }
  });

  it("mot de passe de 600 caractères : masqué avant la coupe", async () => {
    const password = `L${"m7".repeat(300)}Z`;
    const detail = await loggedDetail(new Error(`auth ${password} refusée`), env(password));
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("mot de passe répété 60 fois : aucun morceau en clair à la coupe", async () => {
    const password = "Rp9-smtp-t14n-qa";
    const detail = await loggedDetail(
      new Error(Array.from({ length: 60 }, (_, i) => `${i} ${password}`).join(" ")),
      env(password),
    );
    expect(detail.length).toBeLessThanOrEqual(500);
    for (let k = 4; k <= password.length; k++) expect(detail).not.toContain(password.slice(0, k));
  });

  it("adresse SMTP complète dans le message, coupée à la frontière : retirée avant la coupe", async () => {
    const password = "Ad2-smtp-t14n-qa";
    const vars = env(password);
    const detail = await loggedDetail(new Error(`${"c".repeat(480)} ${vars.ALERT_SMTP_URL} fin`), vars);
    expect(detail).not.toContain("Ad2-");
    expect(detail).not.toContain("alertes%40");
  });

  it("message fait de drapeaux et de séquences ZWJ : coupe entre deux graphèmes", async () => {
    const famille = "\u{1F468}‍\u{1F469}‍\u{1F467}"; // 8 unités
    const detail = await loggedDetail(new Error(`${"\u{1F1EB}\u{1F1F7}".repeat(60)}${famille.repeat(60)}`), env("Zz1-smtp-t14n-qa"));
    expect(detail.length).toBeLessThanOrEqual(500);
    expect(wellFormed(detail)).toBe(true);
    // 7 (« Error: ») + 240 (drapeaux) + 8k
    expect((detail.length - 7 - 240) % 8).toBe(0);
  });

  it("erreur qui n'est pas une Error (chaîne avec emoji à la frontière) : coupée par graphèmes", async () => {
    const detail = await loggedDetail(`${"s".repeat(499)}\u{1F950}`, env("Ne3-smtp-t14n-qa"));
    expect(detail).toBe("s".repeat(499));
  });

  // Même défaut non bloquant que `redact` (voir src/server/text.t14n.qa.test.ts) :
  // une moitié d'emoji isolée glissée dans le mot de passe empêche le masquage,
  // puis la coupe la retire et reconstitue le mot de passe exact. Très improbable
  // (la source doit déjà connaître le mot de passe). Correction simple : retirer
  // les moitiés isolées avant `redactSmtpSecrets`.
  it.fails("moitié d'emoji isolée glissée dans le mot de passe : il ne réapparaît pas en clair", async () => {
    const password = "Ls6-smtp-t14n-qa";
    const detail = await loggedDetail(new Error(`auth ${password.slice(0, 7)}\ud800${password.slice(7)}`), env(password));
    expect(detail).not.toContain(password);
  });
});
