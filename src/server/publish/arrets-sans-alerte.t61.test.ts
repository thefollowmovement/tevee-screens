// T61 : toute publication arrêtée SANS alerte par le worker doit être connue de
// `STOPPED_WITHOUT_ALERT` (state.ts) ; sinon la page de l'écran dirait à tort
// « l'équipe Tevee est prévenue ». Le code du worker est lu (arbre syntaxique,
// pas du texte : commentaires et mise en page ne comptent pas).
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import * as state from "./state";

const source = readFileSync("src/worker/jobs/publish.ts", "utf8");

/** Constante `message` de chaque objet qui porte `alert` ; « ligne N » si ce n'est pas une constante simple. */
function stopsWithoutAlert(code: string): string[] {
  const file = ts.createSourceFile("publish.ts", code, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteral(node)) && node.text === "alert") {
      const object = node.parent.parent;
      const message = ts.isObjectLiteralExpression(object)
        ? object.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === "message")
        : undefined;
      found.push(
        message && ts.isIdentifier(message.initializer)
          ? message.initializer.text
          : `ligne ${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Arrêts sans alerte que la page de l'écran ne reconnaît pas. */
const unknownStops = (code: string) =>
  stopsWithoutAlert(code).filter((name) => {
    const error = (state as Record<string, unknown>)[name];
    if (typeof error !== "string") return true;
    const job = { id: "j", status: "failed" as const, steps: [], createdAt: new Date(0), finishedAt: null, error };
    return state.publicationState(job).messageRef.key !== "publication.interrupted";
  });

it("chaque arrêt sans alerte de publish.ts figure dans STOPPED_WITHOUT_ALERT", () => {
  expect(stopsWithoutAlert(source), "plus aucun `alert: false` trouvé : ce test ne vérifie plus rien").not.toEqual([]);
  expect(unknownStops(source), "à ajouter à STOPPED_WITHOUT_ALERT (src/server/publish/state.ts)").toEqual([]);
});

it.each([
  ["constante inconnue", `return { status: "failed", message: NOUVELLE_RAISON, alert: false };`, ["NOUVELLE_RAISON"]],
  ["constante qui a une alerte", `return { alert: false, status: "failed", message: SCREEN_NOT_READY };`, ["SCREEN_NOT_READY"]],
  ["texte écrit sur place", `return { status: "failed", message: "Arrêt.", "alert": false };`, ["ligne 1"]],
  ["sur plusieurs lignes", `return {\n  status: "failed",\n  message: raison(),\n  alert:\n    false,\n};`, ["ligne 4"]],
  ["ajouté après coup", `outcome.alert = false;`, ["ligne 1"]],
  ["raccourci", `return { status: "failed", message, alert };`, ["ligne 1"]],
  ["commentaire", `// alert: false\nreturn { status: "failed", message: X };`, []],
])("le contrôle voit un nouvel arrêt : %s", (_case, code, expected) => {
  expect(unknownStops(code)).toEqual(expected);
});
