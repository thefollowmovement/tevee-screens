import type { Metadata } from "next";
import { BientotDisponible } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Diffusion express — Tevee Screens" };

export default async function DiffusionExpressPage() {
  await requireClientSpace();
  return <BientotDisponible title="Diffusion express" />;
}
