// QA T127, tour 2 : ce que le parcours des doubles appuis (e2e/double-clic-voisins.spec.ts,
// T57) peut encore voir dépend de ses données (scripts/e2e-double-clic.ts). Lecture des
// textes seulement, aucun réseau, aucune base.
//
// 1. Assez de visuels : dans le formulaire de campagne, un double appui non protégé
//    sur « Ajouter » en prend deux, et un visuel pris quitte la liste. Avec trop peu
//    de visuels, le bouton visé disparaît et le test finit en dépassement de délai au
//    lieu d'un échec net (vu au tour 1 avec huit visuels).
// 2. Ce que le parcours vérifie n'a pas changé : chaque contrôle qui a vu un défaut
//    réintroduit à la main (QA T127, tours 1 et 2) est encore écrit.
// 3. Le contrôle « bouton sous le second appui » ne joue qu'à la souris : au doigt, le
//    second appui vient 200 ms après le premier, avant la réponse du serveur.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const racine = process.cwd();
const spec = readFileSync(path.join(racine, "e2e", "double-clic-voisins.spec.ts"), "utf8");
const script = readFileSync(path.join(racine, "scripts", "e2e-double-clic.ts"), "utf8");

/** Corps du test Playwright dont le titre commence par `debut`. */
function corps(debut: string): string {
  const depart = spec.indexOf(`test("${debut}`);
  expect(depart, debut).toBeGreaterThanOrEqual(0);
  const suite = spec.indexOf("\ntest(", depart + 1);
  return spec.slice(depart, suite === -1 ? undefined : suite);
}

describe("T127 QA tour 2 — données suffisantes pour que chaque défaut échoue net", () => {
  it("formulaire de campagne : assez de visuels pour quatre doubles appuis non protégés sur « Ajouter »", () => {
    const formulaire = corps("T57 formulaire de campagne");
    const boucle = formulaire.match(/for \(const n of \[([\d,\s]+)\]\) \{\s*await pressTwice\(page, info, addable\.nth\((\d+)\)\)/);
    expect(boucle, "boucle des doubles appuis sur « Ajouter »").not.toBeNull();
    const appuis = boucle![1]!.split(",").length;
    const rang = Number(boucle![2]);
    // Par client : avant le dernier double appui, deux prises par appui déjà faites ; il faut encore un visuel au
    // rang visé pour le premier appui, puis un autre au même rang pour le second (rang + 2).
    const parClient = [...script.matchAll(/\{ id: "0e2e[0-9a-f-]+", xiboMediaId: \d+ \}/g)].length / 2;
    expect(Number.isInteger(parClient)).toBe(true);
    expect(parClient).toBeGreaterThanOrEqual(2 * (appuis - 1) + rang + 2);
    // Et un nom pour chacun (le parcours suit les designs par leur nom).
    const noms = script.match(/const MEDIA_NAMES = \[([^\]]*)\]/)?.[1]?.split(",").length ?? 0;
    expect(noms).toBe(parClient);
  });

  it("« Dupliquer » : « Dîner » n'est pas la première ligne, d'autres campagnes au même texte sont au-dessus", () => {
    const autres = script.match(/const OTHER_NAMES = \[([^\]]*)\]/)?.[1]?.split(",").map((s) => s.trim().replace(/"/g, "")) ?? [];
    expect(autres.length).toBeGreaterThanOrEqual(1);
    expect(autres).not.toContain("Dîner");
    // « Dîner » est ajoutée en dernier, donc la plus ancienne (bas de la liste, plus récente d'abord).
    expect(script).toMatch(/\[\.\.\.c\.others\.map\([^\n]*\), \{ id: c\.campaign, name: "Dîner" \}\]/);
    expect(script).toMatch(/createdAt: new Date\(yesterday\.getTime\(\) - n \* 60_000\)/);
  });
});

describe("T127 QA tour 2 — ce que le parcours vérifie n'a pas changé", () => {
  it("chaque contrôle qui voit un défaut réintroduit est encore écrit", () => {
    const ecran = corps("T57 modifier l'écran");
    for (const texte of [
      '"double appui sur « Retirer »").toHaveCount(3)',
      '"« Retirer » : une demande").toBe(1)',
      '"double appui lent sur « Retirer »").toHaveCount(count - 1)',
      "`double appui sur « Ajouter » (ligne ${n + 1})`).toHaveCount(count + 1)",
      '"« Ajouter » : une demande").toBe(1)',
      '"double appui sur « Descendre »").toEqual([b, a])',
      '"« Descendre » : une demande").toBe(1)',
    ])
      expect(ecran, texte).toContain(texte);

    const formulaire = corps("T57 formulaire de campagne");
    for (const texte of [
      "`double appui n° ${n} sur « Ajouter »`).toHaveCount(n)",
      '"double appui sur « ↓ »").toEqual([start[1], start[0], ...start.slice(2)])',
      '"double appui sur « Retirer »").toEqual(moved.slice(1))',
    ])
      expect(formulaire, texte).toContain(texte);

    const reessayer = corps("T57 campagnes : double appui sur « Réessayer");
    expect(reessayer).toContain('await expect(button("Pause")).toBeVisible();');
    expect(reessayer).toContain("expect(sent()).toBe(1);");
    // À la souris, le second appui vise l'endroit où « Pause » arrive.
    expect(reessayer).toContain("onPhone(info) ? undefined : { x: 0.75, y: 0.25 }");

    const pause = corps("T57 campagnes : double appui sur « Pause »");
    expect(pause).toContain("`après un double appui sur « ${name} »`).toBeVisible()");
    expect(pause).toContain("`« ${name} » : une demande`).toBe(1)");

    const dupliquer = corps("T57 campagnes : double appui sur « Dupliquer »");
    expect(dupliquer).toContain("await expect(lines).toHaveCount(count + 1);\n  expect(sent()).toBe(1);");
    expect(dupliquer).toContain('getByRole("button", { name: "Dupliquer « Dîner »", exact: true })');
  });

  it("le contrôle « bouton sous le second appui » ne joue qu'à la souris, après la copie affichée", () => {
    // pressTwice n'appelle `between` qu'à la souris ; au doigt, 200 ms d'attente.
    expect(spec).toContain("if (between) await (onPhone(info) ? page.waitForTimeout(200) : between(at));");
    const dupliquer = corps("T57 campagnes : double appui sur « Dupliquer »");
    const copie = dupliquer.indexOf("await expect(lines).toHaveCount(count + 1);");
    const sous = dupliquer.indexOf("document.elementFromPoint(x, y)");
    expect(copie).toBeGreaterThanOrEqual(0);
    expect(sous).toBeGreaterThan(copie);
    // Dans `between` (avant la fin de pressTwice), pas après.
    expect(sous).toBeLessThan(dupliquer.indexOf("  });\n  await expect(lines)"));
    expect(dupliquer).toContain(".toMatch(/^Dupliquer « /)");
  });
});
