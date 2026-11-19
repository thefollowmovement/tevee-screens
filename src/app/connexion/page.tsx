import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Logo } from "@/components/logo";
import { getCurrentSession } from "@/server/auth/next";
import { homePathFor } from "@/server/auth/session";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Connexion — Tevee Screens" };

export default async function ConnexionPage() {
  const session = await getCurrentSession();
  if (session) redirect(homePathFor(session));
  return (
    <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
        <Logo />
        <div className="flex flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight text-prune">Connexion</h1>
          <p className="text-prune/75">Gérez les écrans de votre commerce.</p>
        </div>
        <LoginForm />
      </div>
    </main>
  );
}
