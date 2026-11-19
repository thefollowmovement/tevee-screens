import type { Metadata } from "next";
import { BientotDisponible } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Campagnes — Tevee Screens" };

export default async function CampagnesPage() {
  await requireClientSpace();
  return <BientotDisponible title="Campagnes" />;
}
