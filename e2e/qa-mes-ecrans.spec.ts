// QA T05b — « Mes écrans » dans un vrai navigateur, contre `next start` et les
// données de démonstration (Le Comptoir : Vitrine en ligne, Terrasse hors ligne).
// Lancer : PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/qa-mes-ecrans.spec.ts
import { expect, test, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function loginComptoir(browser: Browser, net: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": net } });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill("gerant@lecomptoir.example.com");
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/ecrans$/);
  return page;
}

const ip = (project: string, n: number) => `198.51.${project === "telephone" ? 2 : 1}.${n}`;

test("route de l'image : HEAD et POST, identifiant avec NUL, identifiants farfelus", async ({ browser }, info) => {
  test.setTimeout(180_000);
  // Une session neuve par requête : une requête n'influence pas la suivante.
  let n = 30;
  const status = async (method: string, path: string) => {
    const page = await loginComptoir(browser, ip(info.project.name, n++));
    const r = await page.request.fetch(path, { method, maxRedirects: 0 });
    await page.context().close();
    return r.status();
  };
  const results: Record<string, number> = {};
  results["HEAD propre écran sans capture"] = await status("HEAD", "/ecrans/demo-screen-comptoir-vitrine/capture");
  results["HEAD écran d'un autre client"] = await status("HEAD", "/ecrans/demo-screen-martin-caisse/capture");
  results["POST"] = await status("POST", "/ecrans/demo-screen-comptoir-vitrine/capture");
  for (const id of ["-1", "9".repeat(3000), "%27%20OR%20%271%27%3D%271", "..%2F..%2Fetc%2Fpasswd"]) {
    results[`image ${id.slice(0, 12)}`] = await status("GET", `/ecrans/${id}/capture`);
    results[`page ${id.slice(0, 12)}`] = await status("GET", `/ecrans/${id}`);
  }
  results["image NUL"] = await status("GET", "/ecrans/abc%00def/capture");
  results["page NUL"] = await status("GET", "/ecrans/abc%00def");
  expect(results).toEqual({
    "HEAD propre écran sans capture": 404,
    "HEAD écran d'un autre client": 404,
    POST: 405,
    "image -1": 404,
    "page -1": 404,
    "image 999999999999": 404,
    "page 999999999999": 404,
    "image %27%20OR%20%": 404,
    "page %27%20OR%20%": 404,
    "image ..%2F..%2Fet": 404,
    "page ..%2F..%2Fet": 404,
    "image NUL": 404,
    "page NUL": 404,
  });
});

test("téléphone / ordinateur : aucune barre de défilement horizontale, même avec un nom d'écran très long", async ({ browser }, info) => {
  const page = await loginComptoir(browser, ip(info.project.name, 11));
  // Largeur réelle de l'écran (sur téléphone, window.innerWidth s'élargit avec le contenu).
  const width = page.viewportSize()!.width;
  const noOverflow = async () =>
    page.evaluate(
      (w) => document.documentElement.scrollWidth <= w && [...document.querySelectorAll("main *")].every((el) => el.getBoundingClientRect().right <= w + 1),
      width,
    );
  expect(await noOverflow()).toBe(true);

  // Toutes les zones cliquables de la page ≥ 44 px de haut.
  const cards = page.getByTestId("carte-ecran");
  for (const loc of [
    page.getByRole("link", { name: "Diffuser une promo maintenant" }),
    cards.getByRole("link", { name: /Modifier/ }).first(),
    cards.getByRole("button", { name: /Rafraîchir la capture/ }).first(),
    page.getByRole("link", { name: "Voir le planning" }),
  ]) {
    const box = (await loc.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
  }

  // Nom de 120 caractères sans espace (ex. « ECRAN_VITRINE_PRINCIPALE_… ») : on
  // remplace le texte dans le DOM (React affiche le nom comme du texte brut),
  // avec les vraies classes CSS de la page.
  const longName = "B".repeat(120);
  await page.evaluate((name) => {
    const terrasseCard = [...document.querySelectorAll('[data-testid="carte-ecran"] h2')].find((h) => h.textContent === "Terrasse");
    if (terrasseCard) terrasseCard.textContent = name;
  }, longName);
  expect(await noOverflow(), "titre de carte").toBe(true);

  await page.evaluate((name) => {
    const strong = document.querySelector('[data-testid="alerte-hors-ligne"] strong');
    if (strong) strong.textContent = `L'écran « ${name} » ne répond plus depuis 2 h`;
  }, longName);
  expect(await noOverflow(), "bandeau d'alerte hors ligne").toBe(true);
  await page.context().close();
});

test("ouvrir l'image d'une capture ne déconnecte pas l'utilisateur", async ({ browser }, info) => {
  const page = await loginComptoir(browser, ip(info.project.name, 13));
  // C'est ce que fait la balise <img> de chaque carte qui a une capture.
  const r = await page.request.get("/ecrans/demo-screen-comptoir-vitrine/capture", { maxRedirects: 0 });
  expect(r.status()).toBe(404); // pas de capture dans les données de démonstration
  const cleared = r.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && /session_token=;/.test(h.value));
  expect(cleared, "la route de l'image efface le cookie de session").toEqual([]);
  await page.goto("/ecrans");
  await expect(page).toHaveURL(/\/ecrans$/);
  await page.context().close();
});

test("rafraîchir la capture sur un écran hors ligne : messages cohérents au 1er et au 2e clic", async ({ browser }, info) => {
  const page = await loginComptoir(browser, ip(info.project.name, 12));
  const terrasse = page.getByTestId("carte-ecran").filter({ has: page.getByRole("heading", { name: "Terrasse" }) });
  const bouton = terrasse.getByRole("button", { name: /Rafraîchir la capture/ });
  await bouton.click();
  // 1er projet : « demandée … dès que l'écran sera de nouveau connecté » ; le
  // 2e projet partage la base : la demande existe déjà.
  await expect(terrasse.getByRole("status")).toHaveText(/^Capture (déjà )?demandée/);
  await bouton.click();
  await expect(terrasse.getByRole("status")).toHaveText(/^Capture déjà demandée/);
  // L'écran est hors ligne : pas de promesse « bientôt ».
  await expect(terrasse.getByRole("status")).not.toHaveText(/bientôt|d'ici une minute/);
  await page.context().close();
});
