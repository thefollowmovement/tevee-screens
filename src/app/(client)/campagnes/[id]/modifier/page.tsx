import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, translate, translator } from "@/i18n";
import { NotFoundError } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { loadCampaignFormValues, loadFormChoices } from "@/server/campaigns/overview";
import { readCampaignAdviceSettings } from "@/server/campaigns/advice-settings";
import { getRequestLocale } from "@/server/i18n/request";
import { CampaignForm } from "../../campaign-form";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.editCampaign") };
}

/**
 * Page « Modifier une campagne » (T09c). Garde : campagne d'un autre client
 * (ou, pour un gérant, d'aucun de ses restaurants) → 404 ; campagne qui passe
 * aussi dans d'autres restaurants (gérant, T15c2) → phrase sans formulaire.
 * Campagne en pause (T26) : encadré + bouton « Enregistrer et diffuser ».
 */
export default async function ModifierCampagnePage(props: PageProps<"/campagnes/[id]/modifier">) {
  const session = await requireClientSpace();
  // Langue de la personne connectée (T16b2).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const { id } = await props.params;
  let loaded: Awaited<ReturnType<typeof loadCampaignFormValues>>;
  try {
    loaded = await loadCampaignFormValues(session.ctx, id);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { campaign, values, editable } = loaded;
  const choices = await loadFormChoices(session.ctx);
  const known = new Set(choices.media.map((m) => m.id));
  return (
    <EspaceClient session={session}>
      <Link
        href="/campagnes"
        className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
      >
        {t("campaignPage.back")}
      </Link>
      <h1 className="min-w-0 text-3xl font-bold tracking-tight wrap-anywhere text-prune-noir md:text-4xl">
        {t("campaignPage.editTitle", { name: campaign.name })}
      </h1>
      {!editable ? (
        <div role="status" data-testid="campagne-partagee" className="flex flex-col gap-3 rounded-2xl bg-creme p-6 text-prune">
          <p className="font-semibold">{t("campaigns.sharedNote")}</p>
          <Link
            href="/campagnes"
            className="inline-flex min-h-11 items-center self-start font-semibold text-prune-noir underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            {t("campaignPage.backToList")}
          </Link>
        </div>
      ) : campaign.deletingAt !== null ? (
        <p role="status" className="rounded-2xl bg-creme p-6 font-semibold text-prune">
          {t("campaignPage.deleting")}
        </p>
      ) : (
        <CampaignForm
          locale={locale}
          advice={readCampaignAdviceSettings()}
          espaceClientId={session.client.id}
          campaignId={campaign.id}
          choices={choices}
          initial={values}
          missingMedia={values.mediaIds.filter((m) => !known.has(m))}
          paused={campaign.status === "paused"}
        />
      )}
    </EspaceClient>
  );
}
