const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const page = (title: string, body: string) => `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><link rel="stylesheet" href="/style.css"></head>
<body class="single"><main class="slip">${body}
<p class="legal"><a href="/privacy">Politique de confidentialité</a> <a href="/terms">Conditions d’utilisation</a></p></main></body></html>`;

export const messagePage = (title: string, text: string) =>
  page(title, `<h1>${escape(title)}</h1><p>${escape(text)}</p><p><a class="button" href="/">Ouvrir le tableau de bord</a></p>`);

export const loginPage = (next: string, error = '') => page('Connexion', `<h1>Social Network Kit</h1>
<p>Un outil privé pour préparer, programmer et publier ses posts sur Instagram, Facebook et TikTok, et en suivre les résultats.</p>
<form method="post" action="/login"><input type="hidden" name="next" value="${escape(next)}">
<label>Mot de passe<input type="password" name="password" autocomplete="current-password" required autofocus></label>
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ''}<button class="primary">Se connecter</button></form>`);

export const consentPage = (o: { name: string; destination: string; request: string; signedIn: boolean; error?: string }) => {
  const url = new URL(o.destination);
  return page("Demande d'accès", `<h1>${escape(o.name)} demande l'accès à tes réseaux</h1>
<p>L'accès sera transmis à <strong>${escape(url.host || url.protocol)}</strong>. Ce nom d'application est déclaratif : n'autorise que si tu viens de lancer cette connexion.</p>
<form method="post" action="/oauth/consent"><input type="hidden" name="request" value="${escape(o.request)}">
<input type="hidden" name="name" value="${escape(o.name)}"><input type="hidden" name="destination" value="${escape(o.destination)}">
<fieldset><legend>Ce que cette application pourra faire</legend>
<label class="choice"><input type="radio" name="access" value="write" checked> Lire, publier et répondre</label>
<label class="choice"><input type="radio" name="access" value="read"> Lire seulement</label></fieldset>
${o.signedIn ? '' : '<label>Mot de passe<input type="password" name="password" autocomplete="current-password"></label>'}
${o.error ? `<p class="error" role="alert">${escape(o.error)}</p>` : ''}
<div class="row"><button class="primary" name="decision" value="allow">Autoriser</button><button name="decision" value="deny">Refuser</button></div></form>`);
};

export const uploadPage = (done?: string, error?: string) => page('Envoyer des fichiers', `<h1>Envoyer des photos et vidéos</h1>
${done ? `<p role="status"><strong>${escape(done)}</strong> Tu peux revenir à ta conversation ou en ajouter d'autres.</p>` : '<p>Ils arriveront dans ta médiathèque, prêts à être publiés.</p>'}
${error ? `<p class="error" role="alert">${escape(error)}</p>` : ''}
<form method="post" enctype="multipart/form-data"><label>Fichiers<input type="file" name="files" accept="image/*,video/mp4,video/quicktime" multiple required></label>
<button class="primary">Envoyer</button></form>`);

export const privacyPage = () => page('Politique de confidentialité', `<h1>Politique de confidentialité</h1>
<p>Cette application est un outil privé, installé par la personne qui administre les comptes de réseaux sociaux connectés. Elle n'est pas ouverte au public.</p>
<p>Elle conserve sur ce serveur les jetons d'accès (chiffrés), les posts, les statistiques, les commentaires et les messages reçus par ces comptes, afin d'y répondre et de publier.</p>
<p>Pour TikTok, elle lit le profil (nom, photo, nombre d'abonnés) et la liste des vidéos publiques avec leurs statistiques. Elle n'envoie à TikTok que les vidéos, photos et légendes que l'administrateur choisit de publier.</p>
<p>Ces données ne sont ni vendues ni partagées. Elles ne sont transmises qu'aux réseaux concernés et aux assistants que l'administrateur a autorisés.</p>
<p>Déconnecter un compte efface immédiatement ses jetons, statistiques, commentaires et messages. Pour demander la suppression de tes données, écris au compte avec lequel tu as échangé.</p>`);

export const termsPage = () => page("Conditions d'utilisation", `<h1>Conditions d'utilisation</h1>
<p>Social Network Kit est un outil privé, installé par la personne qui administre les comptes de réseaux sociaux connectés. Seule cette personne, et les assistants qu'elle autorise, peuvent l'utiliser. Il n'est ni vendu ni ouvert à l'inscription.</p>
<h2>Usage</h2>
<p>L'outil sert à préparer, programmer et publier des contenus, à lire les statistiques et à répondre aux commentaires et messages. Rien n'est publié sans une action ou une programmation demandée par l'utilisateur.</p>
<h2>Contenus</h2>
<p>L'utilisateur est responsable de ce qu'il publie. Il doit détenir les droits nécessaires, y compris sur les musiques, et signaler les contenus commerciaux ou générés par IA quand le réseau le demande.</p>
<h2>Réseaux connectés</h2>
<p>L'utilisation reste soumise aux conditions d'Instagram, de Facebook et de TikTok. Publier sur TikTok suppose d'accepter la <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en">confirmation d'utilisation de la musique de TikTok</a>. Ces réseaux n'éditent pas cet outil et ne le parrainent pas.</p>
<h2>Accès et fin d'utilisation</h2>
<p>L'utilisateur peut déconnecter un compte à tout moment depuis l'outil, ou retirer l'autorisation dans les réglages du réseau concerné.</p>
<h2>Disponibilité</h2>
<p>L'outil est fourni en l'état, sans garantie de disponibilité. Un réseau peut limiter, refuser ou retarder une publication.</p>`);
