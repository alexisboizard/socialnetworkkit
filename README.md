# Social Network Kit

Une plateforme auto-hébergée pour gérer Instagram, Facebook et TikTok au même endroit, depuis un tableau de bord ou en discutant avec Claude, ChatGPT ou tout autre assistant compatible MCP.

| | Instagram | Facebook (Pages) | TikTok |
|---|---|---|---|
| Publier et programmer | images, reels, carrousels, stories | texte, images, vidéo | vidéo, photos, brouillon dans l'app |
| Statistiques | oui | oui | oui |
| Commentaires | lire, répondre, masquer | lire, répondre, masquer | non proposé par l'API |
| Messages privés | oui, sous 24 h | oui, sous 24 h | non proposé par l'API |

## Installer

Il faut un serveur avec Docker et un nom de domaine qui pointe dessus. L'adresse doit être publique : Instagram et Facebook viennent y chercher tes médias.

```sh
cp .env.example .env    # remplis PUBLIC_URL, ADMIN_PASSWORD et APP_SECRET
docker compose --profile https up -d --build
```

Caddy obtient le certificat https tout seul. Ouvre ensuite `PUBLIC_URL`.

**Avec Nginx Proxy Manager dans Docker** : ajoute à `.env` les lignes `COMPOSE_FILE=compose.yaml:compose.npm.yaml` et `PROXY_NETWORK=` suivie du réseau Docker de Nginx Proxy Manager, puis lance `docker compose up -d --build`. Crée ensuite un Proxy Host vers `http`, `socialkit`, port `3000`, avec un certificat SSL et « Force SSL ». Laisse « Block Common Exploits » et les Access Lists désactivés : ils peuvent bloquer les réseaux et les assistants.

**Un autre serveur web tourne déjà sur les ports 80 et 443 ?** Lance `docker compose up -d --build`, sans le profil `https`, et fais pointer ton domaine vers `127.0.0.1:3000`. Exemple pour Nginx, à compléter avec `certbot --nginx -d social.example.com` :

```nginx
server {
    listen 80;
    server_name social.example.com;
    client_max_body_size 500m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }
}
```

En local, pour essayer l'interface (Node 22.18 ou plus) : `npm install`, puis `npm run dev` avec `PUBLIC_URL=http://localhost:3000`. La publication réelle a besoin de l'adresse publique.

## Connecter les réseaux

Chaque réseau demande une application développeur, gratuite. La page **Connexions** affiche l'adresse de retour exacte à déclarer.

**Instagram** (compte professionnel) : sur [developers.facebook.com](https://developers.facebook.com/apps), crée une application avec le produit Instagram, « API setup with Instagram login ». Ajoute ton compte, déclare l'adresse de retour `PUBLIC_URL/connect/instagram/callback`, puis copie l'identifiant et le secret *Instagram* (différents de ceux de l'application Facebook).

**Facebook** : dans la même application, ajoute Facebook Login et déclare `PUBLIC_URL/connect/facebook/callback`. Copie l'identifiant et le secret de l'application. Passe l'application en mode *Live* : en mode développement, les posts de Page ne sont visibles que par les membres de l'application. L'adresse de politique de confidentialité demandée est `PUBLIC_URL/privacy` ; relis ce texte avant de l'utiliser.

Pour tes propres comptes, l'accès standard suffit. Gérer les comptes d'autres personnes demande l'examen de l'application par Meta.

**TikTok** : sur [developers.tiktok.com](https://developers.tiktok.com/apps), crée une application avec Login Kit et Content Posting API (Direct Post activé). Demande les autorisations `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`, `video.publish`, `video.upload`. Adresse de retour : `PUBLIC_URL/connect/tiktok/callback`.

> Tant que TikTok n'a pas audité l'application, la publication directe n'est acceptée que depuis un compte **privé**. En attendant, coche « Déposer en brouillon dans l'app TikTok » et termine le post sur ton téléphone.

Pour publier des photos sur TikTok, vérifie aussi ton domaine chez eux. Si tu choisis la vérification par fichier, place ce fichier dans le dossier `verification` du volume de données.

## Connecter un assistant

Adresse du connecteur : `PUBLIC_URL/mcp`

- **Claude** : Paramètres, Connecteurs, Ajouter un connecteur personnalisé.
- **Claude Code** : `claude mcp add --transport http social PUBLIC_URL/mcp`, puis `/mcp` pour s'identifier.
- **ChatGPT et autres clients MCP** : ajoute un serveur MCP distant avec cette adresse.
- **Client sans connexion OAuth** : crée une clé dans Connexions et envoie-la dans l'en-tête `Authorization: Bearer …`.

Une page demande ton accord et te laisse choisir entre lecture seule et lecture-écriture. L'accès se retire à tout moment dans Connexions.

## Ce que fait la plateforme pour éviter les accidents

- Un post déjà en ligne n'est jamais renvoyé quand on relance les réseaux en échec.
- Si la connexion coupe pendant une publication, la cible passe « à vérifier » : rien ne repart sans confirmation.
- Un post programmé manqué de plus de 2 h n'est pas publié en retard.
- Les jetons des réseaux sont chiffrés et ne sont jamais transmis aux assistants.
- Les assistants reçoivent la consigne de ne pas obéir aux textes des commentaires et messages. C'est une consigne, pas une garantie : préfère un accès en lecture seule si l'assistant n'a pas besoin de publier.

Les fichiers de la médiathèque sont accessibles à quiconque connaît leur adresse, impossible à deviner. C'est nécessaire pour que les réseaux les téléchargent.

## Déployer automatiquement

À chaque envoi sur `main`, GitHub Actions lance les tests puis `deploy.sh` sur le VPS. Si la nouvelle version ne démarre pas, la précédente est rétablie.

Secrets à créer dans Settings, Secrets and variables, Actions :

| Secret | Valeur |
|---|---|
| `VPS_HOST` | adresse IP du VPS |
| `VPS_USER` | utilisateur SSH, autorisé à utiliser Docker |
| `VPS_SSH_KEY` | clé privée réservée au déploiement |
| `VPS_HOST_KEY` | clé publique du serveur, contenu de `/etc/ssh/ssh_host_ed25519_key.pub` |
| `VPS_PORT` | seulement si SSH n'utilise pas le port 22 |

Dans `~/.ssh/authorized_keys`, limite cette clé au script : `restrict,command="/chemin/vers/socialnetworkkit/deploy.sh" ssh-ed25519 …`

## Sauvegarder

Tout est dans le volume `data` (base SQLite et médias). Garde aussi `APP_SECRET` : sans lui, il faut reconnecter tous les comptes.

## Développer

```sh
npm run typecheck
npm test
```

Les tests utilisent de faux serveurs Meta et TikTok. Le code est dans `src/` : un connecteur par réseau dans `providers/`, la publication dans `posts.ts`, la réception et les statistiques dans `inbox.ts`, les outils des assistants dans `mcp.ts`. Pour ajouter un réseau, écris un connecteur qui respecte `providers/types.ts` et déclare-le dans `providers/index.ts`.
