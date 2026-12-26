// QA T14zc : détail des lignes « E-mail d'alerte … » du journal du worker
// (`safeMessage`), moitiés d'emoji écrites `\ud800` dans le JSON d'un objet
// levé sans prototype. Parité avec une `Error` quel que soit le nombre de
// barres obliques avant la moitié, texte tapé « \ud800 » jamais pris pour une
// moitié, paire complète gardée, moitié hors secret gardée, texte long.
// Base factice qui échoue : aucun envoi, adresses example.com uniquement.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { logValue } from "./log-text";
import { createAlertNotifier, type AlertMailer } from "./notify";

const USER = "alertes-qa-zc@example.com";
const env = (password: string) => ({
  ALERT_SMTP_URL: `smtps://${encodeURIComponent(USER)}:${encodeURIComponent(password)}@smtp.example.com:465`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";
const mailer: AlertMailer = { send: async () => undefined };
const bare = (fields: Record<string, unknown>) => Object.assign(Object.create(null) as object, fields);
const BS = "\\";

async function loggedDetail(error: unknown, vars: Record<string, string>): Promise<string> {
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

function expectNoPiece(out: string, secret: string, min = 5) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("QA T14zc — moitié échappée précédée de barres obliques", () => {
  it.each([0, 1, 2, 3, 4])(
    "%i barre(s) oblique(s) dans le mot de passe juste avant la moitié : masqué, comme pour une Error",
    async (k) => {
      const password = `secretpass${BS.repeat(k)}word42`;
      const msg = `auth secretpass${BS.repeat(k)}\ud800word42`;
      expect(await loggedDetail(new Error(msg), env(password))).toBe("Error: auth ***");
      const detail = await loggedDetail(bare({ msg }), env(password));
      expect(detail).toBe('{"msg":"auth ***"}');
      expectNoPiece(detail, "secretpass");
      expectNoPiece(detail, "word42", 6);
    },
  );

  it.each([0, 1, 2, 3])(
    "%i barre(s) oblique(s) puis le texte tapé « \\ud800 » : pas une moitié, détail inchangé",
    async (k) => {
      // Le mot de passe n'est PAS dans le texte (il y a « \ud800 » tapé au milieu) : rien à masquer.
      const thrown = bare({ msg: `auth secretpass${BS.repeat(k)}${BS}ud800word42` });
      const detail = await loggedDetail(thrown, env("secretpassword42"));
      expect(detail).toBe(logValue(JSON.stringify(thrown), 500));
    },
  );

  it("moitié basse précédée d'une moitié haute tapée (« \\ud83d » texte + vraie moitié basse) : traitée", async () => {
    const password = "secretpassword42";
    const thrown = bare({ msg: `auth secretpass${BS}ud83d\ude00word42` });
    // JSON : `\\ud83d\ude00` (barre oblique échappée, « ud83d », moitié basse) : la moitié basse est isolée.
    const detail = await loggedDetail(thrown, env(password));
    // Retirer la moitié ne fait pas apparaître le mot de passe (« \ud83d » tapé reste) : détail inchangé.
    expect(detail).toBe(logValue(JSON.stringify(thrown), 500));
  });
});

describe("QA T14zc — paires et moitiés hors secret", () => {
  const password = "secretpassword42";

  it("emoji complet hors secret, mot de passe en clair à côté : emoji gardé, mot de passe masqué", async () => {
    const detail = await loggedDetail(bare({ msg: `\u{1F600} auth secretpassword42 \u{1F600}` }), env(password));
    expect(detail).toBe('{"msg":"\u{1F600} auth *** \u{1F600}"}');
  });

  it("paire écrite en échappements dans un message d'Error (JSON d'un serveur PHP) : gardée telle quelle", async () => {
    const msg = `réponse {"t":"${BS}ud83d${BS}ude00"} auth secretpassword42`;
    const detail = await loggedDetail(new Error(msg), env(password));
    expect(detail).toContain(`${BS}${BS}ud83d${BS}${BS}ude00`);
    expect(detail).toContain("auth ***");
    expect(detail).not.toContain("secretpassword42");
  });

  it("moitié isolée hors secret + mot de passe en clair : moitié gardée (échappée), mot de passe masqué", async () => {
    const thrown = bare({ msg: "a\ud800 b", other: password });
    const detail = await loggedDetail(thrown, env(password));
    expect(detail).toBe(logValue(JSON.stringify({ msg: "a\ud800 b", other: "***" }), 500));
    expect(detail).toContain(`${BS}${BS}ud800`);
    expect(detail).not.toContain(password);
  });

  it("moitié dans le mot de passe ET moitié hors secret : mot de passe masqué (toutes les moitiés retirées, règle T14n)", async () => {
    const detail = await loggedDetail(bare({ a: "x\udc00y", b: "auth secretpass\ud83dword42" }), env(password));
    expect(detail).toBe('{"a":"xy","b":"auth ***"}');
  });

  it("deux moitiés dans le mot de passe, une haute et une basse séparées : masqué", async () => {
    const detail = await loggedDetail(bare({ msg: "auth secr\ud800etpass\udfffword42" }), env(password));
    expect(detail).toBe('{"msg":"auth ***"}');
  });

  it("Error dont le message est un JSON avec une moitié écrite `\\ud800` au milieu du mot de passe : masqué", async () => {
    const msg = `r\u00e9ponse ${JSON.stringify({ pass: `secretpass\ud800word42` })}`;
    expect(await loggedDetail(new Error(msg), env(password))).toBe('Error: r\u00e9ponse {"pass":"***"}');
  });

  // NON BLOQUANT (cas artificiel, hors périmètre du point (c) du brief) :
  // moitié d'emoji glissée dans le mot de passe ET texte sérialisé DEUX fois
  // (objet sans prototype dont un champ contient déjà du JSON). Au second
  // niveau, la moitié est écrite `\\ud800` (barre oblique échappée puis
  // « ud800 »), indiscernable du texte tapé « \ud800 » écrit une fois : elle
  // n'est pas retirée, le mot de passe n'apparaît pas au masquage.
  // Attendu : aucun morceau du mot de passe en clair (« *** »).
  // Obtenu : `{"body":"{\\"pass\\":\\"sec\\\\\\"retpass\\\\ud800word42\\"}"}`
  // (morceaux « sec », « retpass », « word42 » en clair, jamais le mot de passe entier).
  it.fails("moitié dans le mot de passe d'un objet imbriqué (texte JSON sérialisé deux fois) : masqué", async () => {
    const pw = 'sec"retpassword42';
    const inner = JSON.stringify({ pass: `sec"retpass\ud800word42` });
    const detail = await loggedDetail(bare({ body: inner }), env(pw));
    expectNoPiece(detail, "retpassword42");
    expect(detail).toContain("***");
  });

  it("sans e-mail configuré (pas d'identifiant) : moitiés échappées gardées, rien retiré", async () => {
    const thrown = bare({ msg: "auth secretpass\ud800word42" });
    const errors: string[] = [];
    const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
    const db = {
      transaction: async () => {
        throw thrown;
      },
    } as unknown as Database;
    await createAlertNotifier({ config: readAlertEmailConfig({}), mailer }).run({
      db,
      logger,
      now: () => new Date("2026-12-09T09:00:00Z"),
    });
    // Notificateur désactivé : il peut ne rien journaliser ; s'il journalise, la moitié reste visible.
    for (const line of errors) expect(line).toContain("ud800");
  });
});

describe("QA T14zc — texte long", () => {
  it("objet levé de ~300 Kio avec des moitiés partout : < 1 s, détail borné à 500, rien en clair", async () => {
    const password = 'Lg"pw\\t14zc-42';
    const chunk = `x\ud800 auth ${password.slice(0, 4)}\ud800${password.slice(4)} ${"y".repeat(100)} `;
    const thrown = bare({ msg: chunk.repeat(2500) });
    const t0 = performance.now();
    const detail = await loggedDetail(thrown, env(password));
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(detail.length).toBeLessThanOrEqual(500);
    expectNoPiece(detail, password);
    expect(detail).toContain("***");
  });
});
