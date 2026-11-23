// Libellés lisibles des actions du journal d'audit (code technique affiché à
// côté ; une action inconnue garde son code).
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  "space.open": "Ouverture de l'espace d'un client",
  "space.close": "Sortie de l'espace d'un client",
  "client.create": "Client créé",
  "client.update": "Client modifié",
  "client.delete": "Client supprimé",
  "user.create": "Utilisateur créé",
  "user.update": "Utilisateur modifié",
  "user.delete": "Utilisateur supprimé",
  "user.password_reset": "Mot de passe changé",
  "screen.create": "Écran créé",
  "screen.update": "Écran modifié",
  "screen.delete": "Écran supprimé",
  "screen.assign": "Écran attribué",
  "screen.unassign": "Écran retiré",
  "screen_item.add": "Contenu ajouté à un écran",
  "screen_item.update": "Contenu d'un écran modifié",
  "screen_item.remove": "Contenu retiré d'un écran",
  "media.create": "Média importé",
  "media.update": "Média modifié",
  "media.delete": "Média supprimé",
  "media.delete_requested": "Suppression d'un média demandée",
  "media.delete_cancelled": "Média débloqué",
  "campaign.create": "Campagne créée",
  "campaign.update": "Campagne modifiée",
  "campaign.delete": "Campagne supprimée",
  "express.create": "Diffusion express créée",
  "express.update": "Diffusion express modifiée",
  "express.delete": "Diffusion express supprimée",
  "job.create": "Tâche créée",
  "job.update": "Tâche modifiée",
  "job.delete": "Tâche supprimée",
  "alert.create": "Alerte créée",
  "alert.update": "Alerte modifiée",
  "alert.delete": "Alerte supprimée",
  "alert.handle": "Alerte marquée comme traitée",
};

export function auditActionLabel(action: string): string {
  return Object.hasOwn(AUDIT_ACTION_LABELS, action) ? AUDIT_ACTION_LABELS[action]! : action;
}
