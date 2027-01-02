// QA T14zb, tour 2 : cas limites de la forme JSON des identifiants SMTP
// (`redactSmtpSecrets`) et de la limite de `logRedactedText`.
// - Forme JSON du secret (guillemet, barre oblique inverse, contrôles,
//   caractères non ASCII, utilisateur, adresse complète) : jamais en clair,
//   même à cheval sur la 500e unité du détail.
// - Effets de bord : un secret simple ne masque rien de plus qu'avant ; un
//   message ordinaire (guillemets, barres obliques, `\t` écrits en clair) n'est
//   pas masqué ; forme JSON et forme brute côte à côte : rien en clair.
// - `logRedactedText` : limites NaN / Infinity / -Infinity → 300 ; 0, -0 et
//   négatives → vide ; limites finies inchangées.
// Aucun envoi réel, base factice qui échoue, adresses example.com uniquement.
import { describe, expect, it } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets } from "@/server/alerts/email-config";
import type { Database } from "@/server/db";
import type { Logger } from "./deps";
import { LOG_ERROR_MAX_LENGTH, logRedactedText, logValue } from "./log-text";
import { createAlertNotifier, type AlertMailer } from "./notify";

const USER = "alertes-qa2@example.com";
const PASSWORD = 'Qa9"smtp-t14zb\\Wv-x';
const smtpUrl = (password = PASSWORD, user = USER) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;
const envWith = (password = PASSWORD, user = USER, url = smtpUrl(password, user)) => ({
  ALERT_SMTP_URL: url,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});
const PREFIX = "E-mail d'alerte\u00a0: lecture des alertes impossible (";
const SUFFIX = ").";
const MAX = 500;
const mailer: AlertMailer = { send: async () => undefined };
/** Ce qui casserait une ligne de journal : contrôles, séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Forme JSON d'un texte, sans les guillemets (ce que `JSON.stringify` écrit à l'intérieur). */
const json = (text: string) => JSON.stringify(text).slice(1, -1);
/** Objet sans prototype : `String()` lève, `namedErrorText` l'écrit en JSON. */
const bare = (fields: Record<string, unknown>) => Object.assign(Object.create(null) as object, fields);

async function loggedDetail(error: unknown, vars: Record<string, string> = envWith()): Promise<string> {
  const errors: string[] = [];
  const logger: Logger = { info: () => undefined, warn: () => undefined, error: (m) => errors.push(m) };
  const db = {
    transaction: async () => {
      throw error;
    },
  } as unknown as Database;
  const config = readAlertEmailConfig(vars);
  expect(config.enabled).toBe(true);
  await createAlertNotifier({ config, mailer }).run({ db, logger, now: () => new Date("2026-12-09T09:00:00Z") });
  expect(errors).toHaveLength(1);
  const line = errors[0]!;
  expect(line.startsWith(PREFIX)).toBe(true);
  expect(line.endsWith(SUFFIX)).toBe(true);
  expect(line).not.toMatch(UNSAFE);
  const detail = line.slice(PREFIX.length, -SUFFIX.length);
  expect(detail.length).toBeLessThanOrEqual(MAX);
  // Aucune séquence d'échappement coupée en fin de détail.
  expect(/\\*$/u.exec(detail)![0].length % 2, "barre oblique orpheline en fin").toBe(0);
  expect(detail).not.toMatch(/(^|[^\\])(\\\\)*\\u[0-9a-fA-F]{0,3}$/u);
  return detail;
}

/** Aucun morceau de `secret` d'au moins `min` unités dans `out`. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

/** Aucune forme (brute, JSON, JSON de JSON, journal) d'un secret d'au moins `min` unités. */
function expectNoForm(out: string, secret: string, min = 4) {
  expectNoPiece(out, secret, min);
  expectNoPiece(out, json(secret), min);
  expectNoPiece(out, logValue(secret, 10_000), min);
}

// ---------------------------------------------------------------------------
// 1. Forme JSON du secret
// ---------------------------------------------------------------------------

describe("QA T14zb tour 2 \u2014 forme JSON des identifiants : jamais en clair", () => {
  it.each([
    ["guillemet", 'Kq"7-guillemet-zb'],
    ["barre oblique inverse", "Kq\\7-oblique-zb"],
    ["guillemet échappé littéral", 'Kq\\"7-litteral-zb'],
    ["deux barres obliques", "Kq\\\\7-double-zb"],
    ["tabulation", "Kq\t7-tab-zb"],
    ["saut de ligne", "Kq\n7-ligne-zb"],
    ["retour chariot", "Kq\r7-retour-zb"],
    ["retour arrière (\\b)", "Kq\b7-arriere-zb"],
    ["saut de page (\\f)", "Kq\f7-page-zb"],
    ["NUL", "Kq\u00007-nul-zb"],
    ["U+0001", "Kq\u00017-soh-zb"],
    ["U+001F", "Kq\u001f7-us-zb"],
    ["ESC", "Kq\u001b7-esc-zb"],
    ["DEL (non échappé par JSON)", "Kq\u007f7-del-zb"],
    ["U+0085 (non échappé par JSON)", "Kq\u00857-nel-zb"],
    ["U+2028 (non échappé par JSON)", "Kq\u20287-ls-zb"],
    ["bidi U+202E", "Kq\u202e7-bidi-zb"],
    ["tout à la fois", 'Kq"\\\t\n\u001b\u007f7-tout-zb'],
  ])("mot de passe avec %s : objet sans prototype levé, masqué ; texte en JSON dans une Error, masqué", async (_name, password) => {
    const vars = envWith(password);
    const thrown = bare({ msg: `auth ${password} pour ${USER}`, [password]: 1 });
    const fromBare = await loggedDetail(thrown, vars);
    expect(fromBare).toBe('{"msg":"auth *** pour ***","***":1}');
    expectNoForm(fromBare, password);

    // Une bibliothèque qui recopie sa configuration en JSON dans son message.
    const fromError = await loggedDetail(new Error(`config ${JSON.stringify({ user: USER, pass: password })} refusée`), vars);
    // Texte brut : les guillemets ne sont pas échappés dans le journal (seules les barres obliques sont doublées).
    expect(fromError).toBe('Error: config {"user":"***","pass":"***"} refusée');
    expectNoForm(fromError, password);
  });

  it("caractères non ASCII (accents, euro, emoji, CJK, lettre + accent combinant) : forme JSON = forme brute, masquée", async () => {
    for (const password of ["Mötdepässe-é€-zb", "Kq7-\u{1F950}\u{1F1EB}\u{1F1F7}-emoji", "\u5bc6\u7801-zb-\u00e9t\u00e9", "Kq7-e\u0301\u0301-combinant"]) {
      expect(json(password)).toBe(password);
      const vars = envWith(password);
      const detail = await loggedDetail(bare({ msg: `auth ${password}` }), vars);
      expect(detail).toBe('{"msg":"auth ***"}');
      expectNoForm(detail, password);
      const plain = await loggedDetail(new Error(`auth ${password} refusé`), vars);
      expect(plain).toBe("Error: auth *** refusé");
    }
  });

  it("utilisateur avec guillemet, barre oblique et caractère de contrôle : formes brute, encodée et JSON masquées", async () => {
    const user = 'qa"zb\\x\u0001@example.com';
    const password = "Simple-mdp-qa2-Wv";
    const vars = envWith(password, user);
    const thrown = bare({ user, encoded: encodeURIComponent(user), pass: password });
    const detail = await loggedDetail(thrown, vars);
    expect(detail).toBe('{"user":"***","encoded":"***","pass":"***"}');
    expectNoForm(detail, user);
    expectNoPiece(detail, encodeURIComponent(user));
    const fromError = await loggedDetail(new Error(`login ${JSON.stringify(user)} / ${user}`), vars);
    expect(fromError).toBe('Error: login "***" / ***');
  });

  it("adresse complète écrite à la main avec un guillemet brut : forme brute et forme JSON de l'adresse masquées", async () => {
    const url = 'smtps://qa2:Pw"brut-secret-zb@smtp.example.com:465';
    const vars = envWith(undefined, undefined, url);
    const detail = await loggedDetail(new Error(`connexion ${JSON.stringify({ url })} puis ${url}`), vars);
    expect(detail).toBe('Error: connexion {"url":"***"} puis ***');
    expectNoForm(detail, url, 12);
    expectNoForm(detail, 'Pw"brut-secret-zb');
    const fromBare = await loggedDetail(bare({ url }), vars);
    expect(fromBare).toBe('{"url":"***"}');
  });

  it("forme JSON du mot de passe à cheval sur la 500e unité (objet sans prototype) : aucun morceau en clair, coupe à 500", async () => {
    const head = '{"msg":"';
    const secretJson = json(PASSWORD);
    for (let k = MAX - head.length - secretJson.length - 3; k <= MAX - head.length + 3; k++) {
      const detail = await loggedDetail(bare({ msg: `${"x".repeat(k)}${PASSWORD} fin` }));
      const full = `${head}${"x".repeat(k)}*** fin"}`;
      expect(detail, `k = ${k}`).toBe(full.slice(0, MAX));
      expectNoForm(detail, PASSWORD);
    }
  });

  it("forme JSON à cheval sur la 500e unité dans une Error, précédée d'un ESC et d'un bidi : aucun morceau en clair", async () => {
    const head = "Error: ";
    const secretJson = json(PASSWORD);
    for (let k = MAX - head.length - secretJson.length - 14; k <= MAX - head.length + 2; k++) {
      const detail = await loggedDetail(new Error(`${"x".repeat(k)}\u001b\u202e${secretJson}\u001b fin`));
      expectNoForm(detail, PASSWORD);
      expect(`${head}${"x".repeat(k)}\\u001b\\u202e***\\u001b fin`.startsWith(detail), `k = ${k}`).toBe(true);
    }
  });

  it("utilisateur et adresse complète en JSON, juste avant la limite et à cheval dessus : rien en clair", async () => {
    const url = smtpUrl();
    for (const k of [400, 450, 470, 480, 490, 495]) {
      const detail = await loggedDetail(new Error(`${"y".repeat(k)}${JSON.stringify({ u: USER, url, p: PASSWORD })}`));
      expectNoForm(detail, PASSWORD);
      expectNoPiece(detail, USER, 6);
      expectNoPiece(detail, url, 6);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Effets de bord du masquage JSON
// ---------------------------------------------------------------------------

describe("QA T14zb tour 2 \u2014 masquage JSON : pas de sur-masquage, pas de fuite au chevauchement", () => {
  const ORDINARY = 'Erreur "réseau" C:\\chemin\\a \\"cité\\" \\t \\u001b \\\\ {"code":535,"texte":"refus \\"auth\\""} Qa9 smtp t14zb';

  it("secret simple (sans guillemet, barre oblique ni contrôle) : forme JSON identique, masquage inchangé", () => {
    const password = "Simple-mdp-t14zb-42";
    const url = smtpUrl(password);
    expect(json(password)).toBe(password);
    expect(json(USER)).toBe(USER);
    expect(json(url)).toBe(url);
    // Message ordinaire : rien n'est masqué.
    expect(redactSmtpSecrets(ORDINARY, url)).toBe(ORDINARY);
    // Avec les secrets : exactement le masquage des formes brutes et encodées.
    const text = `${ORDINARY} ${url} ${USER} ${encodeURIComponent(USER)} ${password} ${JSON.stringify(password)}`;
    expect(redactSmtpSecrets(text, url)).toBe(`${ORDINARY} *** *** *** *** "***"`);
  });

  it("secret avec guillemet et barre oblique : un message ordinaire qui contient des \\\" et des \\\\ n'est pas masqué", () => {
    const url = smtpUrl();
    expect(redactSmtpSecrets(ORDINARY, url)).toBe(ORDINARY);
    // Les morceaux du mot de passe seuls (« Qa9 », « smtp-t14zb ») ne sont pas des secrets.
    expect(redactSmtpSecrets('Qa9 "smtp-t14zb" Wv-x Qa9\\" \\Wv', url)).toBe('Qa9 "smtp-t14zb" Wv-x Qa9\\" \\Wv');
  });

  it("safeMessage, secret simple, objet sans prototype ordinaire : même détail que le journal habituel (rien de masqué)", async () => {
    const password = "Simple-mdp-t14zb-42";
    const thrown = bare({ code: 535, texte: 'refus "auth" C:\\chemin\t\u001b', liste: ["a", "b\\c"] });
    const detail = await loggedDetail(thrown, envWith(password));
    expect(detail).not.toContain("***");
    expect(detail).toBe(logValue(JSON.stringify(thrown), MAX));
  });

  it("forme JSON et forme brute côte à côte, dans les deux ordres, collées ou séparées : rien en clair", async () => {
    const secretJson = json(PASSWORD);
    for (const text of [
      `${secretJson}${PASSWORD}`,
      `${PASSWORD}${secretJson}`,
      `${secretJson} ${PASSWORD}`,
      `${PASSWORD}\u001b${secretJson}`,
      `${secretJson}${secretJson}${PASSWORD}${PASSWORD}`,
      `"${secretJson}"${PASSWORD}"`,
    ]) {
      const redacted = redactSmtpSecrets(text, smtpUrl());
      expectNoForm(redacted, PASSWORD);
      const detail = await loggedDetail(new Error(text));
      expectNoForm(detail, PASSWORD);
    }
    // Objet sans prototype : la forme brute devient la forme JSON (un texte qui
    // contiendrait déjà la forme JSON serait sérialisé deux fois : cas du
    // défaut « JSON dans JSON » plus bas).
    for (const thrown of [
      bare({ t: `${PASSWORD}${PASSWORD}` }),
      bare({ a: PASSWORD, [PASSWORD]: PASSWORD }),
      bare({ t: `${PASSWORD}\u001b${PASSWORD}`, n: { p: PASSWORD } }),
    ]) {
      const fromBare = await loggedDetail(thrown);
      expectNoForm(fromBare, PASSWORD);
    }
  });

  // Corrigé en T14zc (toutes les plages repérées, leur union masquée par un seul
  // `***`). Ancien défaut (cause antérieure à T14zb, présente depuis
  // T14n pour toute occurrence qui se chevauche) : `redactSmtpSecrets` remplace
  // chaque forme l'une après l'autre avec `split`/`join`, des plus longues aux
  // plus courtes. Quand la forme JSON (plus longue) et la forme brute du mot de
  // passe se CHEVAUCHENT (le dernier caractère de l'une est le premier de
  // l'autre), la forme JSON est retirée en premier et emporte ce caractère
  // commun : le reste de la forme brute n'est plus reconnu et sort en clair.
  // Scénario : mot de passe `zb"secret-z` (commence et finit par « z »), texte
  // `zb\"secret-z` suivi de `b"secret-z` (qui forme avec le « z » final le mot
  // de passe brut). Attendu : aucun morceau du mot de passe. Obtenu :
  // `***b"secret-z` (10 caractères du mot de passe en clair). Même cause avec
  // la forme brute seule : `zb"secret-zb"secret-z` → `***b"secret-z`. Le texte
  // doit déjà contenir le mot de passe deux fois imbriqué : improbable dans un
  // message d'erreur SMTP. Piste : repérer toutes les plages couvertes par une
  // forme (chevauchements compris) puis remplacer leur union par `***`.
  it("[corrigé en T14zc] forme JSON et forme brute qui se chevauchent d'un caractère : aucun morceau en clair", () => {
    const password = 'zb"secret-z';
    const url = smtpUrl(password);
    const text = `${json(password)}${password.slice(1)}`;
    expect(text).toContain(password);
    const redacted = redactSmtpSecrets(text, url);
    expectNoPiece(redacted, password);
  });

  // Corrigé en T14zc (formes JSON successives masquées, 3 niveaux au plus).
  // Ancien défaut : le masquage couvrait la forme JSON d'un
  // secret, pas la forme JSON de cette forme JSON. Un texte sérialisé DEUX fois
  // (réponse JSON recopiée dans un champ texte d'un objet levé, ou dans le
  // message d'une Error) écrit le guillemet du mot de passe `\\\"` et sa barre
  // oblique `\\\\` : ni la forme brute ni la forme JSON ne s'y retrouvent.
  // Attendu : aucun morceau du mot de passe. Obtenu (Error) :
  // `Error: {"body":"{\\"pass\\":\\"Qa9\\\\\\"smtp-t14zb\\\\\\\\Wv-x\\"}"}`
  // (barres obliques doublées par le journal ; « smtp-t14zb » et « Wv-x » en
  // clair). Seulement pour un mot de passe qui
  // contient `"`, `\` ou un caractère de contrôle (un mot de passe simple est
  // masqué à toute profondeur). Piste : masquer aussi les formes JSON
  // successives tant qu'elles diffèrent (2 ou 3 niveaux suffisent).
  it("[corrigé en T14zc] texte sérialisé deux fois (JSON dans JSON) : aucun morceau du mot de passe en clair", async () => {
    const twice = JSON.stringify(JSON.stringify({ pass: PASSWORD }));
    const detail = await loggedDetail(new Error(`{"body":${twice}}`));
    expectNoPiece(detail, PASSWORD);
    expectNoPiece(detail, json(json(PASSWORD)));
  });

  it("témoin : mot de passe simple sérialisé deux ou trois fois : masqué à toute profondeur", async () => {
    const password = "Simple-mdp-t14zb-42";
    const thrice = JSON.stringify(JSON.stringify(JSON.stringify({ pass: password })));
    const detail = await loggedDetail(new Error(thrice), envWith(password));
    expectNoPiece(detail, password);
    expect(detail).toContain("***");
  });

  // Corrigé en T14zc (moitiés écrites `\ud800` en JSON traitées comme les
  // vraies moitiés). Ancien défaut : T14n retire les moitiés d'emoji isolées
  // glissées AU MILIEU d'un identifiant pour qu'elles ne le cachent pas au
  // masquage (`Error: secretpass\ud800word42` → `Error: ***`). Pour un objet
  // sans prototype, `namedErrorText` écrit la moitié en JSON, sous la forme du
  // texte `\ud800` (6 caractères ASCII) : `removeLoneSurrogates` ne la voit
  // plus, l'identifiant reste coupé en deux et sort en clair. Attendu (comme
  // pour une Error) : `{"msg":"auth ***"}`. Obtenu :
  // `{"msg":"auth secretpass\\ud800word42"}`. Il faut un objet sans prototype
  // levé ET une moitié d'emoji glissée dans le mot de passe : très improbable.
  it("[corrigé en T14zc] objet sans prototype, moitié d'emoji glissée au milieu du mot de passe : masqué comme pour une Error", async () => {
    const password = "secretpassword42";
    const vars = envWith(password);
    expect(await loggedDetail(new Error(`auth secretpass\ud800word42`), vars)).toBe("Error: auth ***");
    const detail = await loggedDetail(bare({ msg: "auth secretpass\ud800word42" }), vars);
    expectNoPiece(detail, password, 5);
  });
});

// ---------------------------------------------------------------------------
// 3. logRedactedText : limites non finies, nulles, négatives
// ---------------------------------------------------------------------------

describe("QA T14zb tour 2 \u2014 logRedactedText : limites", () => {
  const same = (text: string) => text;
  const LONG = `${"a".repeat(298)}\u001b${"b".repeat(400)}`;
  const NON_FINITE = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

  it.each(NON_FINITE)("limite %s : 300 unités au plus, sans « … », sans couper l'échappement à la frontière", (max) => {
    // 298 « a » + `\u001b` (6 unités) dépasserait 300 : l'échappement est retiré entier.
    expect(logRedactedText(LONG, max, same)).toBe("a".repeat(298));
    expect(logRedactedText(`${"a".repeat(294)}\u001b${"b".repeat(10)}`, max, same)).toBe(`${"a".repeat(294)}\\u001b`);
    expect(logRedactedText(`${"a".repeat(297)}\u{1F1EB}\u{1F1F7}`, max, same)).toBe("a".repeat(297));
    expect(logRedactedText(`${"a".repeat(296)}\u{1F1EB}\u{1F1F7}z`, max, same)).toBe(`${"a".repeat(296)}\u{1F1EB}\u{1F1F7}`);
    expect(logRedactedText("x".repeat(5000), max, same)).toHaveLength(LOG_ERROR_MAX_LENGTH);
    expect(logRedactedText("", max, same)).toBe("");
    expect(logRedactedText("court\u202e", max, same)).toBe("court\\u202e");
  });

  it.each(NON_FINITE)("limite %s : secret masqué à cheval sur la 300e unité, jamais en clair", (max) => {
    const secret = "Secret-a-cheval-zb";
    const redact = (escaped: string) => escaped.split(secret).join("***");
    for (let k = 270; k <= 300; k++) {
      const out = logRedactedText(`${"a".repeat(k)}${secret}${"b".repeat(50)}`, max, redact);
      expect(out.length).toBeLessThanOrEqual(LOG_ERROR_MAX_LENGTH);
      expectNoPiece(out, secret);
      expect(`${"a".repeat(k)}***${"b".repeat(50)}`.startsWith(out)).toBe(true);
    }
  });

  it("limites 0, -0, négatives (finies) : résultat vide, sans « … », sans appeler la coupe par défaut", () => {
    for (const max of [0, -0, -1, -3, -1e9, Number.MIN_SAFE_INTEGER, -Number.MAX_VALUE]) {
      expect(logRedactedText("abc", max, same)).toBe("");
      expect(logRedactedText(LONG, max, same)).toBe("");
      expect(logRedactedText("", max, same)).toBe("");
    }
  });

  it("limites finies inchangées : fractionnaire (2.5 → 2 unités), petite, très grande", () => {
    expect(logRedactedText("abc", 2.5, same)).toBe("ab");
    expect(logRedactedText("ab\u001bcd", 3, same)).toBe("ab");
    expect(logRedactedText("ab\u001bcd", 8, same)).toBe("ab\\u001b");
    expect(logRedactedText("a\u{1F1EB}\u{1F1F7}b", 4, same)).toBe("a");
    for (const max of [Number.MAX_VALUE, Number.MAX_SAFE_INTEGER, 1e9]) {
      expect(logRedactedText(LONG, max, same)).toBe(`${"a".repeat(298)}\\u001b${"b".repeat(400)}`);
    }
  });

  it("limite qui n'est pas un nombre (appelant JavaScript non typé) : 300, ne lève pas", () => {
    for (const max of ["10", null, undefined, {}, [5]] as unknown as number[]) {
      expect(() => logRedactedText(LONG, max, same)).not.toThrow();
      expect(logRedactedText(LONG, max, same)).toBe(logRedactedText(LONG, LOG_ERROR_MAX_LENGTH, same));
    }
  });

  it("la fonction de masquage reçoit le texte ENTIER échappé, une seule fois, quelle que soit la limite", () => {
    for (const max of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 10]) {
      const seen: string[] = [];
      logRedactedText(`début\u001b${"z".repeat(1000)}`, max, (escaped) => {
        seen.push(escaped);
        return escaped;
      });
      expect(seen).toEqual([`début\\u001b${"z".repeat(1000)}`]);
    }
  });
});
