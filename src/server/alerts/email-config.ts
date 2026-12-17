// Réglage de l'e-mail d'alerte envoyé à l'équipe Tevee (T12).
//
// Trois variables d'environnement, toutes nécessaires (sinon l'envoi est
// désactivé, sans aucune tentative) :
// - ALERT_SMTP_URL : serveur d'envoi, ex. smtps://utilisateur:motdepasse@smtp.example.com:465
//   (ou smtp://…:587 avec STARTTLS). Contient un secret : jamais journalisé.
// - ALERT_EMAIL_TO : destinataire(s), séparés par des virgules ;
// - ALERT_EMAIL_FROM : expéditeur.
// Lu par le worker seulement ; il note en base si l'envoi est réglé et s'il
// marche, et les pages lisent cet état (`service_state`, T66, T73).

export type AlertEmailConfig =
  | {
      enabled: true;
      smtpUrl: string;
      to: string[];
      from: string;
      /** Serveur d'envoi sans identifiants (hôte:port), pour les journaux. */
      server: string;
    }
  | { enabled: false; reason: string };

const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Lit et vérifie la configuration ; ne lève jamais d'erreur (configuration invalide = désactivé, avec la raison). */
export function readAlertEmailConfig(env: Record<string, string | undefined> = process.env): AlertEmailConfig {
  const smtpUrl = env.ALERT_SMTP_URL?.trim() ?? "";
  const toRaw = env.ALERT_EMAIL_TO?.trim() ?? "";
  const from = env.ALERT_EMAIL_FROM?.trim() ?? "";
  if (!smtpUrl && !toRaw && !from) {
    return { enabled: false, reason: "ALERT_SMTP_URL, ALERT_EMAIL_TO et ALERT_EMAIL_FROM ne sont pas renseignés" };
  }
  const missing = [
    !smtpUrl && "ALERT_SMTP_URL",
    !toRaw && "ALERT_EMAIL_TO",
    !from && "ALERT_EMAIL_FROM",
  ].filter(Boolean);
  if (missing.length > 0) return { enabled: false, reason: `${missing.join(", ")} manquant(s)` };

  let url: URL;
  try {
    url = new URL(smtpUrl);
  } catch {
    // Jamais la valeur elle-même dans le message (elle peut contenir le mot de passe).
    return { enabled: false, reason: "ALERT_SMTP_URL n'est pas une adresse valide (attendu : smtp://… ou smtps://…)" };
  }
  if (url.protocol !== "smtp:" && url.protocol !== "smtps:") {
    return { enabled: false, reason: "ALERT_SMTP_URL doit commencer par smtp:// ou smtps://" };
  }
  if (!url.hostname) return { enabled: false, reason: "ALERT_SMTP_URL n'indique pas de serveur" };
  const to = toRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (to.length === 0 || !to.every((a) => EMAIL.test(a))) {
    return { enabled: false, reason: "ALERT_EMAIL_TO doit contenir une ou plusieurs adresses e-mail séparées par des virgules" };
  }
  if (!EMAIL.test(from)) return { enabled: false, reason: "ALERT_EMAIL_FROM doit être une adresse e-mail" };
  const port = url.port || (url.protocol === "smtps:" ? "465" : "587");
  return { enabled: true, smtpUrl, to, from, server: `${url.protocol}//${url.hostname}:${port}` };
}

/**
 * Niveaux de forme JSON masqués (T14zc) : forme JSON du secret, forme JSON de
 * cette forme (texte sérialisé deux fois), et ainsi de suite. Borné : chaque
 * niveau double à peu près les `\` et les `"` du secret.
 */
const SMTP_SECRET_JSON_LEVELS = 3;

/** Formes JSON successives d'un secret (sans les guillemets), tant qu'elles diffèrent. */
function jsonForms(secret: string): string[] {
  const forms: string[] = [];
  let current = secret;
  for (let level = 0; level < SMTP_SECRET_JSON_LEVELS; level++) {
    const next = JSON.stringify(current).slice(1, -1);
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}

/** Plus court, un texte n'est pas masqué : il se trouve partout dans un message ordinaire. */
const MIN_SECRET_LENGTH = 3;

/** Toutes les formes à masquer : adresse, utilisateur, mot de passe (bruts, décodés, JSON) et base64. */
function smtpSecretForms(smtpUrl: string): string[] {
  const secrets = new Set<string>();
  secrets.add(smtpUrl);
  try {
    const url = new URL(smtpUrl);
    for (const value of [url.username, url.password]) {
      if (!value) continue;
      secrets.add(value);
      try {
        secrets.add(decodeURIComponent(value));
      } catch {
        // valeur mal encodée : la forme brute est déjà retirée
      }
    }
  } catch {
    // adresse illisible : seule la valeur entière est retirée
  }
  // Forme JSON de chaque secret (T14zb) : une valeur levée écrite en JSON pour
  // le journal (`namedErrorText`) écrit `"`, `\` et les caractères de contrôle
  // autrement (`\"`, `\\`, `\t`…) ; elle doit être masquée elle aussi. T14zc :
  // aussi les formes JSON de la forme JSON (texte sérialisé deux ou trois fois).
  for (const secret of [...secrets]) for (const form of jsonForms(secret)) secrets.add(form);
  // Base64 du couple « \0utilisateur\0motdepasse » (AUTH PLAIN), et de
  // l'utilisateur (T73) ou du mot de passe seul (AUTH LOGIN), au cas où un
  // serveur le renverrait.
  try {
    const url = new URL(smtpUrl);
    const user = decodeURIComponent(url.username);
    // Utilisateur de 1 ou 2 caractères : pas masqué, comme en clair (texte trop courant).
    if (user.length >= MIN_SECRET_LENGTH) secrets.add(Buffer.from(user).toString("base64"));
    if (url.password) {
      const password = decodeURIComponent(url.password);
      secrets.add(Buffer.from(`\u0000${user}\u0000${password}`).toString("base64"));
      secrets.add(Buffer.from(password).toString("base64"));
    }
  } catch {
    // rien de plus à retirer
  }
  return [...secrets].filter((s) => s.length >= MIN_SECRET_LENGTH);
}

/**
 * Retire d'un texte (message d'erreur SMTP…) l'adresse du serveur avec ses
 * identifiants, l'utilisateur et le mot de passe, en clair, encodés, en base64
 * ou sous leurs formes JSON successives (T14zb, T14zc).
 *
 * T14zc : toutes les occurrences de toutes les formes sont repérées dans le
 * texte d'origine (y compris celles qui se chevauchent ou commencent à
 * l'intérieur d'une autre), puis chaque groupe de plages qui se chevauchent ou
 * se touchent est remplacé par un seul `***`. Un caractère commun à deux
 * formes ne laisse donc jamais le reste de l'une en clair. Texte sans aucune
 * forme : rendu tel quel.
 */
export function redactSmtpSecrets(text: string, smtpUrl: string): string {
  const ranges: [number, number][] = [];
  for (const form of smtpSecretForms(smtpUrl)) {
    // Occurrences d'une même forme qui se chevauchent ou se touchent : une seule plage prolongée (mémoire bornée).
    let last: [number, number] | undefined;
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
      if (last !== undefined && at <= last[1]) last[1] = at + form.length;
      else ranges.push((last = [at, at + form.length]));
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  let [start, end] = ranges[0]!;
  for (const [from, to] of ranges.slice(1)) {
    if (from <= end) {
      end = Math.max(end, to);
      continue;
    }
    out += `${text.slice(cursor, start)}***`;
    cursor = end;
    [start, end] = [from, to];
  }
  return `${out}${text.slice(cursor, start)}***${text.slice(end)}`;
}
