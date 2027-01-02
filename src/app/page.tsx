import { redirect } from "next/navigation";
import { getCurrentSession } from "@/server/auth/next";
import { homePathFor } from "@/server/auth/session";

/** `/` : connexion si non connecté, /ecrans pour un client, /admin pour un admin. */
export default async function Home() {
  redirect(homePathFor(await getCurrentSession()));
}
