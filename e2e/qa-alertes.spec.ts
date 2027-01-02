// T12 — QA : pages des alertes et du journal sur téléphone et ordinateur :
// pas de défilement horizontal, zones cliquables d'au moins 44 px, entrées
// piégées dans l'URL du journal. Lecture seule (ne marque aucune alerte).
import { expect, test, type Page } from "@playwright/test";

const DEMO_PASSWORD = "demo-tevee-2026";

async function login(page: Page, email: string) {
  await page.goto("/connexion");
  await page.getByLabel("E-mail").fill(email);
  await page.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await page.getByRole("button", { name: "Se connecter" }).click();
}

async function checkLayout(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, "défilement horizontal de la page").toBeLessThanOrEqual(0);
  const small = await page.evaluate(() =>
    [...document.querySelectorAll("main a, main button, main select, main summary, main input:not([type=hidden])")]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && !el.closest(".sr-only");
      })
      .map((el) => ({ text: (el.textContent ?? "").trim().slice(0, 40), h: el.getBoundingClientRect().height }))
      .filter((x) => x.h < 44),
  );
  expect(small, "zones cliquables < 44 px").toEqual([]);
}

test("client : /alertes et Mes écrans sans défilement horizontal, cibles ≥ 44 px", async ({ page }) => {
  await login(page, "gerant@lecomptoir.example.com");
  await expect(page).toHaveURL(/\/ecrans$/);
  await checkLayout(page);
  await page.goto("/alertes");
  await expect(page.getByRole("heading", { level: 1, name: "Alertes" })).toBeVisible();
  await checkLayout(page);
});

test("admin : /admin (alertes) et /admin/journal sans défilement horizontal de la page, cibles ≥ 44 px", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("region", { name: "Alertes ouvertes" })).toBeVisible();
  await checkLayout(page);
  await page.goto("/admin/journal");
  await expect(page.getByRole("heading", { level: 1, name: "Journal" })).toBeVisible();
  await checkLayout(page);
});

test("journal : paramètres piégés dans l'URL, jamais d'erreur serveur", async ({ page }) => {
  await login(page, "admin@example.com");
  await expect(page).toHaveURL(/\/admin$/);
  for (const q of ["page=0", "page=-1", "page=abc", "page=99999999999999", "action=%25", "action=%27", "client=%25", "action=%00", "client=%00"]) {
    const response = await page.goto(`/admin/journal?${q}`);
    expect(response?.status(), q).toBe(200);
    await expect(page.getByTestId("journal-total"), q).toBeVisible();
  }
});
