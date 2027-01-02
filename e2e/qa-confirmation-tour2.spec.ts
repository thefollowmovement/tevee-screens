// QA T52 (tour 2) — fenêtres de confirmation de l'équipe Tevee, gestes réels :
// - deux ou trois appuis rapides (souris, ou doigt au format téléphone) sur
//   « Oui » ou « Annuler » avec un bouton « Réactiver » placé derrière ;
// - double clic sur le bouton d'OUVERTURE quand « Oui » s'affiche juste dessous ;
// - deux comptes l'un après l'autre sans recharger ; refus du serveur.
// Données : chaque parcours crée son client et ses utilisateurs.
// Lancer : npm run build puis
//   PLAYWRIGHT_CHROME_PATH=/usr/bin/google-chrome E2E_PORT=3252 npx playwright test e2e/qa-confirmation-tour2.spec.ts
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DEMO_PASSWORD, WIDTH } from "./telephone-outils";

const onPhone = (info: TestInfo) => info.project.name === "telephone";
const row = (page: Page, name: string) => page.getByTestId("utilisateur").filter({ hasText: name });
const OPEN = /^Nouveau mot de passe initial/;
const YES = "Oui, changer le mot de passe";

/** Fiche d'un client neuf : Alice et Chloé actives, Bruno désactivé. Deux onglets possibles (même session). */
async function setUp(browser: Browser, info: TestInfo, key: string, n: number): Promise<{ admin: Page; url: string }> {
  const context = await browser.newContext({
    ...info.project.use,
    ...(onPhone(info) ? { viewport: { width: WIDTH, height: 640 } } : {}),
    extraHTTPHeaders: { "x-forwarded-for": `198.51.182.${n + (onPhone(info) ? 20 : 0)}` },
  });
  const admin = await context.newPage();
  await admin.goto("/connexion");
  await admin.getByLabel("E-mail").fill("parcours-admin@example.com");
  await admin.getByLabel("Mot de passe").fill(DEMO_PASSWORD);
  await admin.getByRole("button", { name: "Se connecter" }).click();
  await expect(admin).toHaveURL(/\/admin$/);
  await admin.goto("/admin/clients");
  const tag = `qa2-${key}-${info.project.name}${info.repeatEachIndex}`;
  const client = admin.getByRole("form", { name: "Nouveau client" });
  await client.getByLabel("Nom du commerce").fill(`QA T52 ${tag}`);
  await client.getByRole("button", { name: "Créer le client" }).click();
  await expect(admin).toHaveURL(/\?client=cree$/);
  const url = admin.url().split("?")[0]!;
  const form = admin.getByRole("form", { name: /^Nouvel utilisateur pour/ });
  for (const [name, who] of [["Alice", "alice"], ["Bruno", "bruno"], ["Chloé", "chloe"]] as const) {
    await form.getByLabel("Nom").fill(name);
    await form.getByLabel("E-mail").fill(`${who}@${tag}.example.com`);
    await form.getByRole("button", { name: "Créer l'utilisateur" }).click();
    await expect(admin.getByTestId("mot-de-passe-initial")).toContainText(`${who}@`);
  }
  await row(admin, "Bruno").getByRole("button", { name: /^Désactiver/ }).click();
  await admin.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(admin).toHaveURL(/\?utilisateur=desactive$/);
  await admin.goto(url);
  return { admin, url };
}
function countActions(page: Page): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.headers()["next-action"] !== undefined) n++;
  });
  return () => n;
}
const center = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
/** Place un bouton de la page (pas de la fenêtre) sous un point de l'écran. */
async function moveUnder(button: Locator, at: { x: number; y: number }) {
  const from = await center(button);
  await button.evaluate((el, [x, y]) => Object.assign(el.style, { position: "relative", left: `${x}px`, top: `${y}px` }), [at.x - from.x, at.y - from.y] as const);
}
/** Appuis rapides au même endroit : doigt sur téléphone, sinon souris (série comptée comme un vrai double clic). */
async function press(page: Page, info: TestInfo, at: { x: number; y: number }, times: number) {
  if (onPhone(info)) {
    for (let i = 0; i < times; i++) await page.touchscreen.tap(at.x, at.y);
    return;
  }
  await page.mouse.move(at.x, at.y);
  for (let clickCount = 1; clickCount <= times; clickCount++) {
    await page.mouse.down({ clickCount });
    await page.mouse.up({ clickCount });
  }
}

for (const times of [2, 3]) {
  test(`QA T52 : ${times} appuis rapides sur « Oui », puis sur « Annuler » — « Réactiver » placé derrière ne part jamais`, async ({ browser }, info) => {
    const { admin, url } = await setUp(browser, info, `appuis${times}`, times);
    const sent = countActions(admin);
    const dialog = admin.getByRole("dialog");
    const reactivate = row(admin, "Bruno").getByRole("button", { name: /^Réactiver/, includeHidden: true });

    await row(admin, "Alice").getByRole("button", { name: OPEN }).click();
    const cancel = await center(dialog.getByRole("button", { name: "Annuler", exact: true }));
    await moveUnder(reactivate, cancel);
    await press(admin, info, cancel, times);
    await expect(dialog).toHaveCount(0);

    await admin.goto(url);
    expect(sent(), "« Annuler » n'envoie rien, ni lui ni ce qui est derrière").toBe(0);
    await expect(row(admin, "Bruno")).toContainText("désactivé");

    await row(admin, "Alice").getByRole("button", { name: OPEN }).click();
    const yes = await center(dialog.getByRole("button", { name: YES, exact: true }));
    await moveUnder(reactivate, yes);
    await press(admin, info, yes, times);
    await expect(row(admin, "Alice").getByTestId("mot-de-passe-initial")).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await admin.goto(url);
    expect(sent()).toBe(1);
    await expect(row(admin, "Bruno")).toContainText("désactivé");
    await admin.context().close();
  });
}

test("QA T52 : double appui sur le bouton d'ouverture — « Oui » affiché juste dessous n'est pas confirmé", async ({ browser }, info) => {
  const { admin } = await setUp(browser, info, "ouverture", 4);
  const sent = countActions(admin);
  const dialog = admin.getByRole("dialog");
  for (const [name, yes] of [[OPEN, YES], [/^Désactiver/, "Oui, désactiver"]] as const) {
    const open = row(admin, "Alice").getByRole("button", { name });
    await open.click();
    const at = await center(dialog.getByRole("button", { name: yes, exact: true }));
    await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await moveUnder(open, at);
    await press(admin, info, at, 2);
    // Toujours ouverte, en attente d'une vraie réponse ; puis « Annuler ».
    await expect(dialog.getByRole("button", { name: yes, exact: true })).toBeEnabled();
    await dialog.getByRole("button", { name: "Annuler", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(row(admin, "Alice")).not.toContainText("désactivé");
  expect(sent(), "rien n'est envoyé sans confirmation lue").toBe(0);
  await admin.context().close();
});

test("QA T52 : deux comptes l'un après l'autre sans recharger, puis refus du serveur — la fenêtre se ferme et ressert", async ({ browser }, info) => {
  const { admin, url } = await setUp(browser, info, "suite", 5);
  const other = await admin.context().newPage();
  await other.goto(url);
  const dialog = admin.getByRole("dialog");
  const change = async (name: string) => {
    // Ouverture au doigt elle aussi (sur téléphone) : mêler souris et doigt ferait
    // compter deux appuis sur « Oui », pour deux comptes, comme un double appui.
    const open = row(admin, name).getByRole("button", { name: OPEN });
    await open.scrollIntoViewIfNeeded();
    await press(admin, info, await center(open), 1);
    await expect(dialog).toHaveAccessibleName(`Nouveau mot de passe pour ${name} ?`);
    await press(admin, info, await center(dialog.getByRole("button", { name: YES, exact: true })), 1);
    await expect(dialog).toHaveCount(0);
  };
  const password = (name: string) => row(admin, name).getByTestId("mot-de-passe-initial").locator("code");
  await change("Alice");
  const alice = await password("Alice").innerText();
  await change("Chloé");
  const chloe = await password("Chloé").innerText();
  expect(chloe).not.toBe(alice);
  await expect(password("Alice")).toHaveText(alice);
  await change("Alice");
  await expect(password("Alice")).not.toHaveText(alice);
  await expect(password("Chloé")).toHaveText(chloe);

  // Alice désactivée dans un autre onglet : refus affiché, fenêtre fermée, Chloé toujours utilisable.
  await row(other, "Alice").getByRole("button", { name: /^Désactiver/ }).click();
  await other.getByRole("dialog").getByRole("button", { name: "Oui, désactiver" }).click();
  await expect(other).toHaveURL(/\?utilisateur=desactive$/);
  await change("Alice");
  await expect(admin.getByText("Cet utilisateur est désactivé. Réactivez d'abord son compte, puis changez le mot de passe.")).toBeVisible();
  await expect(password("Alice")).toHaveCount(0);
  await change("Chloé");
  await expect(password("Chloé")).not.toHaveText(chloe);
  await admin.context().close();
});
