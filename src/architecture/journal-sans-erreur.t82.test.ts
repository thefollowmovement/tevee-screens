// T82 — garde-fou : dans src/app et src/server, aucun `console.*` ne reçoit une
// erreur ni son `message`. Celle de la base contient la requête et ses valeurs
// (jeton, e-mail…). Écrire `safeErrorLabel(error)` (src/server/auth/safe-log.ts).
// Contrôle simple, par les noms : une erreur recopiée d'abord dans une variable
// au nom quelconque lui échappe.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { isTestFile, listSourceFiles } from "./import-boundaries";

const ROOT = path.resolve(import.meta.dirname, "../..");
/** Écrit l'erreur de configuration du démarrage, dont les messages sont les nôtres. */
const EXEMPT = "src/server/auth/startup.ts";
const ERROR_NAMES = /^(e|err|error|cause|reason|exception)$/i;
const ERROR_FIELDS = /^(message|stack|cause)$/;

function rawErrorsInConsole(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const isConsole = (n: ts.Node) => ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "console";
  /** `caught` : noms donnés par les `catch (…)` autour. */
  const isRaw = (n: ts.Node, caught: readonly string[]): boolean => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "safeErrorLabel") return false;
    if (ts.isPropertyAccessExpression(n)) return ERROR_FIELDS.test(n.name.text) || isRaw(n.expression, caught);
    if (ts.isIdentifier(n)) return ERROR_NAMES.test(n.text) || caught.includes(n.text);
    return ts.forEachChild(n, (child) => isRaw(child, caught)) ?? false;
  };
  const visit = (n: ts.Node, caught: readonly string[]): void => {
    if (isConsole(n)) {
      const call = n.parent;
      // `promesse.catch(console.error)` : l'erreur entière, sans appel visible.
      const direct = ts.isCallExpression(call) && call.expression === n;
      if (!direct || call.arguments.some((arg) => isRaw(arg, caught))) {
        found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`);
      }
    }
    const name = ts.isCatchClause(n) ? n.variableDeclaration?.name : undefined;
    const inside = name && ts.isIdentifier(name) ? [...caught, name.text] : caught;
    ts.forEachChild(n, (child) => visit(child, inside));
  };
  visit(sf, []);
  return found;
}

describe("T82 — aucune erreur brute dans le journal de l'app web", () => {
  it("src/app et src/server", () => {
    const files = listSourceFiles(ROOT).files.filter(
      (f) => /^src\/(app|server)\/.*\.tsx?$/.test(f) && f !== EXEMPT && !isTestFile(f, { testInclude: vitestConfig.test?.include ?? [] }),
    );
    expect(files).toContain("src/server/media/http.ts");
    expect(files).toContain("src/app/(client)/ecrans/today.tsx");
    expect(files.flatMap((f) => rawErrorsInConsole(f, fs.readFileSync(path.join(ROOT, f), "utf8")))).toEqual([]);
  });

  it.each([
    ['try {} catch (x) { console.error("Panne", x); }', 1],
    ['try {} catch (x) { console.warn(`Panne ${x instanceof Error ? x.message : x}`); }', 1],
    ['work().catch((error) => console.error("Panne", error));', 1],
    ['console.log("Panne", result.error);', 0],
    ["console.error(failure.stack);", 1],
    ["work().catch(console.error);", 1],
    ["try {} catch (x) { console.error(`Panne : ${safeErrorLabel(x)}.`); }", 0],
    ['console.error("Panne", campaign.id);', 0],
  ])("%s → %i", (source, count) => {
    expect(rawErrorsInConsole("exemple.ts", source)).toHaveLength(count);
  });
});
