// QA T14n tour 2 : `safeMessage` (journaux de l'e-mail d'alerte) — moitiés
// d'emoji isolées retirées AVANT le masquage, puis resserrage des espaces et
// second masquage. Moitié basse, plusieurs moitiés, espaces piégeuses
// (tabulation, retour à la ligne, espace insécable, espaces multiples), formes
// encodées et base64, adresse complète. Base factice qui échoue : aucun envoi,
// adresses example.com.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { createAlertNotifier, type AlertMailer } from "./notify";

const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";
const mailer: AlertMailer = { send: async () => undefined };
const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");

const USER = "alertes-qa2@example.com";
const PASSWORD = "Qa2-smtp-t14n-Wd3";
const smtpUrl = (password: string, user = USER) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;
const env = (password = PASSWORD, user = USER) => ({
  ALERT_SMTP_URL: smtpUrl(password, user),
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

async function loggedDetail(error: unknown, vars: Record<string, string> = env()): Promise<string> {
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

const insert = (s: string, at: number, half: string) => `${s.slice(0, at)}${half}${s.slice(at)}`;
const noPiece = (out: string, secret: string, min = 4) => {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
};

describe("QA T14n tour 2 — safeMessage : moitiés d'emoji isolées dans les identifiants SMTP", () => {
  it.each(["\udc00", "\udfff", "\ud800", "\udbff"])(
    "moitié %j glissée à chaque position du mot de passe et de l'utilisateur : « *** » exact",
    async (half) => {
      for (const sensible of [PASSWORD, USER]) {
        for (let at = 1; at < sensible.length; at++) {
          expect(await loggedDetail(new Error(`auth ${insert(sensible, at, half)} refusée`))).toBe("Error: auth *** refusée");
        }
      }
    },
  );

  it("plusieurs moitiés (basse puis haute, hautes répétées) dans le même mot de passe : « *** » exact", async () => {
    const piege = `Q\udc00\ud800a2-smtp\udbff\udbff-t14n\udfff-Wd3`;
    expect(await loggedDetail(new Error(`auth ${piege} refusée`))).toBe("Error: auth *** refusée");
  });

  it("forme encodée dans l'URL, base64 AUTH PLAIN et adresse complète, chacune avec une moitié : « *** » exact", async () => {
    const encoded = encodeURIComponent(USER); // « alertes-qa2%40example.com »
    const plain = Buffer.from(`\u0000${USER}\u0000${PASSWORD}`).toString("base64");
    const b64 = Buffer.from(PASSWORD).toString("base64");
    for (const forme of [encoded, plain, b64, smtpUrl(PASSWORD)]) {
      for (const at of [1, 4, Math.floor(forme.length / 2), forme.length - 1]) {
        expect(await loggedDetail(new Error(`x ${insert(forme, at, "\udc00")} y`))).toBe("Error: x *** y");
      }
    }
  });

  it("moitié glissée DANS un code %XX du mot de passe encodé : retirée puis masqué", async () => {
    const password = "Mot de passe/qa2";
    const encoded = encodeURIComponent(password); // « Mot%20de%20passe%2Fqa2 »
    const at = encoded.indexOf("%20") + 2; // entre « %2 » et « 0 »
    const detail = await loggedDetail(new Error(`auth ${insert(encoded, at, "\ud800")} refusée`), env(password));
    expect(detail).toBe("Error: auth *** refusée");
  });
});

describe("QA T14n tour 2 — safeMessage : moitiés et espaces ensemble", () => {
  it("mot de passe à espace simple, cassé par retour à la ligne + tabulation + moitiés : masqué après resserrage", async () => {
    const password = "Mot de passe-qa2";
    const detail = await loggedDetail(new Error("auth Mot\udc00 de\n\t passe\ud800-qa2 refusée"), env(password));
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("mot de passe avec tabulation : masqué par le PREMIER masquage (le resserrage la remplacerait)", async () => {
    const password = "Mot\tde-passe-qa2";
    const detail = await loggedDetail(new Error(`auth Mot\t\udc00de-passe-qa2 refusée`), env(password));
    expect(detail).toBe("Error: auth *** refusée");
    noPiece(detail, "de-passe-qa2");
  });

  it("mot de passe avec espace insécable : masqué tel quel (\\s le resserrerait en espace simple)", async () => {
    const password = "Mot de-passe-qa2";
    const detail = await loggedDetail(new Error(`auth ${insert(password, 2, "\udc00")} refusée`), env(password));
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("mot de passe à espaces multiples, présent tel quel avec une moitié : masqué", async () => {
    const password = "Mot   de  passe-qa2";
    const detail = await loggedDetail(new Error(`auth ${insert(password, 4, "\udc00")} refusée`), env(password));
    expect(detail).toBe("Error: auth *** refusée");
  });

  it("utilisateur coupé par un retour à la ligne, moitié en plus, à côté du mot de passe : tout masqué", async () => {
    const detail = await loggedDetail(new Error(`auth ${USER.slice(0, 7)}\r\n${insert(USER.slice(7), 3, "\udc00")}:${PASSWORD} refusée`));
    // « alertes\r\n-qa2@… » n'est pas l'utilisateur ; une fois resserré, « alertes -qa2@… » non plus :
    // ce qui compte ici est qu'aucun mot de passe ni aucune forme exacte ne reste.
    noPiece(detail, PASSWORD);
    expect(wellFormed(detail)).toBe(true);
  });

  it("mot de passe et utilisateur à cheval sur la 500e unité après resserrage d'une longue suite d'espaces : aucun morceau", async () => {
    for (let pad = 470; pad <= 500; pad += 3) {
      const message = `${"a".repeat(pad - 7)}${" \n\t".repeat(300)}${insert(PASSWORD, 6, "\udc00")} ${insert(USER, 3, "\ud800")}${"b".repeat(60)}`;
      const detail = await loggedDetail(new Error(message));
      expect(detail.length).toBeLessThanOrEqual(500);
      expect(wellFormed(detail)).toBe(true);
      noPiece(detail, PASSWORD);
      noPiece(detail, USER);
    }
  });

  it("valeur jetée qui n'est pas une Error (chaîne) : moitiés retirées et masqué aussi", async () => {
    expect(await loggedDetail(`auth ${insert(PASSWORD, 3, "\udc00")}`)).toBe(`auth ***`);
  });
});
