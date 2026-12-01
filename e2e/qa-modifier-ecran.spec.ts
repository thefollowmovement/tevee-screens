// QA T08b (tours 1 et 2) — « Modifier un écran » dans un vrai navigateur, contre
// `next start` et un client à part, « La Fabrique » (scripts/e2e-editeur.ts,
// T14q : Devanture avec un élément « Tartine du matin 4 € », jamais publié,
// deux médias pas encore envoyés, dont une vidéo ; écran pas encore préparé par l'équipe Tevee).
// À part parce que le second parcours vide la liste de l'écran : sur Le
// Comptoir, il cassait les parcours lancés après lui.
// Lancer : npm run build && PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3197 npx playwright test e2e/qa-modifier-ecran.spec.ts
import { expect, test, type Browser, type Page } from "@playwright/test";
import { smallTargets } from "./telephone-outils";

const DEMO_PASSWORD = "demo-tevee-2026";
const DEVANTURE = "/ecrans/e2e-screen-la-fabrique-devanture";
const JARGON = /xibo|widget|playlist|layout|\/api\/|\b[45]\d\d\b/i;

async function loginFabrique(browser: Browser, net: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": net } });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill("gerant@lafabrique.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  return page;
}

const ip = (project: string, n: number) => `198.51.${project === "telephone" ? 82 : 81}.${n}`;

test("mise en page : aucune barre horizontale, toutes les zones cliquables ≥ 44 px, accès refusé à l'écran d'un autre client", async ({ browser }, info) => {
  const page = await loginFabrique(browser, ip(info.project.name, 1));
  const xiboCalls: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(new URL(page.url()).origin)) xiboCalls.push(r.url());
  });
  await page.goto(DEVANTURE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Modifier l'écran « Devanture »");
  const width = page.viewportSize()!.width;
  expect(
    await page.evaluate(
      (w) => document.documentElement.scrollWidth <= w && [...document.querySelectorAll("main *")].every((el) => el.getBoundingClientRect().right <= w + 1),
      width,
    ),
  ).toBe(true);

  // Un élément dans la liste (données de démonstration), réglages ouverts pour mesurer aussi les champs.
  await expect(page.getByTestId("element-ecran")).toHaveCount(1);
  await page.getByText("Modifier la durée et la période").click();
  await expect(page.getByLabel("Durée d'affichage (en secondes)")).toBeVisible();
  // Toutes les commandes visibles de la page et du menu (boutons, liens, résumés, champs, listes) :
  // ≥ 44 × 44 px, mesurées avec la règle partagée de T14o (docs/decisions.md) : le champ
  // fichier invisible (`sr-only`) de la zone de dépôt est mesuré par sa `label`
  // « Choisir un fichier », la vraie zone de toucher.
  const small = await smallTargets(page);
  expect(small).toEqual([]);
  // Le texte visible ne contient aucun jargon technique.
  expect(await page.locator("main").innerText()).not.toMatch(JARGON);
  // Le navigateur n'appelle que notre application.
  expect(xiboCalls).toEqual([]);

  // Écrans d'autres clients, identifiants farfelus : 404.
  for (const id of ["demo-screen-martin-caisse", "demo-screen-comptoir-vitrine", "demo-item-vitrine-1", "abc%00def", "9".repeat(2000)]) {
    const r = await page.request.get(`/ecrans/${id}`, { maxRedirects: 0 });
    expect(r.status(), id).toBe(404);
  }
  await page.context().close();
});

test("parcours au clavier : réglages (heure sautée refusée, heure répétée acceptée), Publier refusé lisiblement, Annuler avec confirmation", async ({ browser }, info) => {
  // Modifie les données de La Fabrique : une seule fois, au dernier projet (« telephone »),
  // pour que la mise en page soit mesurée avant, avec un élément dans la liste, sur les deux formats.
  test.skip(info.project.name !== "telephone", "parcours qui modifie les données : joué une seule fois");
  const page = await loginFabrique(browser, ip(info.project.name, 2));
  await page.goto(DEVANTURE);
  const row = page.getByTestId("element-ecran").first();
  await expect(row).toContainText("Tartine du matin 4 €");
  await expect(page.getByTestId("compteur-modifications")).toHaveText("1 modification pas encore publiée");

  // Mini médiathèque : médias pas encore envoyés → pas de bouton « Ajouter ».
  // Deux médias de La Fabrique (une image, une vidéo), aucun ajoutable.
  await expect(page.getByTestId("mini-media")).toHaveCount(2);
  await expect(page.getByRole("button", { name: /^Ajouter « / })).toHaveCount(0);
  await expect(page.getByTestId("mini-media").first()).toContainText("Non disponible");
  await expect(page.getByTestId("mini-media").filter({ hasText: "Atelier en vidéo" })).toContainText("Non disponible");

  // Ouvrir les réglages au clavier.
  await row.getByText("Modifier la durée et la période").focus();
  await page.keyboard.press("Enter");
  const duree = row.getByLabel("Durée d'affichage (en secondes)");
  await expect(duree).toBeVisible();
  await duree.fill("20");
  await row.getByLabel("À partir du").fill("2026-03-29T02:30");
  await row.getByRole("button", { name: "Enregistrer" }).press("Enter");
  const status = row.getByRole("status").last();
  await expect(status).toContainText("n'existe pas à Paris");
  await expect(status).not.toContainText(JARGON);
  // Français correct, et la saisie reste dans les champs pour être corrigée (corrigé au tour 2 : assertions strictes).
  await expect(status).toContainText("pour le début de la période");
  await expect(row.getByLabel("À partir du")).toHaveValue("2026-03-29T02:30");
  await expect(duree).toHaveValue("20");
  // Le résumé de la ligne, lui, n'a pas bougé (rien d'enregistré).
  await expect(row).not.toContainText("Durée : 20 s");

  // Tour 2 : fin avant le début → refus, les trois champs gardent la saisie.
  await row.getByLabel("À partir du").fill("2026-11-02T10:00");
  await row.getByLabel("Jusqu'au").fill("2026-11-01T10:00");
  await row.getByRole("button", { name: "Enregistrer" }).press("Enter");
  await expect(status).toContainText("La fin de la période d'affichage doit être après son début.");
  await expect(duree).toHaveValue("20");
  await expect(row.getByLabel("À partir du")).toHaveValue("2026-11-02T10:00");
  await expect(row.getByLabel("Jusqu'au")).toHaveValue("2026-11-01T10:00");

  // Tour 2 : durée hors bornes bloquée par le navigateur (rien n'est envoyé), saisie gardée.
  await duree.fill("90000");
  await row.getByRole("button", { name: "Enregistrer" }).click();
  await expect(duree).toHaveValue("90000");
  expect(await duree.evaluate((el: HTMLInputElement) => el.validity.rangeOverflow)).toBe(true);

  // Correction : seule la fin est changée, le reste de la saisie gardée est réutilisé.
  await duree.fill("20");
  await row.getByLabel("Jusqu'au").fill("2026-11-03T10:00");
  await row.getByRole("button", { name: "Enregistrer" }).press("Enter");
  await expect(page.getByTestId("element-ecran").first()).toContainText("Période : Du 02/11/2026 10:00 au 03/11/2026 10:00");
  await expect(status).toContainText("Enregistré");
  await expect(row.getByLabel("À partir du")).toHaveValue("2026-11-02T10:00");
  await expect(row.getByLabel("Jusqu'au")).toHaveValue("2026-11-03T10:00");

  await duree.fill("20");
  await row.getByLabel("À partir du").fill("2026-10-25T02:30");
  await row.getByLabel("Jusqu'au").fill("2026-10-25T03:30");
  await row.getByRole("button", { name: "Enregistrer" }).press("Enter");
  await expect(page.getByTestId("element-ecran").first()).toContainText("Durée : 20 s");
  await expect(page.getByTestId("element-ecran").first()).toContainText("Période : Du 25/10/2026 02:30 (heure d'été) au 25/10/2026 03:30");
  // Après le succès, les champs montrent les valeurs enregistrées.
  await expect(duree).toHaveValue("20");
  await expect(row.getByLabel("À partir du")).toHaveValue("2026-10-25T02:30");
  await expect(row.getByLabel("Jusqu'au")).toHaveValue("2026-10-25T03:30");

  // Publier : refus lisible (écran pas encore préparé / média pas prêt), jamais « publié ».
  await page.getByRole("button", { name: "Publier sur l'écran" }).press("Enter");
  const barre = page.getByRole("region", { name: "Publication" });
  await expect(barre.getByRole("status")).not.toBeEmpty();
  await expect(barre.getByRole("status")).not.toContainText(/^Publié|Publication demandée/);
  await expect(barre.getByRole("status")).not.toContainText(JARGON);

  // Annuler : confirmation au clavier, liste vide (jamais publié).
  await barre.getByRole("button", { name: "Annuler" }).focus();
  await page.keyboard.press("Enter");
  await expect(barre.getByText(/Annuler la modification \?/)).toBeFocused();
  // Tour 2 : « Non, garder mes modifications » rend le focus à « Annuler ».
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(barre.getByRole("button", { name: "Non, garder mes modifications" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(barre.getByRole("button", { name: "Annuler" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(barre.getByText(/Annuler la modification \?/)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(barre.getByRole("button", { name: "Oui, annuler les modifications" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(barre.getByRole("status")).toContainText("rien n'avait encore été publié sur cet écran, la liste est vide");
  await expect(page.getByText("Rien ne passe encore sur cet écran.")).toBeVisible();
  await expect(page.getByTestId("compteur-modifications")).toHaveText("Aucune modification à publier");
  await page.context().close();
});
