// Lance le Xibo simulé en local : `npm run mock:xibo` (port 4010 par défaut,
// modifiable avec MOCK_XIBO_PORT). Identifiants acceptés : XIBO_CLIENT_ID /
// XIBO_CLIENT_SECRET s'ils sont définis, sinon ceux de .env.example.
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo } from "./server";

const port = Number(process.env.MOCK_XIBO_PORT ?? 4010);

startMockXibo({
  port,
  clientId: process.env.XIBO_CLIENT_ID ?? MOCK_XIBO_CLIENT_ID,
  clientSecret: process.env.XIBO_CLIENT_SECRET ?? MOCK_XIBO_CLIENT_SECRET,
})
  .then((mock) => {
    console.log(`Xibo simulé démarré sur ${mock.url} (API : ${mock.url}/api, contrôle : ${mock.url}/__control/…)`);
    const arreter = () => {
      mock.stop().finally(() => process.exit(0));
    };
    process.on("SIGINT", arreter);
    process.on("SIGTERM", arreter);
  })
  .catch((erreur: unknown) => {
    console.error("Impossible de démarrer le Xibo simulé :", erreur);
    process.exit(1);
  });
