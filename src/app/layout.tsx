import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { getRequestLocale } from "@/server/i18n/request";
import "./globals.css";

// Police Albert Sans auto-hébergée (paquet @fontsource-variable/albert-sans,
// licence OFL) : servie par notre app, préchargée, aucune requête vers Google.
// Sous-ensemble « latin » : couvre le français (accents, œ, €). Police
// variable : toutes les graisses de 100 à 900 dans un seul fichier.
const albertSans = localFont({
  src: "../../node_modules/@fontsource-variable/albert-sans/files/albert-sans-latin-wght-normal.woff2",
  weight: "100 900",
  style: "normal",
  display: "swap",
  variable: "--font-albert-sans",
  adjustFontFallback: "Arial",
});

// Description bilingue (T16c1) : `metadata` reste statique (pas de
// `generateMetadata` ici, qui obligerait à lire la session pour chaque page) ;
// chaque page donne son titre dans la langue de la personne.
export const metadata: Metadata = {
  title: "Tevee Screens",
  description: "Interface de gestion des écrans Tevee · Tevee screen management",
};

export const viewport: Viewport = {
  themeColor: "#0d060b",
};

/**
 * `<html lang>` : langue de la requête (T16a) — celle de l'utilisateur
 * connecté, sinon le cookie de la page de connexion, sinon le français.
 * Recalculé quand la langue change (cookie posé ou `revalidatePath` du layout).
 */
export default async function RootLayout({ children }: LayoutProps<"/">) {
  const locale = await getRequestLocale();
  return (
    <html lang={locale} className={`${albertSans.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
