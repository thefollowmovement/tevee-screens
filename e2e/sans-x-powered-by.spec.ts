// T113 (décision de Mehdi du 2026-12-25) : contre `next start` (serveur
// construit), aucune réponse n'envoie `X-Powered-By` : pages commerçant, admin,
// connexion, page introuvable, redirection 307 du proxy, fichiers (vignette,
// fichier d'un média, capture d'écran), refus 401 / 404.
// Next n'ajoute cet en-tête qu'au moment d'envoyer une page HTML ; seul ce
// serveur montre son comportement réel (src/entetes-securite.t113.test.ts le
// vérifie sans serveur).
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3113 npx playwright test e2e/sans-x-powered-by.spec.ts
import { expect, test, type APIResponse, type Browser, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";
/** Vignette posée par scripts/e2e-parcours.ts (« Brunch du dimanche », La Verrière). */
const VIGNETTE = "/api/medias/0e2e0000-0000-4000-8000-0000000000e1/vignette";
const FICHIER = "/api/medias/0e2e0000-0000-4000-8000-0000000000e1/fichier";
/** Capture posée par scripts/e2e-capture.ts (« Terrasse », Le Comptoir). */
const CAPTURE = "/ecrans/demo-screen-comptoir-terrasse/capture";

const ip = (project: string, n: number) => `198.51.${project === "telephone" ? 14 : 13}.${n}`;

async function login(browser: Browser, email: string, net: string): Promise<Page> {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": net } });
  const page = await context.newPage();
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
  await expect(page).toHaveURL(/\/(ecrans|admin)$/);
  return page;
}

function expectNoPoweredBy(response: APIResponse, url: string, status: number, html: boolean) {
  expect(response.status(), url).toBe(status);
  if (html) expect(response.headers()["content-type"], url).toContain("text/html");
  expect(response.headers()["x-powered-by"], url).toBeUndefined();
}

test("hors connexion : connexion, page introuvable, redirections 307, fichiers refusés", async ({ browser }, info) => {
  const context = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": ip(info.project.name, 1) } });
  const { request } = context;
  expectNoPoweredBy(await request.get("/connexion", { maxRedirects: 0 }), "/connexion", 200, true);
  expectNoPoweredBy(await request.get("/adresse-inconnue", { maxRedirects: 0 }), "/adresse-inconnue", 404, true);
  for (const url of ["/ecrans", "/mediatheque", "/admin", "/admin/clients", CAPTURE]) {
    const response = await request.get(url, { maxRedirects: 0 });
    expectNoPoweredBy(response, url, 307, false);
    expect(response.headers()["location"], url).toMatch(/\/connexion$/);
  }
  expectNoPoweredBy(await request.get(VIGNETTE, { maxRedirects: 0 }), VIGNETTE, 401, false);
  await context.close();
});

test("commerçant : pages, page introuvable, capture d'écran", async ({ browser }, info) => {
  const page = await login(browser, "gerant@lecomptoir.example.com", ip(info.project.name, 2));
  for (const url of ["/ecrans", "/mediatheque", "/planning"]) {
    expectNoPoweredBy(await page.request.get(url, { maxRedirects: 0 }), url, 200, true);
  }
  expectNoPoweredBy(await page.request.get("/ecrans/nexiste-pas", { maxRedirects: 0 }), "/ecrans/nexiste-pas", 404, true);
  const capture = await page.request.get(`${CAPTURE}?v=1`, { maxRedirects: 0 });
  expectNoPoweredBy(capture, CAPTURE, 200, false);
  expect(capture.headers()["content-type"]).toContain("image/");
  // Vignette d'un autre client : 404.
  expectNoPoweredBy(await page.request.get(VIGNETTE, { maxRedirects: 0 }), VIGNETTE, 404, false);
  await page.context().close();
});

test("commerçant propriétaire : vignette et fichier du média", async ({ browser }, info) => {
  const page = await login(browser, "gerant@laverriere.example.com", ip(info.project.name, 3));
  expectNoPoweredBy(await page.request.get(VIGNETTE, { maxRedirects: 0 }), VIGNETTE, 200, false);
  // Le fichier d'origine peut manquer sur le disque des données e2e : on ne
  // vérifie que l'en-tête, quel que soit le code.
  const fichier = await page.request.get(FICHIER, { maxRedirects: 0 });
  expect(fichier.headers()["x-powered-by"], FICHIER).toBeUndefined();
  await page.context().close();
});

test("équipe Tevee : pages admin", async ({ browser }, info) => {
  const page = await login(browser, "admin@example.com", ip(info.project.name, 4));
  for (const url of ["/admin", "/admin/clients", "/admin/journal"]) {
    expectNoPoweredBy(await page.request.get(url, { maxRedirects: 0 }), url, 200, true);
  }
  await page.context().close();
});
