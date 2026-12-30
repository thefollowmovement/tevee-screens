// QA T177 : le parcours des doubles appuis (e2e/double-clic-voisins.spec.ts,
// T57) essaie « Monter » comme « Descendre », dans « Modifier l'écran » et dans
// le formulaire de campagne (« ↑ »). Lecture du texte du parcours seulement :
// - chaque « Monter » passe par `pressTwice` sur un élément qui n'est pas le
//   premier (sinon le bouton est désactivé et le contrôle ne prouve rien) ;
// - l'ordre attendu est un seul échange de deux voisins, calculé depuis l'ordre
//   relu juste avant le double appui ;
// - dans « Modifier l'écran », une seule demande est comptée pour « Monter » ;
// - les libellés visés existent bien dans les traductions françaises ;
// - le message du contrôle « Dupliquer » renvoie à un nom qui existe.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const racine = process.cwd();
const lire = (...parts: string[]) => readFileSync(path.join(racine, ...parts), "utf8");
const spec = lire("e2e", "double-clic-voisins.spec.ts");
const fr = lire("src", "i18n", "fr.ts");

/** Corps d'un `test("<début du titre>…", …)`, jusqu'au test suivant. */
function corps(debut: string): string {
  const start = spec.indexOf(`test("${debut}`);
  expect(start, `test « ${debut} » trouvé`).toBeGreaterThanOrEqual(0);
  const next = spec.indexOf("\ntest(", start + 1);
  return spec.slice(start, next === -1 ? undefined : next);
}

describe("T177 — « Monter » essayé dans le parcours T57", () => {
  it("libellés visés : « Monter « … » d'une place » dans l'éditeur et dans le formulaire de campagne", () => {
    expect(fr).toMatch(/"editor\.moveUpLabel": "Monter « \{name\} » d'une place"/);
    expect(fr).toMatch(/"campaignForm\.moveUpLabel": "Monter « \{name\} » d'une place"/);
  });

  it("« Modifier l'écran » : double appui sur « Monter » du dernier élément, un seul échange, une seule demande", () => {
    const t = corps("T57 modifier l'écran");
    expect(t.match(/^test\("[^"]*"/)?.[0]).toContain("« Monter »");

    const appui = t.match(/await pressTwice\(page, info, inList\((\w+), \/\^Monter\/\)\);/);
    expect(appui, "pressTwice sur « Monter »").not.toBeNull();
    const cible = appui![1]!;
    // La cible est le dernier élément (jamais le premier, où « Monter » est désactivé).
    expect(t).toContain(`const ${cible} = (await items.count()) - 1;`);

    const iAppui = t.indexOf(appui![0]);
    const avant = t.slice(0, iAppui);
    const apres = t.slice(iAppui);
    // Ordre relu et compteur remis juste avant (après « Descendre »).
    const ordre = avant.match(/const (\w+) = await names\(\);\s*before = sent\(\);\s*$/);
    expect(ordre, "ordre relu puis `before = sent()` juste avant le double appui").not.toBeNull();
    const o = ordre![1]!;
    expect(avant.indexOf("inList(last, /^Descendre/)"), "« Descendre » essayé avant « Monter »").toBeGreaterThan(0);

    // Juste après : un seul échange des deux derniers, puis une seule demande.
    const lignes = apres.split("\n").slice(1, 3).map((l) => l.trim());
    expect(lignes[0]).toBe(
      `expect.soft(await names(), "double appui sur « Monter »").toEqual([...${o}.slice(0, ${cible} - 1), ${o}[${cible}], ${o}[${cible} - 1]]);`,
    );
    expect(lignes[1]).toBe(`expect.soft(sent() - before, "« Monter » : une demande").toBe(1);`);
    // Et avant la remise en état (« Annuler »), pour que l'écran reparte à 4 éléments.
    expect(apres.indexOf("Remise en état")).toBeGreaterThan(0);
  });

  it("formulaire de campagne : double appui sur « ↑ » du troisième design, un seul échange", () => {
    const t = corps("T57 formulaire de campagne");
    expect(t.match(/^test\("[^"]*"/)?.[0]).toContain("« ↑ »");
    // Au moins trois designs choisis avant (boucle « Ajouter » jusqu'à 4).
    expect(t).toMatch(/for \(const n of \[1, 2, 3, 4\]\) \{\s*await pressTwice\(page, info, addable\.nth\(3\)\);/);

    const appui = t.match(/await pressTwice\(page, info, at\((\d+), \/\^Monter\/\)\);/);
    expect(appui, "pressTwice sur « ↑ »").not.toBeNull();
    const n = Number(appui![1]);
    expect(n, "pas le premier design (bouton désactivé)").toBeGreaterThan(0);
    expect(n).toBeLessThan(4);

    const iAppui = t.indexOf(appui![0]);
    const avant = t.slice(0, iAppui);
    const ordre = avant.match(/const (\w+) = await names\(\);\s*$/);
    expect(ordre, "ordre relu juste avant le double appui").not.toBeNull();
    const d = ordre![1]!;
    expect(avant.indexOf("at(0, /^Descendre/)"), "« ↓ » essayé avant « ↑ »").toBeGreaterThan(0);

    const suite = t.slice(iAppui).split("\n")[1]!.trim();
    const attendu = [
      ...Array.from({ length: n - 1 }, (_, k) => `${d}[${k}]`),
      `${d}[${n}]`,
      `${d}[${n - 1}]`,
      `...${d}.slice(${n + 1})`,
    ].join(", ");
    expect(suite).toBe(`expect.soft(await names(), "double appui sur « ↑ »").toEqual([${attendu}]);`);
  });

  it("« Dupliquer » : le message du contrôle dit quoi faire, avec un nom qui existe dans le script de données", () => {
    const t = corps("T57 campagnes : double appui sur « Dupliquer »");
    const message = t.match(/expect\(under, "([^"]+)"\)\.toMatch\(\/\^Dupliquer « \/\);/)?.[1];
    expect(message).toBeDefined();
    expect(message).toContain("OTHER_NAMES");
    expect(message).toContain("scripts/e2e-double-clic.ts");
    expect(message).toContain("« Dîner »");
    expect(lire("scripts", "e2e-double-clic.ts")).toMatch(/const OTHER_NAMES = \[/);
  });
});
