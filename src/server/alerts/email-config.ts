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
 * Vue de recherche (T144) : chaque suite d'espaces et d'échappements `\n`,
 * `\r`, `\t` devient une espace ordinaire ; le reste est copié par morceaux.
 * Table des suites : `runAt[k]` (position de l'espace dans la vue),
 * `runStart[k]`/`runEnd[k]` (plage de la suite dans le texte d'origine).
 */
interface SearchView {
  view: string;
  runAt: number[];
  runStart: number[];
  runEnd: number[];
}

function searchView(text: string): SearchView {
  const runAt: number[] = [];
  const runStart: number[] = [];
  const runEnd: number[] = [];
  const parts: string[] = [];
  let length = 0; // longueur de la vue déjà écrite
  let cursor = 0;
  // Ce qui est repéré, de gauche à droite : `\\` (barre oblique échappée, lue
  // d'abord et gardée : `\\n` n'est pas un retour à la ligne) et suite
  // d'espaces (insécables comprises) et d'échappements JSON `\n`, `\r`, `\t`.
  // Expression propre à cet appel (T191) : aucun état partagé entre deux appels.
  const runs = /\\\\|(?:\s|\\[nrt])+/g;
  for (let match = runs.exec(text); match !== null; match = runs.exec(text)) {
    if (match[0] === "\\\\") continue;
    parts.push(text.slice(cursor, match.index), " ");
    length += match.index - cursor + 1;
    cursor = match.index + match[0].length;
    runAt.push(length - 1);
    runStart.push(match.index);
    runEnd.push(cursor);
  }
  parts.push(text.slice(cursor));
  return { view: parts.join(""), runAt, runStart, runEnd };
}

/** Plage du texte d'origine d'où vient le caractère `at` de la vue (dichotomie sur la table des suites). */
function viewOrigin({ runAt, runStart, runEnd }: SearchView, at: number): [number, number] {
  let low = 0;
  let high = runAt.length - 1;
  let k = -1; // dernière suite qui commence avant `at` (ou dessus)
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (runAt[mid]! <= at) {
      k = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  if (k === -1) return [at, at + 1];
  if (runAt[k] === at) return [runStart[k]!, runEnd[k]!];
  const start = runEnd[k]! + (at - runAt[k]! - 1);
  return [start, start + 1];
}

/**
 * Plages (dans le texte d'origine, via `toRange`) des occurrences de `form`
 * dans `haystack`. Occurrences qui se chevauchent ou se touchent : une seule
 * plage prolongée (mémoire bornée).
 */
function pushOccurrences(
  ranges: [number, number][],
  haystack: string,
  form: string,
  toRange: (at: number) => [number, number],
): void {
  let last: [number, number] | undefined;
  for (let at = haystack.indexOf(form); at !== -1; at = haystack.indexOf(form, at + 1)) {
    const [start, end] = toRange(at);
    if (last !== undefined && start <= last[1]) last[1] = end;
    else ranges.push((last = [start, end]));
  }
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
 *
 * T144 : chaque forme, ramenée à sa vue de recherche (`searchView`), est aussi
 * cherchée dans la vue de recherche du texte : un secret renvoyé avec d'autres
 * espaces (une seule au lieu de deux, une ordinaire au lieu d'une insécable,
 * retour à la ligne écrit `\n` en JSON…) est masqué. Seule la plage d'origine
 * du secret est remplacée : le reste du texte (ses `\n` compris) ne change pas.
 * Secret qui commence ou finit par une espace : cette espace doit être là dans
 * la vue, mais les espaces voisines du texte ne sont pas masquées (même détail
 * qu'avant quand le secret était déjà trouvé tel quel).
 */
export function redactSmtpSecrets(text: string, smtpUrl: string): string {
  return prepareSmtpRedaction(smtpUrl)(text);
}

/**
 * Masquage de `redactSmtpSecrets` préparé pour une adresse SMTP (T191) : les
 * formes du secret et leurs vues de recherche sont calculées une seule fois,
 * puis la fonction rendue masque autant de textes que voulu, avec exactement
 * le même résultat que `redactSmtpSecrets(text, smtpUrl)`.
 */
export function prepareSmtpRedaction(smtpUrl: string): (text: string) => string {
  const forms = smtpSecretForms(smtpUrl);
  // Vue d'une forme sans espace = la forme elle-même : ses occurrences dans la
  // vue sont déjà trouvées par la recherche exacte. Seules les autres sont
  // cherchées, et la vue du texte n'est construite que s'il en reste (coût nul
  // pour un mot de passe sans espace).
  const viewForms = new Set(
    forms.map((form) => searchView(form).view).filter((form) => form.length >= MIN_SECRET_LENGTH && form.includes(" ")),
  );
  return (text) => redactWithForms(text, forms, viewForms);
}

function redactWithForms(text: string, forms: readonly string[], viewForms: ReadonlySet<string>): string {
  const ranges: [number, number][] = [];
  for (const form of forms) pushOccurrences(ranges, text, form, (at) => [at, at + form.length]);
  if (viewForms.size > 0) {
    const textView = searchView(text);
    for (const form of viewForms) {
      const lead = form.startsWith(" ") ? 1 : 0;
      const trail = form.endsWith(" ") ? 1 : 0;
      pushOccurrences(ranges, textView.view, form, (at) => [
        viewOrigin(textView, at + lead)[0],
        viewOrigin(textView, at + form.length - 1 - trail)[1],
      ]);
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
