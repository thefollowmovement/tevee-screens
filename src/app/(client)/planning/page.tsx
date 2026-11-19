import type { Metadata } from "next";
import { BientotDisponible } from "@/components/espace-shell";
import { requireClientSpace } from "@/server/auth/next";

export const metadata: Metadata = { title: "Planning — Tevee Screens" };

export default async function PlanningPage() {
  await requireClientSpace();
  return <BientotDisponible title="Planning" />;
}
