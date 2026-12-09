// Réglage de l'e-mail d'alerte envoyé à l'équipe Tevee (T12).
//
// Trois variables d'environnement, toutes nécessaires (sinon l'envoi est
// désactivé, sans aucune tentative) :
// - ALERT_SMTP_URL : serveur d'envoi, ex. smtps://utilisateur:motdepasse@smtp.example.com:465
//   (ou smtp://…:587 avec STARTTLS). Contient un secret : jamais journalisé.
// - ALERT_EMAIL_TO : destinataire(s), séparés par des virgules ;
// - ALERT_EMAIL_FROM : expéditeur.
// Lu par le worker (envoi) et par les pages (« L'équipe Tevee est prévenue. »
// n'est affiché que si l'envoi est réglé).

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

/** L'e-mail d'alerte est-il réglé ? (pour ne jamais promettre « l'équipe Tevee est prévenue » à tort) */
export function isAlertEmailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return readAlertEmailConfig(env).enabled;
}

/**
 * Retire d'un texte (message d'erreur SMTP…) l'adresse du serveur avec ses
 * identifiants, l'utilisateur et le mot de passe, en clair, encodés ou sous
 * leur forme JSON.
 */
export function redactSmtpSecrets(text: string, smtpUrl: string): string {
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
  // autrement (`\"`, `\\`, `\t`…) ; elle doit être masquée elle aussi.
  for (const secret of [...secrets]) secrets.add(JSON.stringify(secret).slice(1, -1));
  let out = text;
  // Les plus longs d'abord (l'adresse complète contient l'utilisateur et le mot de passe).
  for (const secret of [...secrets].filter((s) => s.length >= 3).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("***");
  }
  // Base64 du couple « \0utilisateur\0motdepasse » (AUTH PLAIN), au cas où un serveur le renverrait.
  try {
    const url = new URL(smtpUrl);
    if (url.password) {
      const plain = Buffer.from(`\u0000${decodeURIComponent(url.username)}\u0000${decodeURIComponent(url.password)}`).toString("base64");
      out = out.split(plain).join("***");
      out = out.split(Buffer.from(decodeURIComponent(url.password)).toString("base64")).join("***");
    }
  } catch {
    // rien de plus à retirer
  }
  return out;
}
