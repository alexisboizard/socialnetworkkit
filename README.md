# Social Network Kit

Une plateforme open source et auto-hébergée pour gérer Instagram, Facebook et TikTok au même endroit, depuis un tableau de bord ou en discutant avec Claude, ChatGPT ou tout autre assistant compatible MCP.

[![Démonstration : connecter ses comptes, programmer un post, demander à l'assistant, répondre et lire les statistiques](docs/demo.gif)](docs/demo.mp4)

[Voir la vidéo complète](docs/demo.mp4) (1 min 12, sans son, données de démonstration)

| | Instagram | Facebook (Pages) | TikTok |
|---|---|---|---|
| Publier et programmer | images, reels, carrousels, stories | texte, images, vidéo | vidéo, photos, brouillon dans l'app |
| Musique ajoutée au reel | oui, avec la connexion par Facebook | non | dans l'app, sur un brouillon |
| Statistiques | oui | oui | oui |
| Commentaires | lire, répondre, masquer | lire, répondre, masquer | non proposé par l'API |
| Messages privés | oui, sous 24 h | oui, sous 24 h | non proposé par l'API |

## Installer

Il faut un serveur avec Docker, Nginx Proxy Manager (lui aussi dans Docker) et un nom de domaine qui pointe dessus. L'adresse doit être publique : Instagram et Facebook viennent y chercher tes médias.

```sh
cp .env.example .env    # remplis PUBLIC_URL, ADMIN_PASSWORD, APP_SECRET et PROXY_NETWORK
docker compose up -d --build
```

`PROXY_NETWORK` est le réseau Docker de Nginx Proxy Manager (`docker network ls` pour le trouver, `npm_default` par défaut). L'application n'ouvre aucun port sur le serveur.

Dans Nginx Proxy Manager, crée un Proxy Host vers `http`, `socialkit`, port `3000`, avec un certificat SSL et « Force SSL ». Laisse « Block Common Exploits » et les Access Lists désactivés : ils peuvent bloquer les réseaux et les assistants. Ouvre ensuite `PUBLIC_URL`.

En local, pour essayer l'interface (Node 22.18 ou plus) : `npm install`, puis `npm run dev` avec `PUBLIC_URL=http://localhost:3000`. La publication réelle a besoin de l'adresse publique.

## Connecter les réseaux

Chaque réseau demande une application développeur, gratuite. La page **Connexions** affiche l'adresse de retour exacte à déclarer.

**Instagram** (compte professionnel) : sur [developers.facebook.com](https://developers.facebook.com/apps), crée une application avec le produit Instagram, « API setup with Instagram login ». Ajoute ton compte, déclare l'adresse de retour `PUBLIC_URL/connect/instagram/callback`, puis copie l'identifiant et le secret *Instagram* (différents de ceux de l'application Facebook).

*Variante « API setup with Facebook login »* : si le lien de connexion fourni par Meta commence par `facebook.com`, renseigne aussi `INSTAGRAM_LOGIN_CONFIG_ID` (le nombre après `config_id=`) et utilise l'identifiant et la clé secrète de l'application Meta. Le compte Instagram doit être lié à une Page Facebook, et la configuration contenir `instagram_basic`, `instagram_content_publish`, `instagram_manage_comments`, `instagram_manage_insights`, `instagram_manage_messages`, `pages_show_list`, `pages_read_engagement` et `business_management`. Déclare l'adresse de retour dans les paramètres de Facebook Login for Business. Changer de variante demande de reconnecter le compte.

**Facebook** : dans la même application, déclare `PUBLIC_URL/connect/facebook/callback` dans les paramètres de Facebook Login for Business. Crée une configuration de type « jeton d'accès utilisateur » avec `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `pages_read_user_content`, `pages_manage_engagement`, `pages_messaging`, `read_insights` et `business_management`, puis mets son numéro dans `FACEBOOK_LOGIN_CONFIG_ID`. Renseigne aussi l'identifiant et la clé secrète de l'application Meta. Tant que l'application n'est pas publiée, les posts de Page ne sont visibles que par ses membres. L'adresse de politique de confidentialité demandée est `PUBLIC_URL/privacy` ; relis ce texte avant de l'utiliser.

Pour tes propres comptes, l'accès standard suffit. Gérer les comptes d'autres personnes demande l'examen de l'application par Meta.

**TikTok** : sur [developers.tiktok.com](https://developers.tiktok.com/apps), crée une application avec Login Kit et Content Posting API (Direct Post activé). Demande les autorisations `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`, `video.publish`, `video.upload`. Adresse de retour : `PUBLIC_URL/connect/tiktok/callback`. Site : `PUBLIC_URL`, conditions d'utilisation : `PUBLIC_URL/terms`, politique de confidentialité : `PUBLIC_URL/privacy`. Relis ces textes avant de les utiliser.

> Tant que TikTok n'a pas audité l'application, la publication directe n'est acceptée que depuis un compte **privé**. En attendant, coche « Déposer en brouillon dans l'app TikTok » et termine le post sur ton téléphone.
>
> L'audit porte sur ton application développeur, donc sur ta seule instance. TikTok [exclut les applications à usage personnel ou interne](https://developers.tiktok.com/docs/en/app-review-guidelines) et les outils qui ne publient que sur les comptes de leur propre équipe : pour un usage privé, attends-toi à un refus et garde les brouillons.

Pour publier des photos sur TikTok, vérifie aussi ton domaine chez eux. Si tu choisis la vérification par fichier, place ce fichier dans le dossier `verification` du volume de données.

## Connecter un assistant

Adresse du connecteur : `PUBLIC_URL/mcp`

- **Claude** : Paramètres, Connecteurs, Ajouter un connecteur personnalisé.
- **Claude Code** : `claude mcp add --transport http social PUBLIC_URL/mcp`, puis `/mcp` pour s'identifier.
- **ChatGPT et autres clients MCP** : ajoute un serveur MCP distant avec cette adresse.
- **Client sans connexion OAuth** : crée une clé dans Connexions et envoie-la dans l'en-tête `Authorization: Bearer …`.

L'assistant choisit lui-même la musique d'un reel. Il ajoute aussi des vidéos seul, depuis une URL publique ou, s'il peut lancer des commandes et joindre ton domaine, depuis ses propres fichiers. Sinon, il te donne un lien d'envoi.

Une page demande ton accord et te laisse choisir entre lecture seule et lecture-écriture. L'accès se retire à tout moment dans Connexions.

## Ce que fait la plateforme pour éviter les accidents

- Un post déjà en ligne n'est jamais renvoyé quand on relance les réseaux en échec.
- Si la connexion coupe pendant une publication, la cible passe « à vérifier » : rien ne repart sans confirmation.
- Un post programmé manqué de plus de 2 h n'est pas publié en retard.
- Les jetons des réseaux sont chiffrés et ne sont jamais transmis aux assistants.
- Les assistants reçoivent la consigne de ne pas obéir aux textes des commentaires et messages. C'est une consigne, pas une garantie : préfère un accès en lecture seule si l'assistant n'a pas besoin de publier.

Les fichiers de la médiathèque sont accessibles à quiconque connaît leur adresse, impossible à deviner. C'est nécessaire pour que les réseaux les téléchargent.

## Déployer automatiquement

À chaque envoi sur `main`, GitHub Actions lance les tests puis `deploy.sh` sur le VPS. Sans les secrets ci-dessous, il s'arrête après les tests. Si la nouvelle version ne démarre pas, la précédente est rétablie.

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

## Licence

Projet open source sous [licence MIT](LICENSE) : tu peux l'utiliser, le modifier et le redistribuer librement, en conservant la mention de licence. Il n'est affilié ni à Meta ni à TikTok.
