// T192 : limites connues de l'aide commune `literalParts`, figées telles que
// décrites dans son commentaire (src/test-utils/literal-parts.ts). Si l'aide
// change de comportement ici, mettre à jour le commentaire en même temps.
import { describe, expect, it } from "vitest";
import { literalParts } from "./literal-parts";

describe("literalParts : limites connues (comportement documenté)", () => {
  it("`//` dans une expression régulière reconnue (après « = ») : l'expression est sautée, la suite de la ligne est lue", () => {
    expect(literalParts('const r = /a\\//; const m = "b : c";', "regex.ts")).toEqual(["b : c"]);
  });

  it("`//` dans une expression régulière non reconnue (après `return`) : pris pour un commentaire, le reste de la ligne est ignoré", () => {
    const source = 'return /a\\//.test(s) ? "oui : non" : "x";\nconst m = "suite : lue";';
    // « oui : non » (et son espace ordinaire) n'est pas vu : c'est la limite documentée.
    expect(literalParts(source, "regex.ts")).toEqual(["suite : lue"]);
  });

  it("division juste après « } » : prise pour une expression régulière, le reste de la ligne est sauté", () => {
    const source = 'const r = {a: 1}/2; const s = "c : d";\nconst t = "e";';
    expect(literalParts(source, "division.ts")).toEqual(["e"]);
  });

  it("nom du fichier : « source » par défaut dans le message, sinon le nom donné", () => {
    expect(() => literalParts('const a = "x')).toThrow(/^chaîne non fermée dans source \(position 10\)$/);
    expect(() => literalParts('const a = "x', "src/worker/jobs/runner.ts")).toThrow(
      /^chaîne non fermée dans src\/worker\/jobs\/runner\.ts \(position 10\)$/,
    );
  });
});
