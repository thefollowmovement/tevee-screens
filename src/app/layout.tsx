import type { Metadata } from "next";
import "./globals.css";

// Police : pile CSS « Albert Sans » puis polices système (voir globals.css).
// next/font/google n'est pas utilisé : le téléchargement de la police depuis
// Google Fonts échoue dans l'environnement de build des agents (403).

export const metadata: Metadata = {
  title: "Tevee Screens",
  description: "Interface de gestion des écrans Tevee",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="fr" className="h-full antialiased">
      <body className="flex min-h-full flex-col">{children}</body>
    </html>
  );
}
