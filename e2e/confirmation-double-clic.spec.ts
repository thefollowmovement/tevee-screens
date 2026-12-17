// T52 (tour 2) — fenêtres de confirmation de l'équipe Tevee dans un vrai
// navigateur : ouverte et inactive jusqu'à la réponse, second clic d'un double
// clic jamais reçu par le bouton placé derrière (même si la réponse arrive
// entre les deux clics), Échap pendant l'envoi, coupure du réseau.
// Données : chaque parcours crée son client et ses utilisateurs.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome npx playwright test e2e/confirmation-double-clic.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, expectNoHorizontalScroll, expectTargetsBigEnough, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
const row = (page: Page, name: string) => page.getByTestId("utilisateur").filter({ hasText: name });

/** Fiche d'un client neuf avec trois utilisateurs : Alice et Chloé actives, Bruno désactivé. */
async function open(browser: Browser, info: TestInfo, key: string, n: number): Promise<{ admin: Page; url: string }> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 760 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.181.${n + (onPhone(info) ? 20 : 0)}` },
  });
  const admin = await context.newPage();
  await admin.goto("/connexion");
  await admin.getByLabel("E-mail").fill("parcours-admin@example.com");
  await admin.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await admin.getByRole("button", { name: "Se connecter" }).click();
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients");
  const tag = `${key}-${info.project.name}${info.repeatEachIndex}`;
  const client = admin.getByRole("form", { name: "Nouveau client" });
  await client.getByLabel("Nom du commerce").fill(`T52 ${tag}`);
  await client.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\?client=cree$/);
  const url = admin.url().split("?")[0]!;
  const form = admin.getByRole("form", { name: /^Nouvel utilisateur pour/ });
  for (const name of ["Alice", "Bruno", "Chloé"]) {
    const email = `${name === "Chloé" ? "chloe" : name.toLowerCase()}@${tag}.example.com`;
    await form.getByLabel("Nom").fill(name);
    await form.getByLabel("E-mail").fill(email);
    await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
    await expect(admin.getByTestId("mot-de-passe-initial")).toContainText(email);
  }
  await row(admin, "Bruno").getByRole("button", { name: /^Désactiver/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
  await admin.goto(url);
  return { admin, url };
}

/** Retient les envois de la page jusqu'à `release()` ; les compte. */
async function holdActions(page: Page) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const held = { count: 0, release };
  await page.route("**/admin/clients/**", async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || request.headers()["next-action"] === undefined) return route.fallback();
    held.count++;
    await gate;
    await route.continue();
  });
  return held;
}

const center = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

for (const { what, opener, confirm, pending } of [
  { what: "mot de passe", opener: /^Nouveau mot de passe initial/, confirm: "Oui, changer le mot de passe", pending: "Changement…" },
  { what: "désactiver", opener: /^Désactiver/, confirm: "Oui, désactiver", pending: "Désactivation…" },
]) {
  test(`T52 : ${what} — réponse lente : fenêtre ouverte et inactive, Échap ne permet pas un second envoi`, async ({ browser }, info) => {
    const { admin, url } = await open(browser, info, what === "désactiver" ? "lente-d" : "lente-m", what === "désactiver" ? 1 : 2);
    const held = await holdActions(admin);
    await row(admin, "Alice").getByRole("button", { name: opener }).click();
    const dialog = admin.getByRole("dialog");
    await dialog.getByRole("button", { name: confirm, exact: true }).click();
    const sending = dialog.getByRole("button", { name: pending, exact: true });
    await expect(sending).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Annuler" })).toBeDisabled();
    await expect(dialog.locator("[aria-live=polite]")).toHaveText(pending);
    if (onPhone(info)) {
      await expectNoHorizontalScroll(admin, "envoi en cours");
      await expectTargetsBigEnough(admin, "envoi en cours");
    }
    await admin.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(row(admin, "Alice").getByRole("button", { name: new RegExp(`^${pending}`) })).toBeDisabled();
    held.release();
    if (what === "désactiver") await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
    else await expect(row(admin, "Alice").getByTestId("mot-de-passe-initial")).toBeVisible();
    await expect(admin.getByRole("dialog")).toHaveCount(0);
    expect(held.count).toBe(1);
    expect(admin.url().split("?")[0]).toBe(url);
    await admin.context().close();
  });

  test(`T52 : ${what} — réponse entre les deux clics : « Réactiver » placé derrière ne reçoit rien`, async ({ browser }, info) => {
    const { admin, url } = await open(browser, info, what === "désactiver" ? "entre-d" : "entre-m", what === "désactiver" ? 3 : 4);
    await row(admin, "Alice").getByRole("button", { name: opener }).click();
    const point = await center(admin.getByRole("dialog").getByRole("button", { name: confirm, exact: true }));
    await admin.mouse.click(point.x, point.y);
    await expect(admin.getByRole("dialog")).toHaveCount(0);
    if (what === "désactiver") await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
    else await expect(row(admin, "Alice").getByTestId("mot-de-passe-initial")).toBeVisible();

    // La fenêtre est fermée : « Réactiver » de Bruno se trouve sous la souris, le second clic arrive.
    const reactivate = row(admin, "Bruno").getByRole("button", { name: /^Réactiver/ });
    const at = await center(reactivate);
    await reactivate.evaluate((el, [x, y]) => {
      el.style.position = "relative";
      el.style.zIndex = "50";
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
    }, [point.x - at.x, point.y - at.y] as const);
    let sent = 0;
    admin.on("request", (r) => {
      if (r.method() === "POST" && r.headers()["next-action"] !== undefined) sent++;
    });
    await admin.mouse.move(point.x, point.y);
    await admin.mouse.down({ clickCount: 2 });
    await admin.mouse.up({ clickCount: 2 });
    // Un vrai clic ensuite marche : il sert aussi de borne (un envoi plus tôt serait compté).
    await expect(row(admin, "Bruno")).toContainText("désactivé");
    await admin.mouse.click(point.x, point.y);
    await expect(admin).toHaveURL(/\?utilisateur=reactive$/);
    expect(sent).toBe(1);
    await admin.goto(url);
    await expect(row(admin, "Bruno")).not.toContainText("désactivé");
    await admin.context().close();
  });
}

test("T52 : Entrée gardée enfoncée sur le bouton d'ouverture — jamais confirmé ; au clavier, « Oui » marche", async ({ browser }, info) => {
  const { admin } = await open(browser, info, "entree", 6);
  let sent = 0;
  admin.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined) sent++;
  });
  const dialog = admin.getByRole("dialog");
  const button = row(admin, "Alice").getByRole("button", { name: /^Nouveau mot de passe initial/ });
  // Un nombre impair puis pair de répétitions : la fenêtre s'ouvre et se referme, « Oui » n'a jamais le focus.
  for (const repeats of [5, 6]) {
    await button.focus();
    for (let i = 0; i < repeats; i++) {
      await admin.keyboard.down("Enter");
      expect(await admin.evaluate(() => document.activeElement?.getAttribute("type"))).toBe("button");
    }
    await admin.keyboard.up("Enter");
    if ((await dialog.count()) > 0) await admin.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
  expect(sent).toBe(0);
  await button.focus();
  await admin.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Annuler", exact: true })).toBeFocused();
  await admin.keyboard.press("Tab");
  await admin.keyboard.press("Enter");
  await expect(row(admin, "Alice").getByTestId("mot-de-passe-initial")).toBeVisible();
  expect(sent).toBe(1);
  await admin.context().close();
});

test("T52 : coupure du réseau pendant l'envoi — aucune fenêtre bloquée, la fiche resservira", async ({ browser }, info) => {
  const { admin, url } = await open(browser, info, "reseau", 5);
  await admin.route("**/admin/clients/**", (route) => (route.request().method() === "POST" ? route.abort() : route.fallback()));
  await row(admin, "Alice").getByRole("button", { name: /^Nouveau mot de passe initial/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, changer le mot de passe" }).click();
  await expect(admin.getByRole("dialog")).toHaveCount(0);
  await expect(admin.getByRole("alert").or(admin.getByRole("heading", { level: 1 })).first()).toBeVisible();
  await admin.unrouteAll();
  await admin.goto(url);
  await row(admin, "Alice").getByRole("button", { name: /^Nouveau mot de passe initial/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, changer le mot de passe" }).click();
  const notice = row(admin, "Alice").getByTestId("mot-de-passe-initial");
  await expect(notice).toContainText("elle doit attendre 15 minutes avant d'essayer");
  await admin.context().close();
});
