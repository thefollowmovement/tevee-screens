import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LanguageSwitcher } from "@/components/language-switcher";
import { Logo } from "@/components/logo";
import { translate } from "@/i18n";
import { getCurrentSession } from "@/server/auth/next";
import { homePathFor } from "@/server/auth/session";
import { getRequestLocale } from "@/server/i18n/request";
import { choisirLangue } from "./actions";
import { LoginForm } from "./login-form";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.login") };
}

export default async function ConnexionPage() {
  const session = await getCurrentSession();
  if (session) redirect(homePathFor(session));
  const locale = await getRequestLocale();
  return (
    <main className="flex flex-1 items-center justify-center bg-fond px-4 py-12">
      <div className="flex w-full max-w-md flex-col gap-8 rounded-3xl bg-white p-6 shadow-sm sm:p-10">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <Logo />
          <LanguageSwitcher locale={locale} action={choisirLangue} hideLegend />
        </div>
        <div className="flex flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight text-prune">{translate(locale, "login.heading")}</h1>
          <p className="text-prune/75">{translate(locale, "login.intro")}</p>
        </div>
        <LoginForm locale={locale} />
      </div>
    </main>
  );
}
