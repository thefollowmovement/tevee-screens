import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, translate, translator } from "@/i18n";
import { requireClientSpace } from "@/server/auth/next";
import { parisDayOf } from "@/server/campaigns/calendar";
import { loadFormChoices } from "@/server/campaigns/overview";
import { readCampaignAdviceSettings } from "@/server/campaigns/advice-settings";
import { getRequestLocale } from "@/server/i18n/request";
import { CampaignForm } from "../campaign-form";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.newCampaign") };
}

/** Page « Nouvelle campagne » (T09c) : médias et écrans du client seulement. */
export default async function NouvelleCampagnePage() {
  const session = await requireClientSpace();
  // Langue de la personne connectée (T16b2).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const choices = await loadFormChoices(session.ctx);
  return (
    <EspaceClient session={session}>
      <Link
        href="/campagnes"
        className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
      >
        {t("campaignPage.back")}
      </Link>
      <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("campaignPage.newTitle")}</h1>
      <CampaignForm
        locale={locale}
        advice={readCampaignAdviceSettings()}
        espaceClientId={session.client.id}
        choices={choices}
        initial={{
          name: "",
          mediaIds: [],
          screenIds: choices.screens.length === 1 ? [choices.screens[0]!.id] : [],
          frequency: "daily",
          weekdays: [],
          allDay: false,
          startTime: "",
          endTime: "",
          startDate: parisDayOf(new Date()),
          endDate: "",
          mode: "replace",
        }}
      />
    </EspaceClient>
  );
}
