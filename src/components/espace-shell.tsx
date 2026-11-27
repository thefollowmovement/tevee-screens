import type { ReactNode } from "react";
import { quitterEspace, seDeconnecter } from "@/app/actions";
import { Logo } from "./logo";
import { NavLinks, type NavItem } from "./nav-links";

/** Menu de l'espace client (maquette). */
export const CLIENT_MENU: readonly NavItem[] = [
  { href: "/ecrans", label: "Mes écrans" },
  { href: "/diffusion-express", label: "Diffusion express" },
  { href: "/campagnes", label: "Campagnes" },
  { href: "/planning", label: "Planning" },
  { href: "/mediatheque", label: "Médiathèque" },
];

/** Menu de l'espace admin. */
export const ADMIN_MENU: readonly NavItem[] = [
  { href: "/admin", label: "Vue d'ensemble", exact: true },
  { href: "/admin/clients", label: "Clients" },
  { href: "/admin/ecarts", label: "Écarts avec Xibo" },
  { href: "/admin/journal", label: "Journal" },
];

/**
 * Bandeau permanent affiché quand un admin est dans l'espace d'un client.
 * Texte noir prune sur rose (contraste 6,6:1), collé en haut de l'écran, y
 * compris sur téléphone.
 */
export function BandeauEspace({ clientId, clientName }: { clientId: string; clientName: string }) {
  return (
    <div
      role="region"
      aria-label="Espace client ouvert"
      data-testid="bandeau-espace"
      className="sticky top-0 z-50 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 bg-rose px-4 py-2 text-center text-base font-semibold text-prune-noir md:h-(--bandeau-h) md:flex-nowrap md:py-0"
    >
      <p className="min-w-0 md:truncate">
        Vous êtes dans l&apos;espace de <strong className="font-bold">{clientName}</strong>
      </p>
      <span aria-hidden="true">—</span>
      <form action={quitterEspace}>
        {/* Espace affiché par cette page : refusé s'il a changé dans un autre onglet. */}
        <input type="hidden" name="espaceClientId" value={clientId} />
        <button
          type="submit"
          className="min-h-11 rounded-lg border-2 border-prune-noir px-4 font-bold underline-offset-2 hover:bg-prune-noir hover:text-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          Quitter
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
  children,
}: {
  menu: readonly NavItem[];
  userName: string;
  /** Nom du commerce, ou « Équipe Tevee ». */
  subtitle: string;
  banner?: ReactNode;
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
          <nav aria-label="Menu principal">
            <NavLinks items={menu} />
          </nav>
          <div className="mt-auto hidden flex-col gap-2 md:flex">
            <p className="truncate text-sm text-creme/75">{userName}</p>
            <DeconnexionButton />
          </div>
        </aside>
        <main className="flex min-w-0 flex-1 flex-col gap-6 px-4 py-6 md:px-10 md:py-10">
          {children}
          <div className="mt-auto md:hidden">
            <DeconnexionButton tone="dark" />
          </div>
        </main>
      </div>
    </div>
  );
}

function DeconnexionButton({ tone = "light" }: { tone?: "light" | "dark" }) {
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
        Se déconnecter
      </button>
    </form>
  );
}

/** Page « bientôt disponible » (contenu des tickets suivants). */
export function BientotDisponible({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <h1 className="text-3xl font-bold tracking-tight text-prune">{title}</h1>
      <div className="rounded-2xl bg-creme p-6 text-prune">
        <p className="text-lg font-semibold">Bientôt disponible</p>
        <p className="mt-1 text-prune/80">
          {children ?? "Cette partie de l'interface arrive dans une prochaine version."}
        </p>
      </div>
    </>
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
  session: { user: { name: string }; client: { id: string; name: string }; actingAs: boolean };
  children: ReactNode;
}) {
  return (
    <EspaceShell
      menu={CLIENT_MENU}
      userName={session.user.name}
      subtitle={session.client.name}
      banner={session.actingAs ? <BandeauEspace clientId={session.client.id} clientName={session.client.name} /> : undefined}
    >
      {children}
    </EspaceShell>
  );
}
