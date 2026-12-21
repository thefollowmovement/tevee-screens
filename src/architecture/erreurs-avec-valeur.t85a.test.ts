// T85a — inventaire figé des endroits de l'app web où une erreur peut citer une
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

/** Fichier → nombre d'endroits, et pourquoi rien ne sort. */
const KNOWN: Record<string, [count: number, why: string]> = {
  "src/app/(client)/mediatheque/import-zone.tsx": [1, "JSON.parse dans le navigateur, attrapé"],
  "src/proxy.ts": [1, "adresse fixe ; sa base est l'adresse déjà lue par Next"],
  "src/server/admin/management.ts": [1, "longueur maximum ; actions seulement"],
  "src/server/alerts/email-config.ts": [3, "réglage du serveur, attrapé"],
  "src/server/auth/audit.ts": [1, "JSON.parse d'un texte écrit juste avant par JSON.stringify"],
  "src/server/auth/config.ts": [1, "réglage du serveur, attrapé"],
  "src/server/auth/context.ts": [1, "nom d'un champ de notre code ; écritures seulement"],
  "src/server/auth/passwords.ts": [2, "longueurs minimum et maximum"],
  "src/server/auth/repositories/campaigns.ts": [3, "nom d'un média ou d'un écran ; actions seulement, affiché à son propriétaire"],
  "src/server/auth/repositories/express-broadcasts.ts": [2, "nom d'un média ou d'un écran ; actions seulement, affiché à son propriétaire"],
  "src/server/auth/repositories/ownership.ts": [1, "« écran » ou « média »"],
  "src/server/auth/repositories/publications.ts": [2, "nom d'un média ; actions seulement, affiché à son propriétaire"],
  "src/server/auth/repositories/restaurants.ts": [1, "longueur maximum"],
  "src/server/auth/repositories/screens.ts": [1, "longueur maximum"],
  "src/server/auth/safe-log.ts": [3, "étiquette sûre ; deux modèles fixes"],
  "src/server/auth/session.ts": [1, "longueur maximum"],
  "src/server/campaigns/calendar.ts": [1, "jour et heure d'une campagne mal formés : impossibles avec les colonnes et les contrôles, et sans nom"],
  "src/server/db/client.ts": [3, "instantané des tests"],
  "src/server/db/database-url.ts": [3, "réglage du serveur, au démarrage"],
  "src/server/media/http.ts": [2, "origine : attrapé ; `request.url` : adresse déjà lue par Next"],
  "src/server/media/import.ts": [1, "sortie de ffmpeg : attrapée par la route d'envoi"],
  "src/server/media/tool-paths.ts": [2, "réglage du serveur, au démarrage"],
  "src/server/media/tools.ts": [9, "sortie de ffmpeg et ffprobe : attrapée par l'envoi (worker ailleurs)"],
  "src/server/screens/status.ts": [1, "réglage du serveur"],
  "src/server/storage/index.ts": [4, "modèles fixes"],
  "src/server/storage/limits.ts": [1, "réglage du serveur, au démarrage"],
};

/** Constructions dont l'erreur recopie ce qu'on leur donne (« Unexpected token… "Bistrot" is not valid JSON »). */
const QUOTING = /^(JSON\.parse|URL|RegExp|BigInt)$/;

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
      const isError = ts.isNewExpression(n) && /Error$/.test(callee);
      if (QUOTING.test(callee) || (isError && (n.arguments ?? []).some(hasValue))) found.push(n.getText(sf));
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
    const counts = Object.fromEntries(
      files.map((f) => [f, quotingPlaces(fs.readFileSync(path.join(ROOT, f), "utf8")).length] as const).filter(([, count]) => count > 0),
    );
    expect(counts).toEqual(Object.fromEntries(Object.entries(KNOWN).map(([f, [count]]) => [f, count])));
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
  ])("%s → %i", (source, count) => {
    expect(quotingPlaces(source)).toHaveLength(count);
  });
});
