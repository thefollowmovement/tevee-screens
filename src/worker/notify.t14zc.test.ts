// T14zc : masquage des identifiants SMTP (`redactSmtpSecrets`) et détail des
// lignes « E-mail d'alerte … » du journal du worker (`safeMessage`).
// - Plages qui se chevauchent (formes brute, encodée, JSON, base64) : leur
//   union est masquée par un seul `***`, rien en clair.
// - Formes JSON successives (texte sérialisé deux ou trois fois) masquées.
// - Masquage idempotent ; texte sans secret rendu à l'identique.
// - Objet sans prototype levé dont le texte JSON contient une moitié d'emoji
//   écrite `\ud800` : traitée comme une vraie moitié.
// Base factice qui échoue : aucun envoi, adresses example.com uniquement.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { logValue } from "./log-text";
import { createAlertNotifier, type AlertMailer } from "./notify";

const USER = "alertes-zc@example.com";
const PASSWORD = 'Zc7"smtp-t14zc\\Kq-x';
const smtpUrl = (password = PASSWORD, user = USER) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;
const env = (password = PASSWORD) => ({
  ALERT_SMTP_URL: smtpUrl(password),
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";
const mailer: AlertMailer = { send: async () => undefined };
/** Forme JSON d'un texte, sans les guillemets. */
const json = (text: string) => JSON.stringify(text).slice(1, -1);
/** Objet sans prototype : `String()` lève, `namedErrorText` l'écrit en JSON. */
const bare = (fields: Record<string, unknown>) => Object.assign(Object.create(null) as object, fields);

async function loggedDetail(error: unknown, vars: Record<string, string> = env()): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  await createAlertNotifier({ config: readAlertEmailConfig(vars), mailer }).run({
    db,
    logger,
    now: () => new Date("2026-12-09T09:00:00Z"),
  });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  expect(line.endsWith(SUFFIX)).toBe(true);
  return line.slice(PREFIX.length, -SUFFIX.length);
}

/** Aucun morceau de `secret` d'au moins `min` unités dans `out`. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("T14zc \u2014 redactSmtpSecrets : plages qui se chevauchent", () => {
  it("trois formes qui se chevauchent (JSON, brute, encodée) : un seul `***`, rien en clair", () => {
    const password = 'zb"secret-z';
    const url = smtpUrl(password);
    const encoded = encodeURIComponent(password);
    expect(encoded.startsWith("z")).toBe(true);
    // JSON [0, 12) ; brute à partir du « z » final de la forme JSON ; encodée à partir du « z » final de la brute.
    const text = `${json(password)}${password.slice(1)}${encoded.slice(1)}`;
    expect(text).toContain(password);
    expect(text).toContain(encoded);
    expect(redactSmtpSecrets(text, url)).toBe("***");
    expect(redactSmtpSecrets(`avant ${text} après`, url)).toBe("avant *** après");
    const out = redactSmtpSecrets(`x${text}y${password}z`, url);
    expect(out).toBe("x***y***z");
    expectNoPiece(out, password);
    expectNoPiece(out, encoded);
  });

  it("même forme qui se chevauche elle-même (mot de passe qui commence et finit par la même lettre)", () => {
    const password = 'zb"secret-z';
    const text = `${password}${password.slice(1)}${password.slice(1)}`;
    expect(redactSmtpSecrets(text, smtpUrl(password))).toBe("***");
  });

  it("formes collées sans chevauchement : un seul `***`", () => {
    expect(redactSmtpSecrets(`(${PASSWORD}${PASSWORD})`, smtpUrl())).toBe("(***)");
    expect(redactSmtpSecrets(`(${json(PASSWORD)}${PASSWORD} ${USER})`, smtpUrl())).toBe("(*** ***)");
  });

  it("base64 du mot de passe qui chevauche la forme brute : rien en clair", () => {
    const password = "secret-pass-c";
    const b64 = Buffer.from(password).toString("base64");
    // Le mot de passe finit par la première lettre de sa forme base64.
    expect(b64[0]).toBe(password.at(-1));
    const text = `début ${password}${b64.slice(1)} fin`;
    expect(text).toContain(b64);
    const out = redactSmtpSecrets(text, smtpUrl(password));
    expect(out).toBe("début *** fin");
    expectNoPiece(out, b64);
  });

  it("base64 AUTH PLAIN (\\0utilisateur\\0mot de passe) toujours masqué", () => {
    const plain = Buffer.from(`\u0000${USER}\u0000${PASSWORD}`).toString("base64");
    expect(redactSmtpSecrets(`AUTH PLAIN ${plain} refusé`, smtpUrl())).toBe("AUTH PLAIN *** refusé");
  });
});

describe("T14zc \u2014 redactSmtpSecrets : formes JSON successives", () => {
  it.each([1, 2, 3])("texte sérialisé %i fois : mot de passe masqué, aucun morceau en clair", (levels) => {
    let text: string = JSON.stringify({ pass: PASSWORD, user: USER });
    let expected: string = JSON.stringify({ pass: "***", user: "***" });
    for (let level = 1; level < levels; level++) {
      text = JSON.stringify(text);
      expected = JSON.stringify(expected);
    }
    const out = redactSmtpSecrets(`réponse ${text}`, smtpUrl());
    // Même structure JSON, seuls les deux identifiants sont remplacés.
    expect(out).toBe(`réponse ${expected}`);
    expectNoPiece(out, PASSWORD);
    expectNoPiece(out, "smtp-t14zc");
    expectNoPiece(out, USER, 6);
  });

  it("forme JSON de niveau 3 seule (sans contexte) : masquée", () => {
    const level3 = json(json(json(PASSWORD)));
    expect(redactSmtpSecrets(`[${level3}]`, smtpUrl())).toBe("[***]");
  });

  it("secret simple : une seule forme JSON (identique), masquage inchangé", () => {
    const password = "Simple-mdp-t14zc-42";
    const text = JSON.stringify(JSON.stringify(JSON.stringify({ pass: password })));
    const out = redactSmtpSecrets(text, smtpUrl(password));
    expect(out).toBe(text.split(password).join("***"));
  });
});

describe("T14zc \u2014 redactSmtpSecrets : idempotent, texte sans secret inchangé", () => {
  const ORDINARY = [
    "",
    "Erreur réseau ECONNREFUSED 127.0.0.1:465",
    'Réponse "535" C:\\chemin\\a \\"cité\\" \\t \\u001b \\\\ *** déjà masqué',
    "Zc7 smtp t14zc Kq-x (morceaux du mot de passe seuls)",
    "emoji \u{1F950} et moitié \ud800 seule",
  ];

  it.each(ORDINARY)("texte sans secret rendu à l'identique : %j", (text) => {
    expect(redactSmtpSecrets(text, smtpUrl())).toBe(text);
  });

  it("masquer deux fois donne le même texte qu'une fois", () => {
    const password = 'zb"secret-z';
    for (const text of [
      `${json(password)}${password.slice(1)}`,
      `a ${password} b ${encodeURIComponent(password)} c ${JSON.stringify(JSON.stringify(password))}`,
      `${smtpUrl(password)} ${USER} ${Buffer.from(password).toString("base64")}`,
      ...ORDINARY,
    ]) {
      const once = redactSmtpSecrets(text, smtpUrl(password));
      expect(redactSmtpSecrets(once, smtpUrl(password)), JSON.stringify(text)).toBe(once);
    }
  });
});

describe("T14zc \u2014 safeMessage : moitié d'emoji écrite `\\ud800` dans le JSON d'un objet sans prototype", () => {
  const password = "secretpassword42";

  it("moitié haute ou basse glissée dans le mot de passe : masqué", async () => {
    for (const half of ["\ud800", "\udfff", "\ud83d", "\ude00"]) {
      const detail = await loggedDetail(bare({ msg: `auth secretpass${half}word42` }), env(password));
      expect(detail).toBe('{"msg":"auth ***"}');
    }
  });

  it("moitiés inoffensives : détail inchangé (moitié échappée visible, comme avant)", async () => {
    const thrown = bare({ msg: "a\ud800b \udc00 fin" });
    const detail = await loggedDetail(thrown, env(password));
    expect(detail).toBe(logValue(JSON.stringify(thrown), 500));
    expect(detail).toContain("\\\\ud800");
  });

  it("texte littéral « \\ud800 » (barre oblique tapée) au milieu du mot de passe : pas une moitié, rien de retiré", async () => {
    const thrown = bare({ msg: "auth secretpass\\ud800word42" });
    const detail = await loggedDetail(thrown, env(password));
    expect(detail).toBe(logValue(JSON.stringify(thrown), 500));
  });

  it("emoji complet glissé dans le mot de passe : gardé, aucun identifiant reconnu (comme pour une Error)", async () => {
    const thrown = bare({ msg: "auth secretpass\u{1F600}word42" });
    const detail = await loggedDetail(thrown, env(password));
    expect(detail).toBe('{"msg":"auth secretpass\u{1F600}word42"}');
    expect(await loggedDetail(new Error("auth secretpass\u{1F600}word42"), env(password))).toBe(
      "Error: auth secretpass\u{1F600}word42",
    );
  });
});
