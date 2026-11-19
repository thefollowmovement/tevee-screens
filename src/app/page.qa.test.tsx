// Tests QA (T01) : page d'accueil « Tevee Screens », langue et couleurs Tevee.
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import RootLayout, { metadata } from "./layout";
import Home from "./page";

const racine = process.cwd();

describe("page d'accueil", () => {
  it("affiche le titre « Tevee Screens » dans un <h1> unique", () => {
    const html = renderToStaticMarkup(<Home />);
    const titres = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/g) ?? [];
    expect(titres).toHaveLength(1);
    expect(titres[0]).toContain("Tevee Screens");
  });

  it("utilise les couleurs Tevee (fond, rose, prune)", () => {
    const html = renderToStaticMarkup(<Home />);
    expect(html).toContain("bg-fond");
    expect(html).toContain("bg-rose");
    expect(html).toMatch(/text-prune(-noir)?\b/);
  });

  it("le layout déclare lang=\"fr\" et le titre de l'onglet", () => {
    const html = renderToStaticMarkup(
      // LayoutProps de Next : params n'est pas utilisé par le layout racine.
      <RootLayout params={Promise.resolve({})}>
        <p>contenu</p>
      </RootLayout>,
    );
    expect(html).toMatch(/<html[^>]*\blang="fr"/);
    expect(html).toContain("<p>contenu</p>");
    expect(metadata.title).toBe("Tevee Screens");
  });
});

describe("thème Tevee (globals.css)", () => {
  const css = readFileSync(path.join(racine, "src/app/globals.css"), "utf8").toLowerCase();

  it.each([
    ["prune-noir", "#0d060b"],
    ["prune", "#23131e"],
    ["rose", "#ff488b"],
    ["creme", "#fbf4e8"],
    ["fond", "#f8f3f5"],
  ])("définit --color-%s = %s", (nom, valeur) => {
    expect(css).toMatch(new RegExp(`--color-${nom}\\s*:\\s*${valeur}\\s*;`));
  });

  it("met Albert Sans en tête de la pile de polices", () => {
    expect(css).toMatch(/--font-sans\s*:\s*"albert sans"/);
  });
});
