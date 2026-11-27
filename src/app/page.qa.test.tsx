// Tests QA (T01) : langue, titre et couleurs Tevee.
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import RootLayout, { metadata } from "./layout";

// next/font n'existe qu'à la compilation par Next : simulé ici.
vi.mock("next/font/local", () => ({
  default: () => ({ className: "police-albert", variable: "variable-albert", style: {} }),
}));
// [Dév T16a] Le layout lit la langue de la requête (asynchrone) : simulée ici,
// sans cookie ni session → français. L'anglais est testé dans src/i18n.
vi.mock("@/server/i18n/request", () => ({ getRequestLocale: async () => "fr" }));

const racine = process.cwd();

// T04 : « / » ne fait plus que rediriger selon la session (testé dans
// src/app/routing.test.tsx). Restent ici le layout et le thème.
describe("layout racine", () => {
  it("le layout déclare lang=\"fr\" et le titre de l'onglet", async () => {
    const html = renderToStaticMarkup(
      // LayoutProps de Next : params n'est pas utilisé par le layout racine.
      await RootLayout({ params: Promise.resolve({}), children: <p>contenu</p> }),
    );
    expect(html).toMatch(/<html[^>]*\blang="fr"/);
    expect(html).toContain("<p>contenu</p>");
    expect(html).toMatch(/<html[^>]*class="[^"]*variable-albert/);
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

  it("met Albert Sans (auto-hébergée par next/font/local) en tête de la pile de polices", () => {
    expect(css).toMatch(/--font-sans\s*:\s*var\(--font-albert-sans\)/);
  });
});
