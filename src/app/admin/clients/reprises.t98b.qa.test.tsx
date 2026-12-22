// @vitest-environment jsdom
// QA T98b, fiche d'un client côté équipe Tevee : cas voisins des points 1
// (focus après « Oui, désactiver », en anglais et pour le client entier),
// 3 (« ; » collé au mot d'avant, texte affiché dans la fenêtre, français et
// anglais) et 6 (encadré de création et nouveau mot de passe, deux
// utilisateurs différents créés l'un après l'autre). Actions simulées.
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminTranslator, translateAdmin } from "@/i18n/admin";
import type { Locale } from "@/i18n";
import { DeactivateButton } from "./desactivation";
import { NewUserForm } from "./formulaires";
import { NewPasswordButton } from "./mot-de-passe";
import { ResultMessage } from "./resultat";

const actions = vi.hoisted(() => ({
  creerClient: vi.fn(),
  creerRestaurant: vi.fn(),
  creerUtilisateur: vi.fn(),
  reglerRestaurantsUtilisateur: vi.fn(),
}));
vi.mock("../gestion-actions", () => actions);

const NBSP = "\u00a0";
const NNBSP = "\u202f";

beforeAll(() => {
  // jsdom ne gère pas toujours la boîte de dialogue modale.
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  }
});
beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});
afterEach(cleanup);

describe("QA T98b (1) — focus après « Oui, désactiver », cas voisins", () => {
  let answer: () => void;
  const action = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));

  /** Fiche réduite d'un client : bouton du client, message de résultat. `version` : page recréée par Next. */
  const page = (locale: Locale, active: boolean, result: ReactNode, version = 0) => {
    const t = adminTranslator(locale);
    return (
      <div key={version}>
        <a href="#retour">All clients</a>
        {active ? (
          <DeactivateButton
            action={action}
            fields={{ clientId: "client-a" }}
            label={t("admin.client.deactivate")}
            title={t("admin.deactivate.title", { name: "Le Comptoir" })}
            text={t("admin.deactivate.clientText")}
            describedBy="aide"
            locale={locale}
          />
        ) : (
          <form>
            <button type="submit">{t("admin.client.reactivate")}</button>
          </form>
        )}
        <p id="aide">{t(active ? "admin.client.deactivateHelp" : "admin.client.reactivateHelp")}</p>
        {result}
      </div>
    );
  };

  it.each<[Locale, string, string, string]>([
    ["en", "Deactivate client", "Yes, deactivate", "Deactivating…"],
    ["fr", "Désactiver le client", "Oui, désactiver", "Désactivation…"],
  ])("%s, client entier, au clavier : le message de résultat a le focus, jamais « Réactiver »", async (locale, open, confirm, pending) => {
    const user = userEvent.setup();
    const t = adminTranslator(locale);
    const { rerender } = render(page(locale, true, null));
    screen.getByRole("button", { name: open }).focus();
    await user.keyboard("{Enter}");
    screen.getByRole("button", { name: confirm }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getAllByRole("button", { name: pending })).not.toHaveLength(0));
    const done = (
      <ResultMessage role="status" className="">
        {t("admin.client.msg.deactivated")}
      </ResultMessage>
    );
    rerender(page(locale, false, done, 1));
    await act(async () => answer());
    expect(screen.getByRole("status")).toHaveFocus();
    // Une touche Entrée de trop ne réactive rien : le focus n'est pas sur le bouton.
    expect(screen.getByRole("button", { name: t("admin.client.reactivate") })).not.toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("status")).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: t("admin.client.reactivate") })).toHaveFocus();
  });

  it("anglais, refus venu du serveur alors que la fenêtre est encore ouverte : le message d'erreur prend le focus à sa fermeture", async () => {
    const user = userEvent.setup();
    const { rerender } = render(page("en", true, null));
    await user.click(screen.getByRole("button", { name: "Deactivate client" }));
    await user.click(screen.getByRole("button", { name: "Yes, deactivate" }));
    const refused = (
      <ResultMessage role="alert" className="">
        Client not found.
      </ResultMessage>
    );
    rerender(page("en", true, refused, 1));
    await act(async () => answer());
    const dialog = document.querySelector("dialog[open]");
    if (dialog) {
      // La fenêtre est restée : le focus arrive sur le message quand elle se ferme.
      await act(async () => {
        (dialog as HTMLDialogElement).close();
        dialog.dispatchEvent(new Event("close"));
      });
    }
    expect(screen.getByRole("alert")).toHaveFocus();
    await user.keyboard("{Escape}");
  });
});

describe("QA T98b (3) — « ; » de la désactivation d'un client", () => {
  /** Phrase « Vous pourrez le réactiver… » dans un texte (jusqu'au point final). */
  const sentence = (text: string, start: string) => {
    const at = text.indexOf(start);
    expect(at, `phrase « ${start} » absente`).toBeGreaterThanOrEqual(0);
    return text.slice(at, text.indexOf(".", at) + 1);
  };

  async function openDialog(locale: Locale) {
    const user = userEvent.setup();
    const t = adminTranslator(locale);
    render(
      <DeactivateButton
        action={async () => undefined}
        fields={{ clientId: "client-a" }}
        label={t("admin.client.deactivate")}
        title={t("admin.deactivate.title", { name: "Le Comptoir" })}
        text={t("admin.deactivate.clientText")}
        locale={locale}
      />,
    );
    await user.click(screen.getByRole("button", { name: t("admin.client.deactivate") }));
    return screen.getByRole("dialog", { name: t("admin.deactivate.title", { name: "Le Comptoir" }) });
  }

  it("français, fenêtre affichée : espace insécable avant chaque « ; » de la phrase, aucune espace ordinaire ni retour à la ligne possible", async () => {
    const dialog = await openDialog("fr");
    const text = within(dialog).getByText(/Vous pourrez le réactiver/).textContent ?? "";
    const phrase = sentence(text, "Vous pourrez le réactiver");
    expect(phrase).toMatch(/^Vous pourrez le réactiver[\u00a0\u202f]; la diffusion express, elle, ne reviendra pas\.$/);
    // Chaque « ; » de la phrase est précédé d'une espace insécable (normale ou fine), jamais d'une espace ordinaire ou d'un saut.
    const before = [...phrase.matchAll(/(.);/g)].map((m) => m[1]);
    expect(before.length).toBeGreaterThan(0);
    for (const c of before) expect([NBSP, NNBSP]).toContain(c);
    expect(phrase).not.toMatch(/[ \t\n\r];/);
    // Le texte n'a pas été coupé en morceaux : une seule chaîne dans le paragraphe.
    const paragraph = within(dialog).getByText(/Vous pourrez le réactiver/);
    expect(paragraph.childNodes).toHaveLength(1);
  });

  it("anglais, fenêtre affichée : phrase équivalente sans « ; » ni espace devant une ponctuation", async () => {
    const dialog = await openDialog("en");
    const text = within(dialog).getByText(/You can reactivate them/).textContent ?? "";
    const phrase = sentence(text, "You can reactivate them");
    expect(phrase).toBe("You can reactivate them, but the express broadcast won't come back.");
    expect(text).not.toMatch(/[ \u00a0\u202f][;:!?,.]/);
  });

  it("le texte source français et le texte affiché sont identiques (l'espace insécable n'est ni perdue ni doublée)", async () => {
    const dialog = await openDialog("fr");
    const source = translateAdmin("fr", "admin.deactivate.clientText");
    expect(within(dialog).getByText(/Vous pourrez le réactiver/).textContent).toBe(source);
    expect(source.match(/[\u00a0\u202f]/g)).toHaveLength(1);
  });
});

describe("QA T98b (6) — encadré de création, deux utilisateurs différents", () => {
  const LEA = { id: "u-lea", name: "Léa", email: "lea@example.com" };
  const ZOE = { id: "u-zoe", name: "Zoé", email: "zoe@example.com" };
  const LEA_FIRST = "lea-creation";
  const ZOE_FIRST = "zoe-creation";
  const renewLea = vi.fn();
  const renewZoe = vi.fn();

  const show = (locale: Locale = "fr") =>
    render(
      <>
        <div data-testid="lea">
          <NewPasswordButton action={renewLea} clientId="client-a" user={LEA} locale={locale} />
        </div>
        <div data-testid="zoe">
          <NewPasswordButton action={renewZoe} clientId="client-a" user={ZOE} locale={locale} />
        </div>
        <div data-testid="creation">
          <NewUserForm clientId="client-a" clientName="Le Comptoir" locale={locale} />
        </div>
      </>,
    );
  const labels = (locale: Locale) => {
    const t = adminTranslator(locale);
    return {
      name: t("admin.newUser.name"),
      email: t("admin.newUser.email"),
      submit: t("admin.newUser.submit"),
      renew: t("admin.newPassword.button"),
      confirm: t("admin.newPassword.confirm"),
    };
  };
  async function create(user: ReturnType<typeof userEvent.setup>, who: typeof LEA, password: string, locale: Locale = "fr") {
    const l = labels(locale);
    actions.creerUtilisateur.mockResolvedValueOnce({ status: "created", name: who.name, email: who.email, initialPassword: password });
    await user.type(screen.getByLabelText(l.name), who.name);
    await user.type(screen.getByLabelText(l.email), who.email);
    await user.click(screen.getByRole("button", { name: l.submit }));
    expect(await screen.findByText(password)).toBeInTheDocument();
  }
  async function renew(user: ReturnType<typeof userEvent.setup>, box: string, locale: Locale = "fr") {
    const l = labels(locale);
    await user.click(within(screen.getByTestId(box)).getByRole("button", { name: new RegExp(`^${l.renew}`) }));
    await user.click(within(screen.getByTestId(box)).getByRole("button", { name: l.confirm }));
  }
  const creationPasswords = () =>
    within(screen.getByTestId("creation"))
      .queryAllByTestId("mot-de-passe-initial")
      .map((n) => n.querySelector("code")?.textContent);

  it("Léa puis Zoé créées ; nouveau mot de passe pour Léa : l'encadré de Zoé reste ; puis pour Zoé : il disparaît", async () => {
    const user = userEvent.setup();
    renewLea.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: "lea-nouveau" });
    renewZoe.mockResolvedValue({ status: "created", name: ZOE.name, email: ZOE.email, initialPassword: "zoe-nouveau" });
    show();
    await create(user, LEA, LEA_FIRST);
    await create(user, ZOE, ZOE_FIRST);
    expect(creationPasswords()).toEqual([ZOE_FIRST]);
    expect(screen.queryByText(LEA_FIRST)).toBeNull();

    await renew(user, "lea");
    expect(await screen.findByText("lea-nouveau")).toBeInTheDocument();
    // Le mot de passe de Zoé marche toujours : son encadré reste.
    expect(creationPasswords()).toEqual([ZOE_FIRST]);

    await renew(user, "zoe");
    expect(await screen.findByText("zoe-nouveau")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([]);
    expect(screen.queryByText(ZOE_FIRST)).toBeNull();
    // Le nouveau mot de passe de Léa reste affiché (il marche toujours).
    expect(screen.getByText("lea-nouveau")).toBeInTheDocument();
  });

  it("nouveau mot de passe refusé puis accepté pour le même utilisateur : l'encadré reste après le refus, disparaît après l'accord", async () => {
    const user = userEvent.setup();
    renewZoe
      .mockResolvedValueOnce({ status: "error", message: "Réessayez." })
      .mockResolvedValueOnce({ status: "created", name: ZOE.name, email: ZOE.email, initialPassword: "zoe-nouveau" });
    show();
    await create(user, ZOE, ZOE_FIRST);
    await renew(user, "zoe");
    expect(await screen.findByText("Réessayez.")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([ZOE_FIRST]);
    await renew(user, "zoe");
    expect(await screen.findByText("zoe-nouveau")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([]);
  });

  it("nouveau mot de passe d'abord, création d'un autre ensuite : l'encadré du nouveau compte s'affiche, puis le renouvellement de l'ancien ne le cache pas", async () => {
    const user = userEvent.setup();
    renewLea.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: "lea-nouveau" });
    show();
    await create(user, LEA, LEA_FIRST);
    await renew(user, "lea");
    expect(await screen.findByText("lea-nouveau")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([]);
    await create(user, ZOE, ZOE_FIRST);
    expect(creationPasswords()).toEqual([ZOE_FIRST]);
    renewLea.mockResolvedValue({ status: "created", name: LEA.name, email: LEA.email, initialPassword: "lea-encore" });
    await renew(user, "lea");
    expect(await screen.findByText("lea-encore")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([ZOE_FIRST]);
  });

  it("anglais : même règle", async () => {
    const user = userEvent.setup();
    renewZoe.mockResolvedValue({ status: "created", name: ZOE.name, email: ZOE.email, initialPassword: "zoe-new" });
    show("en");
    await create(user, ZOE, ZOE_FIRST, "en");
    await renew(user, "zoe", "en");
    expect(await screen.findByText("zoe-new")).toBeInTheDocument();
    expect(creationPasswords()).toEqual([]);
  });
});
