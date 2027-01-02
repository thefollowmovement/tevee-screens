// T85a, T87b — inventaire figé des endroits de l'app web où une erreur peut citer une
// valeur. Next écrit entière au journal une erreur qui sort d'une page, d'une
// mise en page ou d'une route ; celles de la base sont nettoyées à la source
// (T84a), celles-ci non. Nouvel endroit : vérifier qu'aucune donnée de client
// (nom, texte cherché, e-mail, nom de fichier, jeton) ne peut sortir d'une page
// ou d'une route par là (sinon l'attraper sur place), puis l'ajouter ici.
// Contrôle simple : une valeur donnée telle quelle (`new Error(texte)`) lui échappe.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { isTestFile, listSourceFiles } from "./import-boundaries";

const ROOT = path.resolve(import.meta.dirname, "../..");
/** Hors de l'app web : client Xibo (worker), sauvegarde et données d'essai (commandes). */
const ELSEWHERE = /^src\/server\/(xibo\/|db\/(backup\/|seed))|test-samples\.ts$/;

/** Fichier → pourquoi rien ne sort, puis l'extrait exact de chaque endroit (T87b : un compte ne voyait pas un endroit remplacé par un autre). */
const KNOWN: Record<string, [why: string, ...places: string[]]> = {
  "src/app/(client)/mediatheque/import-zone.tsx": [
    "JSON.parse dans le navigateur, attrapé",
    "JSON.parse(text)",
  ],
  "src/proxy.ts": [
    "adresse fixe ; sa base est l'adresse déjà lue par Next",
    "new URL(\"/connexion\", request.url)",
  ],
  "src/server/admin/management.ts": [
    "longueur maximum ; actions seulement",
    "new ValidationError({ key: errors.length, params: { max } })",
  ],
  "src/server/admin/reconcile-check.ts": [
    "motif tiré d'un gabarit fixe de notre dictionnaire, caractères spéciaux échappés (T186)",
    "new RegExp(`^(?:${BLANK}*${head}${BLANK}*:${BLANK}?)+`, \"iu\")",
  ],
  "src/server/alerts/email-config.ts": [
    "réglage du serveur, attrapé",
    "new URL(smtpUrl)",
    "new URL(smtpUrl)",
    "new URL(smtpUrl)",
  ],
  "src/server/auth/audit.ts": [
    "JSON.parse d'un texte écrit juste avant par JSON.stringify",
    "JSON.parse(JSON.stringify(value))",
  ],
  "src/server/auth/config.ts": [
    "réglage du serveur, attrapé",
    "new URL(raw)",
  ],
  "src/server/auth/context.ts": [
    "nom d'un champ de notre code ; écritures seulement",
    "new AccessDeniedError(key === \"clientId\" ? \"Impossible de changer le client propriétaire.\" : `Le champ « ${key} » ne peut pas être modifié.`)",
  ],
  "src/server/auth/errors.ts": [
    "sorte d'élément (« écran », « média »…), toujours écrite dans notre code",
    "super(`${what.charAt(0).toUpperCase()}${what.slice(1)} introuvable.`)",
  ],
  "src/server/auth/passwords.ts": [
    "longueurs minimum et maximum",
    "new ValidationError(`Mot de passe trop faible\\u00a0: ${PASSWORD_MIN_LENGTH} caractères minimum.`)",
    "new ValidationError(`Mot de passe trop long\\u00a0: ${PASSWORD_MAX_LENGTH} caractères maximum.`)",
  ],
  "src/server/auth/repositories/campaign-release.ts": [
    "noms de campagnes et de leurs clients (T197) ; actions de l'admin global seulement, attrapé, affiché à l'admin",
    "super({ key: refusalKey(blocking.length, otherClients.length, screenHasClient), params: { names: blocking.map((c) => c.name).join(\", \"), others: otherClients.map((c) => `${c.name} (${c.clientName})`).join(\", \"), }, })",
  ],
  "src/server/auth/repositories/campaigns.ts": [
    "nom d'un média ou d'un écran ; actions seulement, affiché à son propriétaire",
    "new ValidationError({ key: \"campaignError.mediaBeingDeleted\", params: { name: row.name } })",
    "new ValidationError({ key: \"campaignError.mediaNotReady\", params: { name: row.name } })",
    "new ValidationError({ key: \"campaignError.screenNotReady\", params: { name: row.name } })",
  ],
  "src/server/auth/repositories/express-broadcasts.ts": [
    "nom d'un média ou d'un écran ; actions seulement, affiché à son propriétaire",
    "new ExpressFieldError(\"mediaId\", { key: \"expressError.mediaNotReady\", params: { name: m!.name } })",
    "new ExpressFieldError(\"screenIds\", { key: \"expressError.screenNotReady\", params: { name: row.name } })",
  ],
  "src/server/auth/repositories/ownership.ts": [
    "« écran » ou « média »",
    "new ValidationError(`Le même ${what} est choisi deux fois.`)",
  ],
  "src/server/auth/repositories/publications.ts": [
    "nom d'un média ; actions seulement, affiché à son propriétaire",
    "new ValidationError({ key: \"publication.itemBeingDeleted\", params: { name: row.name } })",
    "new ValidationError({ key: \"publication.itemNotReady\", params: { name: row.name } })",
  ],
  "src/server/auth/repositories/restaurants.ts": [
    "longueur maximum",
    "new ValidationError({ key: \"error.restaurant.nameLength\", params: { max: RESTAURANT_NAME_MAX_LENGTH } })",
  ],
  "src/server/auth/repositories/screens.ts": [
    "longueur maximum",
    "new ValidationError({ key: \"admin.error.screenNameLength\", params: { max: SCREEN_NAME_MAX_LENGTH } })",
  ],
  "src/server/auth/safe-log.ts": [
    "étiquette sûre ; deux modèles fixes",
    "new Error(`${what} impossible\\u00a0: ${safeErrorLabel(error)}.`)",
    "new RegExp(String.raw`^.*/(\\.next/${PATH}\\.[cm]?js:\\d{1,7}:\\d{1,7})\\)?$`)",
    "new RegExp(String.raw`^.*/(src/(?:app|components|i18n|server|worker)/${PATH}\\.tsx?:\\d{1,7}):\\d{1,7}\\)?$`)",
  ],
  "src/server/auth/session.ts": [
    "longueur maximum",
    "new ValidationError({ key: \"admin.error.userNameLength\", params: { max: USER_NAME_MAX_LENGTH } })",
  ],
  "src/server/campaigns/calendar.ts": [
    "jour et heure d'une campagne mal formés : impossibles avec les colonnes et les contrôles, et sans nom",
    "new Error(`Règle de campagne invalide : « ${day} ${time} » n'est pas un jour (AAAA-MM-JJ, à partir de l'an 2000) et une heure (HH:MM) acceptés. Validez la règle avec validateCampaignRule avant de la calculer.`)",
  ],
  "src/server/db/client.ts": [
    "instantané des tests",
    "new Error(\"Chargement de l'instantané PGlite des tests impossible.\", { cause: error })",
    "new Error(`Instantané PGlite des tests illisible (${file}).`, { cause: error })",
    "new Error(`Instantané PGlite des tests vide (${file}).`)",
  ],
  "src/server/db/database-url.ts": [
    "réglage du serveur, au démarrage",
    "new DatabaseConfigError(`DATABASE_URL désigne une base en mémoire\\u00a0: tout serait perdu à la fin de la commande. ${help}`)",
    "new DatabaseConfigError(`DATABASE_URL n'est pas une adresse de base acceptée${describeScheme(value)}\\u00a0: elle doit commencer par ` + \"postgres://, postgresql:// ou pglite: (en minuscules\\u00a0; par exemple pglite:./.pglite/dev en local).\")",
    "new DatabaseConfigError(`DATABASE_URL manquant\\u00a0: aucune base n'est indiquée. ${help}`)",
  ],
  "src/server/db/migrate-database.ts": [
    "commande de mise à jour de la base (`db-migrate`), jamais dans une page ; cause voulue",
    "super(\"La mise à jour de la base a échoué, rien n'a été enregistré.\", { cause })",
  ],
  "src/server/media/http.ts": [
    "origine : attrapé ; `request.url` : adresse déjà lue par Next",
    "new URL(origin)",
    "new URL(request.url)",
  ],
  "src/server/media/import.ts": [
    "sortie de ffmpeg et disque plein (chemins faits d'identifiants) : attrapés par la route d'envoi",
    "new MediaProcessingError(`${error.message} ${error.details}`.trim())",
    "super(SERVER_FULL, { cause })",
  ],
  "src/server/media/tool-paths.ts": [
    "réglage du serveur, au démarrage",
    "new MediaToolPathError(`${name} contient un caractère de contrôle (retour à la ligne, tabulation…)\\u00a0: indiquez seulement le chemin du programme.`)",
    "new MediaToolPathError(`${name} ne contient que des espaces\\u00a0: indiquez le chemin du programme (ex. /usr/bin/${fallback}) ou retirez la ligne.`)",
  ],
  "src/server/media/tools.ts": [
    "sortie de ffmpeg et ffprobe : attrapée par l'envoi (worker ailleurs)",
    "BigInt(Number.MAX_SAFE_INTEGER)",
    "JSON.parse(json)",
    "new MediaToolError(`${command}\\u00a0: sortie trop longue.`)",
    "new MediaToolError(`${command} a dépassé le délai de ${Math.round(options.timeoutMs / 1000)} s.`, \"\", true)",
    "new MediaToolError(`${command} a signalé des erreurs de lecture.`, details)",
    "new MediaToolError(`${command} a échoué (code ${code}).`, stderr.trim(), false, crashed)",
    "new MediaToolError(`${command} s'est arrêté brutalement (${signal}).`, stderr.trim(), false, true)",
    "new MediaToolError(`Impossible de lancer ${command}.`, String(error), false, true)",
    "new MediaToolError(`Impossible de lancer ${command}.`, String(error), false, true)",
  ],
  "src/server/screens/status.ts": [
    "réglage du serveur",
    "new Error(`SCREEN_OFFLINE_AFTER_MIN doit être un nombre entier de minutes supérieur à 0 (reçu « ${raw} »).`)",
  ],
  "src/server/storage/index.ts": [
    "modèles fixes",
    "new RegExp(`^${UUID}$`)",
    "new RegExp(`^media/${UUID}\\\\.(jpg|png|webp|mp4)$`)",
    "new RegExp(`^screenshots/${UUID}\\\\.(png|jpg)$`)",
    "new RegExp(`^thumbnails/${UUID}\\\\.jpg$`)",
  ],
  "src/server/storage/limits.ts": [
    "réglage du serveur, au démarrage",
    "new Error(`${name} doit être un nombre entier de Mo, 0 ou plus (0 = éteint) (reçu « ${raw} »).`)",
  ],
};

/** Constructions dont l'erreur recopie ce qu'on leur donne (« Unexpected token… "Bistrot" is not valid JSON »). */
const QUOTING = /^(JSON\.parse|URL|RegExp|BigInt)$/;

/** `super(…)` dans une classe d'erreur (`class X extends …Error`). */
function isErrorSuper(n: ts.CallExpression): boolean {
  if (n.expression.kind !== ts.SyntaxKind.SuperKeyword) return false;
  const owner = ts.findAncestor(n, ts.isClassLike);
  return owner?.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword && h.types.some((t) => /Error$/.test(t.expression.getText()))) ?? false;
}

/** Extrait sur une ligne, sans ce qui ne dépend que de la mise en forme. */
const normalized = (code: string) => code.replace(/\s+/g, " ").replaceAll("( ", "(").replace(/,? \)/g, ")");

function quotingPlaces(source: string): string[] {
  const sf = ts.createSourceFile("exemple.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  /** Un texte composé, `{ params }` ou `{ cause }` dans ce que reçoit l'erreur. */
  const hasValue = (n: ts.Node): boolean =>
    ts.isTemplateExpression(n) ||
    ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && /^(params|cause)$/.test(n.name.getText(sf))) ||
    (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken && ![n.left, n.right].every((side) => ts.isStringLiteralLike(side) || ts.isBinaryExpression(side))) ||
    (ts.forEachChild(n, hasValue) ?? false);
  const visit = (n: ts.Node): void => {
    if (ts.isNewExpression(n) || ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf);
      // Sans `new` : `Error(…)`, `TypeError(…)`, pas `formError(…)` (T87b).
      const isError = ts.isNewExpression(n) ? /Error$/.test(callee) : /^(globalThis\.)?([A-Z]\w*)?Error$/.test(callee) || isErrorSuper(n);
      if (QUOTING.test(callee) || (isError && (n.arguments ?? []).some(hasValue))) found.push(normalized(n.getText(sf)));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

describe("T85a — erreurs qui peuvent citer une valeur, dans l'app web", () => {
  it("inventaire complet : aucun nouvel endroit sans vérification", () => {
    const files = listSourceFiles(ROOT).files.filter(
      (f) => /^src\/((app|components|i18n|server)\/.*|proxy|instrumentation)\.tsx?$/.test(f) && !ELSEWHERE.test(f) && !/\.test\.tsx?$/.test(f) && !isTestFile(f, { testInclude: vitestConfig.test?.include ?? [] }) && !/test-(helpers|fixtures)\.ts$/.test(f),
    );
    expect(files).toContain("src/server/media/files.ts");
    const places = Object.fromEntries(
      files.map((f) => [f, quotingPlaces(fs.readFileSync(path.join(ROOT, f), "utf8")).sort()] as const).filter(([, found]) => found.length > 0),
    );
    expect(places).toEqual(Object.fromEntries(Object.entries(KNOWN).map(([f, [, ...known]]) => [f, known.sort()])));
  });

  it.each([
    ["JSON.parse(text);", 1],
    ["new URL(text);", 1],
    ["new RegExp(text);", 1],
    ["BigInt(text);", 1],
    ["throw new Error(`Média « ${name} » illisible`);", 1],
    ['throw new Error("Média " + name);', 1],
    ['throw new ValidationError({ key: "x", params: { name } });', 1],
    ['throw new Error("Panne", { cause: error });', 1],
    ['throw new Error("Panne");', 0],
    ['throw new Error("Panne " + "fixe");', 0],
    ['throw new NotFoundError("média");', 0],
    // T87b : sans `new`, et `super(…)`.
    ["throw Error(`Média « ${name} » illisible`);", 1],
    ['throw TypeError("Média " + name);', 1],
    ['throw globalThis.RangeError("Panne", { cause: error });', 1],
    ["class A extends Error { constructor(name: string) { super(`Média « ${name} »`); } }", 1],
    ['class A extends ValidationError { constructor(name: string) { super({ key: "x", params: { name } }); } }', 1],
    ["const A = class extends auth.NotFoundError { constructor(cause: unknown) { super(\"Panne\", { cause }); } };", 1],
    ['throw Error("Panne");', 0],
    ["return formError(`Média « ${name} »`);", 0],
    ["fieldErrors(`${name}`);", 0],
    ['class A extends Error { constructor() { super("Panne"); } }', 0],
    ["class A extends Store { constructor(name: string) { super(`media/${name}`); } }", 0],
    // `URL.parse` rend `null` au lieu de lever : rien à citer.
    ["URL.parse(text);", 0],
  ])("%s → %i", (source, count) => {
    expect(quotingPlaces(source)).toHaveLength(count);
  });

  it("un endroit remplacé par un autre se voit, une nouvelle mise en forme non (T87b)", () => {
    const known = quotingPlaces("throw new Error(`Taille ${max} dépassée`, { cause });");
    expect(quotingPlaces("throw new Error(\n  `Taille ${max} dépassée`,\n  { cause },\n);")).toEqual(known);
    expect(quotingPlaces("throw new Error(`Taille ${name} dépassée`, { cause });")).not.toEqual(known);
  });

  it("URL.parse ne lève pas, même sur une adresse illisible (T87b)", () => {
    expect(URL.parse("pas une adresse")).toBeNull();
  });
});
