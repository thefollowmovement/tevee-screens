// T144 : détail d'erreur SMTP (`safeEmailError`, `redactSmtpSecrets`). Le mot
// de passe est masqué même renvoyé avec d'autres espaces :
// (a) secret qui contient une insécable, renvoyé avec une espace ordinaire ;
// (b) secret à deux espaces de suite, renvoyé avec une seule ;
// (c) objet sans prototype (texte JSON) : retour à la ligne écrit `\n` (deux
//     caractères) au milieu du secret ;
// (d) secret qui contient une fine insécable, renvoyée suivie d'un retour à la ligne.
// Témoins : texte sans secret inchangé (ses `\n` compris), `\\n` (barre
// oblique échappée puis « n ») jamais pris pour un retour à la ligne, mot de
// passe sans espace inchangé. Et `oneLine` : caractères de contrôle C1 (NEL
// U+0085, U+009B…) → une espace dans l'objet et le corps de l'e-mail d'alerte.
// Faux transport, aucune connexion ; adresses example.com seulement.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig, redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { alertTypeLabel, JOB_FAILED_ALERT } from "@/server/alerts/types";
import { alerts, clients } from "@/server/db/schema";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { createAlertNotifier, safeEmailError, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const USER = "alertes-t144@example.com";
const BS = "\\";
/** Réglage actif (type rétréci : `smtpUrl` lisible). */
const configFor = (encodedPassword: string): Extract<AlertEmailConfig, { enabled: true }> => {
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: `smtps://${encodeURIComponent(USER)}:${encodedPassword}@smtp.example.com:465`,
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  if (!config.enabled) throw new Error(config.reason);
  return config;
};
const detail = (message: string, config: AlertEmailConfig) => safeEmailError(new Error(message), config);
/** Objet sans prototype : `namedErrorText` l'écrit en JSON. */
const bare = (fields: Record<string, unknown>) => Object.assign(Object.create(null) as object, fields);

/** Aucun morceau de `secret` d'au moins `min` unités dans `out`. */
function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("(a) secret qui contient une insécable, renvoyé avec une espace ordinaire", () => {
  const config = configFor("Mot%C2%A0clair-qa2");
  const password = `Mot${NBSP}clair-qa2`;

  it("le réglage lit bien l'insécable dans le mot de passe", () => {
    expect(decodeURIComponent(new URL(config.smtpUrl).password)).toBe(password);
  });

  it.each([
    ["espace ordinaire", "Mot clair-qa2"],
    ["fine insécable", `Mot${NNBSP}clair-qa2`],
    ["tabulation", "Mot\tclair-qa2"],
  ])("renvoyé avec une %s : masqué", (_name, echoed) => {
    const out = detail(`535 auth ${echoed} refusée`, config);
    expect(out).toBe("Error: 535 auth *** refusée");
    expectNoPiece(out, password);
    expectNoPiece(out, "Mot clair-qa2");
  });

  it("renvoyé avec une espace ordinaire dans un objet sans prototype (JSON) : masqué", () => {
    const out = safeEmailError(bare({ msg: "auth Mot clair-qa2 refusée" }), config);
    expect(out).toBe('{"msg":"auth *** refusée"}');
    expectNoPiece(out, "Mot clair-qa2");
  });
});

describe("(b) secret à deux espaces de suite, renvoyé avec une seule", () => {
  const config = configFor("Mot%20%20double-qa2");
  const password = "Mot  double-qa2";

  it.each([
    ["une espace ordinaire", "Mot double-qa2"],
    ["une insécable", `Mot${NBSP}double-qa2`],
    ["trois espaces", "Mot   double-qa2"],
  ])("renvoyé avec %s : masqué", (_name, echoed) => {
    const out = detail(`535 auth ${echoed} refusée`, config);
    expect(out).toBe("Error: 535 auth *** refusée");
    expectNoPiece(out, password);
    expectNoPiece(out, "Mot double-qa2");
  });

  it("utilisateur et mot de passe renvoyés côte à côte : un seul masquage", () => {
    expect(detail(`auth ${USER} Mot double-qa2`, config)).toBe("Error: auth *** ***");
  });
});

describe("(c) objet sans prototype (texte JSON) : `\\n` écrit sur deux caractères au milieu du secret", () => {
  const config = configFor("Mot%20de%20passe-qa2");

  it.each([
    ["\\n", "auth Mot\nde passe-qa2 refusée"],
    ["\\r\\n", "auth Mot\r\nde passe-qa2 refusée"],
    ["\\t", "auth Mot\tde\tpasse-qa2 refusée"],
    ["insécable puis \\n", `auth Mot${NBSP}\nde passe-qa2 refusée`],
    ["espace, \\n, fine insécable", `auth Mot \n${NNBSP}de passe-qa2 refusée`],
  ])("%s : masqué", (_name, msg) => {
    const out = safeEmailError(bare({ msg }), config);
    expect(out).toBe('{"msg":"auth *** refusée"}');
    expectNoPiece(out, "Mot de passe-qa2");
  });

  it("retours à la ligne hors du secret : gardés tels quels (`\\n` écrit en JSON)", () => {
    const out = safeEmailError(bare({ msg: "ligne 1\nauth Mot\nde passe-qa2\nfin" }), config);
    expect(out).toBe(`{"msg":"ligne 1${BS}${BS}nauth ***${BS}${BS}nfin"}`);
    expectNoPiece(out, "Mot de passe-qa2");
  });

  it("secret qui contient lui-même un retour à la ligne, renvoyé avec \\r\\n dans le JSON : masqué", () => {
    const withNewline = configFor("Mot%0Aligne-qa2");
    const out = safeEmailError(bare({ msg: "auth Mot\r\nligne-qa2 refusée" }), withNewline);
    expect(out).toBe('{"msg":"auth *** refusée"}');
    expectNoPiece(out, "ligne-qa2");
  });

  it("JSON dans JSON : `\\n` du texte intérieur écrit `\\\\n` (barre oblique échappée), pas un retour à la ligne", () => {
    // Limite écrite dans docs/decisions.md : seul le premier niveau de JSON est lu ainsi.
    const out = redactSmtpSecrets(JSON.stringify(JSON.stringify({ m: "Mot\nde passe-qa2" })), config.smtpUrl);
    expect(out).toBe(JSON.stringify(JSON.stringify({ m: "Mot\nde passe-qa2" })));
  });
});

describe("(d) secret qui contient une fine insécable, renvoyée suivie d'un retour à la ligne", () => {
  const config = configFor("Mot%E2%80%AFsecret-qa2");
  const password = `Mot${NNBSP}secret-qa2`;

  it.each([
    ["dans le message d'une erreur", () => detail(`auth Mot${NNBSP}\nsecret-qa2 refusée`, config), "Error: auth *** refusée"],
    ["dans un objet sans prototype (JSON)", () => safeEmailError(bare({ msg: `auth Mot${NNBSP}\nsecret-qa2 refusée` }), config), '{"msg":"auth *** refusée"}'],
    ["avec U+2028 au lieu du retour à la ligne", () => detail(`auth Mot${NNBSP}\u2028secret-qa2 refusée`, config), "Error: auth *** refusée"],
  ])("%s : masqué", (_name, run, expected) => {
    const out = run();
    expect(out).toBe(expected);
    expectNoPiece(out, password);
    expectNoPiece(out, "secret-qa2");
  });
});

describe("témoins : rien d'autre ne change", () => {
  const config = configFor("Mot%20de%20passe-qa2");

  it("texte JSON avec `\\n`, `\\r`, `\\t` sans secret : inchangé", () => {
    const thrown = bare({ msg: "ligne 1\nligne 2\r\n\tfin", code: 535 });
    expect(safeEmailError(thrown, config)).toBe(`{"msg":"ligne 1${BS}${BS}nligne 2${BS}${BS}r${BS}${BS}n${BS}${BS}tfin","code":535}`);
    const json = JSON.stringify({ msg: "ligne 1\nligne 2\r\n\tfin" });
    expect(redactSmtpSecrets(json, config.smtpUrl)).toBe(json);
  });

  it("`\\\\n` (barre oblique échappée puis « n ») : jamais pris pour un retour à la ligne, texte inchangé", () => {
    // Le serveur renvoie « Mot\nde passe-qa2 » avec une vraie barre oblique : ce n'est pas le secret.
    const thrown = bare({ msg: `auth Mot${BS}nde passe-qa2` });
    expect(safeEmailError(thrown, config)).toBe(`{"msg":"auth Mot${BS.repeat(4)}nde passe-qa2"}`);
    const json = JSON.stringify({ msg: `auth Mot${BS}nde passe-qa2` });
    expect(redactSmtpSecrets(json, config.smtpUrl)).toBe(json);
  });

  it("`\\\\n` : un secret « barre oblique puis espace » n'est pas retrouvé à tort dans « barre oblique puis n »", () => {
    // Lue sans la parité, `\\n` deviendrait « \ » + espace et ressemblerait au secret.
    const withBackslash = configFor("Mot%5C%20de-qa2");
    expect(decodeURIComponent(new URL(withBackslash.smtpUrl).password)).toBe(`Mot${BS} de-qa2`);
    const json = JSON.stringify({ msg: `auth Mot${BS}nde-qa2` });
    expect(redactSmtpSecrets(json, withBackslash.smtpUrl)).toBe(json);
    // Le même secret, vraiment coupé par un retour à la ligne (`\\` puis `\n`) : masqué.
    const cut = JSON.stringify({ msg: `auth Mot${BS}\nde-qa2` });
    expect(cut).toBe(`{"msg":"auth Mot${BS}${BS}${BS}nde-qa2"}`);
    expect(redactSmtpSecrets(cut, withBackslash.smtpUrl)).toBe('{"msg":"auth ***"}');
  });

  it("secret qui contient « barre oblique puis n » : masqué d'un seul tenant, en clair comme en JSON", () => {
    const literal = configFor("Zb%5Cnqa2-litteral");
    const password = `Zb${BS}nqa2-litteral`;
    expect(decodeURIComponent(new URL(literal.smtpUrl).password)).toBe(password);
    expect(detail(`auth ${password} refusée`, literal)).toBe("Error: auth *** refusée");
    expect(safeEmailError(bare({ msg: `auth ${password} refusée` }), literal)).toBe('{"msg":"auth *** refusée"}');
    expectNoPiece(safeEmailError(bare({ msg: `auth ${password} refusée` }), literal), "nqa2-litteral");
  });

  it("mot de passe sans espace : masqué comme avant, et pas retrouvé dans un texte où une espace le coupe", () => {
    const plain = configFor("SansEspace-qa2");
    expect(detail("auth SansEspace-qa2 refusée", plain)).toBe("Error: auth *** refusée");
    expect(safeEmailError(bare({ msg: "auth\nSansEspace-qa2\nfin" }), plain)).toBe(`{"msg":"auth${BS}${BS}n***${BS}${BS}nfin"}`);
    expect(detail(`auth ${Buffer.from("SansEspace-qa2").toString("base64")}`, plain)).toBe("Error: auth ***");
    expect(detail("auth Sans Espace-qa2 refusée", plain)).toBe("Error: auth Sans Espace-qa2 refusée");
    expect(detail("auth Sans\nEspace-qa2 refusée", plain)).toBe("Error: auth Sans Espace-qa2 refusée");
  });

  it("secret qui commence ou finit par une espace : les espaces voisines du texte ne sont pas masquées", () => {
    const edges = configFor("%20Bord-qa2%20").smtpUrl;
    expect(redactSmtpSecrets("auth  Bord-qa2  refusée", edges)).toBe("auth *** refusée");
    expect(redactSmtpSecrets(`auth${NBSP}Bord-qa2\nrefusée`, edges)).toBe(`auth${NBSP}***\nrefusée`);
    expect(redactSmtpSecrets("auth Bord-qa2refusée", edges)).toBe("auth Bord-qa2refusée");
  });

  it("texte sans secret : rendu tel quel par `redactSmtpSecrets`, espaces et insécables comprises", () => {
    const text = `Erreur${NBSP}: a  b\n\tc${NNBSP}! ${BS}${BS}n ${BS}n fin`;
    expect(redactSmtpSecrets(text, config.smtpUrl)).toBe(text);
  });

  it("lien d'invitation (`extraSecrets`, T107a) toujours masqué à côté d'un secret SMTP aux espaces resserrées", () => {
    const link = "https://ecrans.example.com/invitation/jeton-t144-abcdef";
    const out = safeEmailError(new Error(`refus ${link} Mot\nde passe-qa2`), config, [link, "jeton-t144-abcdef"]);
    expect(out).toBe("Error: refus … ***");
  });
});

describe("textes de plusieurs Mo, mot de passe qui contient une espace (vue de recherche construite) : < 2 s", () => {
  const spaced = configFor("Mot%20de%20passe-qa2").smtpUrl;

  it("8 Mo d'un seul caractère : rendu tel quel, pas d'explosion mémoire (tas gardé après l'appel < +150 Mo ; le pic pendant l'appel n'est pas mesuré)", () => {
    const text = "a".repeat(8 * 1024 * 1024);
    const before = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, spaced);
    const peak = Math.max(before, process.memoryUsage().heapUsed);
    expect(out).toBe(text);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(peak - before).toBeLessThan(150 * 1024 * 1024);
  });

  it("4 Mo de « a » + espace (deux millions de suites, aucun secret) : rendu tel quel", () => {
    const text = "a ".repeat(2 * 1024 * 1024);
    const t0 = performance.now();
    expect(redactSmtpSecrets(text, spaced)).toBe(text);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("4 Mo de secrets coupés par `\\n` et des insécables, entre des suites d'espaces : chacun masqué, le reste inchangé", () => {
    const piece = `ok Mot${BS}nde${NBSP}passe-qa2 x  y\t\n`;
    const count = Math.ceil((4 * 1024 * 1024) / piece.length);
    const t0 = performance.now();
    const out = redactSmtpSecrets(piece.repeat(count), spaced);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(out).toBe("ok *** x  y\t\n".repeat(count));
  });
});

describe("e-mail d'alerte : caractères de contrôle C1 (NEL U+0085, U+009B…) → une espace, dans l'objet et le corps", () => {
  let b: Bench;
  let sent: AlertMail[] = [];
  beforeEach(async () => {
    b = await createBench({ jobRetryBaseMs: 0 });
    sent = [];
  }, 60_000);
  afterEach(async () => {
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: "smtp://127.0.0.1:2525",
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  const mailer = { send: async (mail: AlertMail) => void sent.push(mail) };

  it("NEL et U+009B dans le nom du client et le détail : une espace ; insécable seule gardée", async () => {
    await b.handle.db
      .update(clients)
      .set({ name: `Chez Lou${NBSP}!\u0085Bcc: x@example.com\u009b31m\u0080\u009fFin` })
      .where(eq(clients.id, b.ids.A));
    await b.handle.db.insert(alerts).values({
      clientId: b.ids.A,
      type: JOB_FAILED_ALERT,
      level: "warning",
      targetType: "job",
      targetId: "tache-c1",
      details: { jobId: "tache-c1", jobType: "publish" },
      message: `Détail${NBSP}: a\u0085b\u009b2Jc \u0085 d${NBSP}e`,
    });
    expect(await createAlertNotifier({ config, mailer, appUrl: "http://localhost:3000/" }).run(b.deps)).toEqual({ sent: 1 });
    expect(sent).toHaveLength(1);
    const name = `Chez Lou${NBSP}! Bcc: x@example.com 31m Fin`;
    expect(sent[0]!.subject).toBe(`[Tevee Screens] ${alertTypeLabel(JOB_FAILED_ALERT)} — ${name}`);
    expect(sent[0]!.text).toContain(`• ${alertTypeLabel(JOB_FAILED_ALERT)} — ${name}\n`);
    expect(sent[0]!.text).toContain(`\n  Détail${NBSP}: a b 2Jc d${NBSP}e\n`);
    for (const text of [sent[0]!.subject, sent[0]!.text]) expect(text).not.toMatch(/[\u0080-\u009f]/);
  });
});
