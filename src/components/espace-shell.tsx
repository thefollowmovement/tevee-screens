import { Fragment, type ReactNode } from "react";
import { quitterEspace, seDeconnecter } from "@/app/actions";
import { DEFAULT_LOCALE, interpolateParts, template, translate, type Locale, type MessageKey } from "@/i18n";
import { Logo } from "./logo";
import { NavLinks, type NavItem } from "./nav-links";

const CLIENT_MENU_KEYS: readonly { href: string; key: MessageKey; exact?: boolean }[] = [
  { href: "/ecrans", key: "nav.client.screens" },
  { href: "/diffusion-express", key: "nav.client.express" },
  { href: "/campagnes", key: "nav.client.campaigns" },
  { href: "/planning", key: "nav.client.planning" },
  { href: "/mediatheque", key: "nav.client.media" },
];

const ADMIN_MENU_KEYS: readonly { href: string; key: MessageKey; exact?: boolean }[] = [
  { href: "/admin", key: "nav.admin.overview", exact: true },
  { href: "/admin/clients", key: "nav.admin.clients" },
  { href: "/admin/ecarts", key: "nav.admin.drifts" },
  { href: "/admin/journal", key: "nav.admin.log" },
  { href: "/admin/equipe", key: "nav.admin.team" },
];

function menu(keys: typeof CLIENT_MENU_KEYS, locale: Locale): readonly NavItem[] {
  return keys.map(({ key, ...item }) => ({ ...item, label: template(locale, key) }));
}

/** Menu de l'espace client (maquette), dans la langue demandée. */
export function clientMenu(locale: Locale): readonly NavItem[] {
  return menu(CLIENT_MENU_KEYS, locale);
}

/** Menu de l'espace admin, dans la langue demandée. */
export function adminMenu(locale: Locale): readonly NavItem[] {
  return menu(ADMIN_MENU_KEYS, locale);
}

/** Menus en français (référence). */
export const CLIENT_MENU: readonly NavItem[] = clientMenu(DEFAULT_LOCALE);
export const ADMIN_MENU: readonly NavItem[] = adminMenu(DEFAULT_LOCALE);

/**
 * Bandeau permanent affiché quand un admin est dans l'espace d'un client.
 * Texte noir prune sur rose (contraste 6,6:1), collé en haut de l'écran, y
 * compris sur téléphone.
 */
export function BandeauEspace({
  clientId,
  clientName,
  locale = DEFAULT_LOCALE,
}: {
  clientId: string;
  clientName: string;
  locale?: Locale;
}) {
  const text = interpolateParts<ReactNode>(template(locale, "banner.text"), {
    client: <strong className="font-bold">{clientName}</strong>,
  });
  return (
    <div
      role="region"
      aria-label={translate(locale, "banner.label")}
      data-testid="bandeau-espace"
      className="sticky top-0 z-50 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-rose px-4 py-2 text-center text-base font-semibold text-prune-noir md:h-(--bandeau-h) md:flex-nowrap md:py-0"
    >
      {/* Téléphone : un nom sans espace va à la ligne (T14r) ; ordinateur : une ligne tronquée avec « … ». */}
      <p className="min-w-0 wrap-anywhere md:truncate md:[overflow-wrap:normal]">
        {text.map((part, i) => (
          <Fragment key={i}>{part}</Fragment>
        ))}
      </p>
      <span aria-hidden="true">—</span>
      <form action={quitterEspace}>
        {/* Espace affiché par cette page : refusé s'il a changé dans un autre onglet. */}
        <input type="hidden" name="espaceClientId" value={clientId} />
        <button
          type="submit"
          className="min-h-11 rounded-lg border-2 border-prune-noir px-4 font-bold underline-offset-2 hover:bg-prune-noir hover:text-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {translate(locale, "banner.leave")}
        </button>
      </form>
    </div>
  );
}

/** Mise en page d'un espace connecté : menu latéral (en haut sur téléphone) + contenu. */
export function EspaceShell({
  menu,
  userName,
  subtitle,
  banner,
  locale = DEFAULT_LOCALE,
  children,
}: {
  menu: readonly NavItem[];
  userName: string;
  /** Nom du commerce, ou « Équipe Tevee ». */
  subtitle: string;
  banner?: ReactNode;
  /** Langue de la personne connectée (T16a). */
  locale?: Locale;
  children: ReactNode;
}) {
  return (
    // --bandeau-h : hauteur du bandeau sur ordinateur (0 sans bandeau), pour que
    // le menu latéral collé en haut ne passe pas dessous.
    <div className={`flex min-h-full flex-1 flex-col ${banner ? "[--bandeau-h:3.75rem]" : "[--bandeau-h:0px]"}`}>
      {banner}
      <div className="flex flex-1 flex-col md:flex-row">
        <aside className="flex flex-col gap-4 bg-prune-noir px-4 py-4 text-creme md:sticky md:top-(--bandeau-h) md:h-[calc(100vh-var(--bandeau-h))] md:w-64 md:shrink-0 md:gap-8 md:py-6">
          <div className="flex items-center justify-between gap-3 md:flex-col md:items-start">
            <Logo tone="light" />
            <p className="truncate text-sm text-creme/75">{subtitle}</p>
          </div>
          <nav aria-label={translate(locale, "nav.mainMenu")}>
            <NavLinks items={menu} />
          </nav>
          <div className="mt-auto hidden flex-col gap-2 md:flex">
            <p className="truncate text-sm text-creme/75">{userName}</p>
            <DeconnexionButton locale={locale} />
          </div>
        </aside>
        <main className="flex min-w-0 flex-1 flex-col gap-6 px-4 py-6 md:px-10 md:py-10">
          {children}
          <div className="mt-auto md:hidden">
            <DeconnexionButton tone="dark" locale={locale} />
          </div>
        </main>
      </div>
    </div>
  );
}

function DeconnexionButton({ tone = "light", locale }: { tone?: "light" | "dark"; locale: Locale }) {
  return (
    <form action={seDeconnecter}>
      <button
        type="submit"
        className={`min-h-11 w-full rounded-lg border px-4 text-left font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose ${
          tone === "light"
            ? "border-creme/30 text-creme hover:bg-prune"
            : "border-prune/30 text-prune hover:bg-creme"
        }`}
      >
        {translate(locale, "shell.signOut")}
      </button>
    </form>
  );
}

/**
 * Enveloppe de chaque page de l'espace client : menu, nom du commerce et
 * bandeau sont calculés par la PAGE (donc à chaque navigation), pas par un
 * layout que Next garde en mémoire entre deux pages. Ainsi, si l'espace a
 * changé dans un autre onglet, le bandeau dit toujours la vérité.
 */
export function EspaceClient({
  session,
  children,
}: {
  session: { user: { name: string; locale?: Locale }; client: { id: string; name: string }; actingAs: boolean };
  children: ReactNode;
}) {
  // Langue de la personne connectée : celle de l'admin quand il est dans l'espace d'un client.
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  return (
    <EspaceShell
      menu={clientMenu(locale)}
      userName={session.user.name}
      subtitle={session.client.name}
      locale={locale}
      banner={
        session.actingAs ? (
          <BandeauEspace clientId={session.client.id} clientName={session.client.name} locale={locale} />
        ) : undefined
      }
    >
      {children}
    </EspaceShell>
  );
}
