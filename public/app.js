const $ = (id) => document.getElementById(id);
const view = $('view');
const editor = $('editor');
const LABELS = { instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok' };
const STATES = { pending: 'à venir', publishing: 'envoi en cours', published: 'en ligne', failed: 'échec', uncertain: 'à vérifier' };
const PRIVACY = { PUBLIC_TO_EVERYONE: 'Tout le monde', MUTUAL_FOLLOW_FRIENDS: 'Amis', FOLLOWER_OF_CREATOR: 'Abonnés', SELF_ONLY: 'Moi uniquement' };
let overview;
let weekStart = monday(new Date());

/** Construit un élément. Le texte passe toujours par des nœuds texte : rien de ce qui vient des réseaux n'est interprété. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== 'list') el[key] = value;
    else el.setAttribute(key, value);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}
const webLink = (url, text) => (/^https?:\/\//.test(url ?? '') ? h('a', { href: url, target: '_blank', rel: 'noreferrer' }, text) : null);

async function api(path, method = 'GET', body) {
  const isForm = body instanceof FormData;
  const response = await fetch(`/api${path}`, {
    method, body: isForm ? body : body && JSON.stringify(body), headers: body && !isForm ? { 'content-type': 'application/json' } : {},
  });
  if (response.status === 401) { location.href = '/login'; throw new Error('Session expirée.'); }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error ?? `Erreur ${response.status}`);
  return data;
}

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 6000);
}
/** Bouton qui attend la fin de son action et affiche l'erreur éventuelle. */
function action(label, work, props = {}) {
  return h('button', {
    type: 'button', ...props,
    onclick: async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      try { await work(); } catch (error) { toast(error.message); } finally { button.disabled = false; }
    },
  }, label);
}

const number = (n) => (n === null || n === undefined ? '–' : n.toLocaleString('fr-FR'));
const when = (iso) => new Date(iso).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const time = (iso) => new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
function monday(date) { const d = new Date(date); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; }
function addDays(date, n) { const d = new Date(date); d.setDate(d.getDate() + n); return d; }
const forInput = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const net = (platform) => h('span', { className: `net ${platform}` });
const preview = (m, className) => (m.type === 'image'
  ? h('img', { src: m.url, alt: m.name, className, loading: 'lazy' })
  : h('video', { src: m.url, className, muted: true, preload: 'metadata', 'aria-label': m.name }));

// --- Planning ---
let refreshTimer;
async function planning() {
  const end = addDays(weekStart, 7);
  const [posts, drafts, failed] = await Promise.all([
    api(`/posts?from=${weekStart.toISOString()}&to=${end.toISOString()}`), api('/posts?status=draft'), api('/posts?status=failed'),
  ]);
  const dated = posts.filter((p) => p.scheduledFor || p.publishedAt);
  const undated = [...posts.filter((p) => p.status === 'publishing' && !p.scheduledFor), ...drafts, ...failed.filter((p) => !p.scheduledFor)];
  const today = new Date().toDateString();
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = addDays(weekStart, i);
    const mine = dated.filter((p) => new Date(p.publishedAt ?? p.scheduledFor).toDateString() === day.toDateString())
      .sort((a, b) => (a.publishedAt ?? a.scheduledFor).localeCompare(b.publishedAt ?? b.scheduledFor));
    const past = addDays(day, 1) <= new Date();
    return h('section', { className: `day${past ? ' past' : ''}${day.toDateString() === today ? ' today' : ''}` },
      h('h2', {}, h('span', {}, day.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric' })),
        !past && h('button', { type: 'button', title: 'Programmer ce jour', 'aria-label': `Programmer le ${day.toLocaleDateString('fr-FR')}`, onclick: () => openEditor(null, slotFor(day)) }, '+')),
      mine.map(block));
  });
  const last = addDays(weekStart, 6);
  const move = (n) => () => { weekStart = n ? addDays(weekStart, n) : monday(new Date()); render(); };
  clearTimeout(refreshTimer);
  if ([...posts, ...drafts].some((p) => p.status === 'publishing')) refreshTimer = setTimeout(() => { if (!editor.open) render(); }, 4000);
  return [
    h('div', { className: 'head' },
      h('h1', {}, `${weekStart.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })} au ${last.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}`),
      h('button', { type: 'button', onclick: move(-7) }, 'Semaine précédente'), h('button', { type: 'button', onclick: move(0) }, "Aujourd'hui"), h('button', { type: 'button', onclick: move(7) }, 'Semaine suivante')),
    !overview.accounts.length && h('div', { className: 'empty' }, h('h2', {}, 'Connecte un premier compte pour publier'),
      h('p', {}, 'Tu peux déjà préparer des brouillons.'), h('a', { className: 'button', href: '#connexions' }, 'Ouvrir les connexions')),
    h('div', { className: 'week' }, days),
    undated.length > 0 && h('section', { className: 'stack' }, h('h2', {}, 'Sans date'), h('div', { className: 'tray' }, undated.map(block))),
  ];
}
function slotFor(day) {
  const slot = new Date(day); slot.setHours(18, 0);
  return slot > new Date() ? slot : new Date(Date.now() + 3600_000);
}
function block(post) {
  const date = post.publishedAt ?? post.scheduledFor;
  return h('button', { type: 'button', className: 'block', onclick: () => openEditor(post) },
    post.media[0] && preview(post.media[0], 'thumb'),
    h('span', { className: 'body' }, date && h('strong', {}, time(date)), h('span', { className: 'text' }, post.content || 'Sans texte')),
    post.targets.map((t) => h('span', { className: `layer ${t.platform} ${t.status}` }, h('span', {}, LABELS[t.platform]), h('span', {}, post.status === 'draft' ? 'brouillon' : STATES[t.status]))));
}

// --- Éditeur ---
async function openEditor(post = null, date = null) {
  const library = await api('/media');
  const editable = !post || ['draft', 'scheduled', 'failed'].includes(post.status) && !post.targets.some((t) => t.status === 'uncertain');
  const chosen = new Set(post ? post.targets.map((t) => t.accountId) : overview.accounts.filter((a) => !a.needsReconnect && a.profileId === overview.accounts[0].profileId).map((a) => a.id));
  let picked = post ? post.media.map((m) => m.id) : [];
  const o = post?.options ?? {};
  const has = (platform) => overview.accounts.some((a) => chosen.has(a.id) && a.platform === platform);

  const content = h('textarea', { rows: 7, value: post?.content ?? '', placeholder: 'Ta légende', disabled: !editable, oninput: count });
  const counter = h('span', { className: 'soft small' });
  function count() { counter.textContent = `${content.value.length} caractères${has('instagram') || has('tiktok') ? ' sur 2200' : ''}`; }
  const comment = h('textarea', { rows: 2, value: o.firstComment ?? '', disabled: !editable });
  const story = h('input', { type: 'checkbox', checked: Boolean(o.instagramStory), disabled: !editable });
  const draftBox = h('input', { type: 'checkbox', checked: Boolean(o.tiktokDraft), disabled: !editable, onchange: () => drawTiktok() });
  const ai = h('input', { type: 'checkbox', checked: Boolean(o.aiGenerated), disabled: !editable });
  const box = (checked) => h('input', { type: 'checkbox', checked: Boolean(checked), disabled: !editable, onchange: () => drawTiktok() });
  const [own, paid, commercial] = [box(o.tiktokOwnBrand), box(o.tiktokPaidPartnership), box(o.tiktokOwnBrand || o.tiktokPaidPartnership)];
  const [allowComment, allowDuet, allowStitch] = [box(o.tiktokAllowComment), box(o.tiktokAllowDuet), box(o.tiktokAllowStitch)];
  const privacy = h('select', { disabled: !editable, onchange: () => drawTiktok() }, h('option', { value: '' }, 'À choisir'));
  const schedule = h('input', { type: 'datetime-local', disabled: !editable, value: post?.scheduledFor ? forInput(new Date(post.scheduledFor)) : date ? forInput(date) : '' });
  const error = h('p', { className: 'error', role: 'alert' });

  const commentField = h('label', {}, 'Premier commentaire (Instagram et Facebook)', comment);
  let audio = o.instagramAudio ?? null;
  const audioQuery = h('input', { type: 'search', maxLength: 100, 'aria-label': 'Chercher une musique', placeholder: 'Titre, artiste ou ambiance. Vide : tendances', disabled: !editable,
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); audioSearch.click(); } } });
  const audioResults = h('div', { className: 'tracks' });
  const audioChosen = h('div', { className: 'row' });
  function drawAudio() {
    audioChosen.replaceChildren(audio ? h('strong', {}, audio.title ?? 'Musique choisie') : h('span', { className: 'soft' }, 'Aucune musique ajoutée.'),
      ...(audio && editable ? [h('button', { type: 'button', className: 'quiet danger', onclick: () => { audio = null; drawAudio(); } }, 'Retirer')] : []));
  }
  drawAudio();
  const audioSearch = action('Chercher', async () => {
    const account = overview.accounts.find((a) => chosen.has(a.id) && a.supports.audio);
    const found = await api(`/accounts/${account.id}/audio?q=${encodeURIComponent(audioQuery.value)}`);
    audioResults.replaceChildren(...(found.length ? found.map((x) => {
      const title = [x.title, x.artist].filter(Boolean).join(', ');
      return h('div', {}, h('div', { className: 'row' }, h('span', {}, `${title} (${Math.floor(x.durationSeconds / 60)} min ${String(x.durationSeconds % 60).padStart(2, '0')})`),
        h('button', { type: 'button', onclick: () => { audio = { audioId: x.audioId, title: title.slice(0, 200) }; audioResults.replaceChildren(); drawAudio(); } }, 'Choisir')),
      /^https:/.test(x.previewUrl ?? '') && (x.previewUrl.includes('instagram.com/') ? webLink(x.previewUrl, 'Écouter sur Instagram') : h('audio', { src: x.previewUrl, controls: true, preload: 'none' })));
    }) : [h('p', { className: 'soft' }, 'Aucun résultat. Essaie un autre mot.')]));
  });
  const audioField = h('fieldset', {}, h('legend', {}, 'Musique du reel Instagram'), audioChosen, editable && h('div', { className: 'row search' }, audioQuery, audioSearch), audioResults);
  const canHaveAudio = () => overview.accounts.some((a) => chosen.has(a.id) && a.supports.audio) && !story.checked
    && picked.length === 1 && library.find((m) => m.id === picked[0])?.type === 'video';
  const showAudio = () => { audioField.hidden = !canHaveAudio(); };
  story.addEventListener('change', showAudio);
  const storyField = h('label', { className: 'choice' }, story, 'Publier en story sur Instagram, sans légende');

  // Règles d'affichage imposées par TikTok : developers.tiktok.com/docs/en/content-sharing-guidelines
  let creator = null; // null : pas encore lu, ou illisible
  let creatorError = '';
  let videoSeconds = null;
  const choice = (input, text) => h('label', { className: 'choice' }, input, text);
  const creatorName = h('p');
  const duetField = choice(allowDuet, 'Duos');
  const stitchField = choice(allowStitch, 'Collages');
  const brandLabel = h('p', { className: 'soft small' });
  const brandFields = h('div', { className: 'stack' }, choice(own, 'Ta marque : tu fais la promotion de toi-même ou de ton activité'),
    choice(paid, "Contenu de marque : partenariat rémunéré avec une autre marque"), brandLabel);
  const directFields = h('div', { className: 'stack' }, h('label', {}, 'Qui peut voir ce post', privacy),
    h('fieldset', {}, h('legend', {}, 'Autoriser'), choice(allowComment, 'Commentaires'), duetField, stitchField),
    choice(commercial, 'Ce post fait la promotion d’une marque, d’un produit ou d’un service'), brandFields);
  const tiktokNote = h('p', { className: 'error small', role: 'status' });
  const tiktokFields = h('fieldset', {}, h('legend', {}, 'TikTok'), creatorName, choice(draftBox, "Déposer en brouillon dans l'app TikTok"), directFields, tiktokNote);
  const legal = (path, text) => webLink(`https://www.tiktok.com/legal/page/global/${path}/en`, text);
  const consent = h('p', { className: 'small' });
  const pickedVideo = () => picked.map((x) => library.find((m) => m.id === x)).find((m) => m?.type === 'video');

  /** Ce qui empêche une publication directe sur TikTok, ou une chaîne vide. */
  function tiktokProblem() {
    if (!has('tiktok') || draftBox.checked) return '';
    if (commercial.checked && !own.checked && !paid.checked) return 'Indique si ce post fait la promotion de ta marque, d’une autre marque, ou des deux.';
    if (creator && videoSeconds > creator.maxVideoSeconds) return `Cette vidéo dure ${Math.ceil(videoSeconds)} s. TikTok accepte ${creator.maxVideoSeconds} s au maximum pour ce compte.`;
    return privacy.value ? '' : 'Choisis qui peut voir ce post sur TikTok.';
  }
  function drawTiktok() {
    const branded = commercial.checked && paid.checked;
    const secret = [...privacy.options].find((x) => x.value === 'SELF_ONLY');
    if (secret) {
      secret.disabled = branded;
      secret.textContent = branded ? `${PRIVACY.SELF_ONLY} (impossible pour un contenu de marque)` : PRIVACY.SELF_ONLY;
      if (branded && secret.selected) privacy.value = '';
    }
    directFields.hidden = draftBox.checked;
    brandFields.hidden = !commercial.checked;
    duetField.hidden = stitchField.hidden = !pickedVideo();
    for (const [input, off] of [[allowComment, creator?.commentDisabled], [allowDuet, creator?.duetDisabled], [allowStitch, creator?.stitchDisabled]]) {
      input.disabled = !editable || Boolean(off);
      input.parentElement.title = off ? 'Désactivé dans les réglages de ton compte TikTok' : '';
      if (off) input.checked = false;
    }
    creatorName.textContent = creator ? `Compte : ${creator.nickname}` : creatorError || 'Lecture du compte TikTok…';
    creatorName.className = creatorError ? 'error' : '';
    brandLabel.textContent = paid.checked ? 'Le post portera la mention « Partenariat rémunéré ».' : own.checked ? 'Le post portera la mention « Contenu promotionnel ».' : '';
    const problem = editable ? tiktokProblem() : '';
    tiktokNote.textContent = problem;
    consent.hidden = !editable || !has('tiktok') || draftBox.checked;
    consent.replaceChildren('En publiant, tu acceptes ', ...(branded ? [legal('bc-policy', 'la politique de TikTok sur les contenus de marque'), ' et '] : []),
      legal('music-usage-confirmation', "la confirmation d'utilisation de la musique de TikTok"), '. Le post peut mettre quelques minutes à apparaître sur ton profil.');
    if (!editable) return;
    const [plan, now] = buttons;
    for (const [button, reason] of [[plan, problem], [now, problem || (has('tiktok') && !draftBox.checked && creatorError)]]) {
      button.disabled = Boolean(reason);
      button.title = reason || '';
    }
  }
  const aiField = h('label', { className: 'choice' }, ai, 'Signaler un contenu réalisé avec une IA (Instagram et TikTok)');
  let loadedFor;
  async function options() {
    count();
    commentField.hidden = !has('instagram') && !has('facebook');
    aiField.hidden = !has('instagram') && !has('tiktok');
    showAudio();
    storyField.hidden = !has('instagram');
    tiktokFields.hidden = !has('tiktok');
    drawTiktok();
    const account = overview.accounts.find((a) => chosen.has(a.id) && a.platform === 'tiktok');
    if (!account || loadedFor === account.id) return;
    loadedFor = account.id;
    creator = null; creatorError = '';
    try { creator = await api(`/accounts/${account.id}/tiktok`); } catch (e) { creatorError = `${e.message} Réessaie plus tard.`; }
    const allowed = creator?.privacyOptions ?? (o.tiktokPrivacy ? [o.tiktokPrivacy] : []);
    privacy.replaceChildren(h('option', { value: '' }, 'À choisir'), ...allowed.map((v) => h('option', { value: v, selected: v === o.tiktokPrivacy }, PRIVACY[v] ?? v)));
    drawTiktok();
  }

  const picker = h('div', { className: 'picker' });
  const watch = h('div');
  /** Aperçu du premier média, et durée de la vidéo, que TikTok limite compte par compte. */
  function drawPreview() {
    const m = pickedVideo() ?? library.find((x) => x.id === picked[0]);
    if (watch.dataset.id === (m?.id ?? '')) return;
    watch.dataset.id = m?.id ?? '';
    videoSeconds = null;
    watch.replaceChildren(...(!m ? [] : [m.type === 'image' ? preview(m, 'watch') : h('video', { src: m.url, className: 'watch', controls: true, preload: 'metadata', 'aria-label': m.name,
      onloadedmetadata: (e) => { if (watch.contains(e.target)) { videoSeconds = e.target.duration; drawTiktok(); } } })]));
  }
  function drawPicker() {
    showAudio();
    drawPreview();
    drawTiktok();
    picker.replaceChildren(...library.map((m) => {
      const rank = picked.indexOf(m.id);
      return h('button', {
        type: 'button', title: m.name, 'aria-pressed': String(rank >= 0), disabled: !editable,
        onclick: () => { picked = rank >= 0 ? picked.filter((x) => x !== m.id) : [...picked, m.id]; drawPicker(); },
      }, preview(m), rank >= 0 && h('b', {}, String(rank + 1)));
    }));
  }
  const file = fileInput(async (added) => { library.unshift(...added); picked.push(...added.map((m) => m.id)); drawPicker(); });

  const body = () => ({
    accountIds: [...chosen], content: content.value, mediaIds: picked, profileId: post?.profileId ?? overview.profiles[0].id,
    options: { firstComment: comment.value.trim() || null, instagramAudio: canHaveAudio() ? audio : null, instagramStory: story.checked, tiktokDraft: draftBox.checked, aiGenerated: ai.checked, tiktokOwnBrand: commercial.checked && own.checked, tiktokPaidPartnership: commercial.checked && paid.checked,
      tiktokAllowComment: allowComment.checked, tiktokAllowDuet: allowDuet.checked, tiktokAllowStitch: allowStitch.checked, tiktokPrivacy: privacy.value || null },
  });
  const save = (scheduledFor) => (post ? api(`/posts/${post.id}`, 'PATCH', { ...body(), scheduledFor }) : api('/posts', 'POST', { ...body(), scheduledFor }));
  const attempt = (work, message) => async () => {
    error.textContent = '';
    try { await work(); } catch (e) { error.textContent = e.message; return; }
    editor.close(); toast(message); await render();
  };
  const uncertain = post?.targets.some((t) => t.status === 'uncertain');
  const buttons = editable ? [
    action('Programmer', async () => {
      if (!schedule.value) { error.textContent = 'Choisis une date et une heure.'; return; }
      await attempt(() => save(new Date(schedule.value).toISOString()), 'Post programmé.')();
    }, { className: 'primary' }),
    action('Publier maintenant', async () => {
      if (!confirm(`Publier maintenant sur ${chosen.size} compte${chosen.size > 1 ? 's' : ''} ?`)) return;
      await attempt(async () => { post = await save(null); await api(`/posts/${post.id}/publish`, 'POST', {}); }, 'Publication lancée.')();
    }),
    action('Enregistrer le brouillon', attempt(() => save(null), 'Brouillon enregistré.')),
  ] : [
    (post.status === 'partial' || uncertain) && action('Relancer les réseaux en échec', async () => {
      if (uncertain && !confirm("As-tu vérifié que le post n'est pas déjà en ligne ? Sinon il sera publié deux fois.")) return;
      await attempt(() => api(`/posts/${post.id}/publish`, 'POST', { retryUncertain: uncertain }), 'Publication relancée.')();
    }, { className: 'primary' }),
  ];

  editor.replaceChildren(h('form', { onsubmit: (e) => e.preventDefault() },
    h('div', { className: 'head' }, h('h1', { id: 'editor-title' }, !post ? 'Nouveau post' : editable ? 'Modifier le post' : 'Post'), h('button', { type: 'button', onclick: () => editor.close() }, 'Fermer')),
    post && post.status !== 'draft' && post.status !== 'scheduled' && h('div', { className: 'stack' }, post.targets.map((t) =>
      h('div', {}, h('p', {}, net(t.platform), h('strong', {}, `${LABELS[t.platform]} : ${STATES[t.status]} `), webLink(t.url, 'Voir le post')),
        t.message && h('p', { className: t.status === 'published' ? 'soft' : 'error' }, t.message)))),
    h('fieldset', {}, h('legend', {}, 'Publier sur'),
      overview.accounts.length ? overview.accounts.map((a) => h('label', { className: 'choice' },
        h('input', { type: 'checkbox', checked: chosen.has(a.id), disabled: !editable || a.needsReconnect, onchange: (e) => { e.target.checked ? chosen.add(a.id) : chosen.delete(a.id); options(); } }),
        h('span', {}, net(a.platform), `${LABELS[a.platform]}, ${a.username}`, a.needsReconnect && ' (à reconnecter)'))) : h('p', { className: 'soft' }, 'Aucun compte connecté.')),
    h('label', {}, 'Légende', content, counter),
    h('fieldset', {}, h('legend', {}, 'Images et vidéos'), library.length > 0 && picker, watch, editable && file),
    audioField, storyField, aiField, commentField, tiktokFields,
    editable && h('label', {}, 'Date et heure', schedule),
    error, consent,
    h('div', { className: 'row actions' }, buttons,
      post && post.status !== 'publishing' && action('Supprimer', async () => {
        const online = post.targets.some((t) => t.status === 'published');
        if (confirm(online ? "Retirer ce post d'ici ? Il restera en ligne sur les réseaux." : 'Supprimer ce post ?')) await attempt(() => api(`/posts/${post.id}`, 'DELETE'), 'Post supprimé.')();
      }, { className: 'quiet danger' }))));
  drawPicker();
  options();
  editor.showModal();
}

function fileInput(done) {
  return h('label', {}, 'Ajouter des fichiers', h('input', {
    type: 'file', multiple: true, accept: 'image/*,video/mp4,video/quicktime',
    onchange: async (e) => {
      const input = e.target;
      const form = new FormData();
      for (const f of input.files) form.append('files', f);
      input.disabled = true; toast('Envoi en cours…');
      try { await done(await api('/media', 'POST', form)); toast('Fichiers ajoutés.'); } catch (error) { toast(error.message); } finally { input.disabled = false; input.value = ''; }
    },
  }));
}

// --- Réception ---
async function reception() {
  const [comments, conversations] = await Promise.all([api('/comments'), api('/conversations')]);
  return [
    h('div', { className: 'head' }, h('h1', {}, 'Réception'), action('Actualiser', async () => {
      for (const a of overview.accounts) await api(`/accounts/${a.id}/sync`, 'POST', {});
      await render();
    })),
    h('div', { className: 'columns' },
      h('section', { className: 'stack' }, h('h2', {}, `Commentaires à traiter (${comments.length})`),
        comments.length ? h('div', { className: 'list' }, comments.map(commentRow)) : h('p', { className: 'empty' }, 'Tous les commentaires ont une réponse.')),
      h('section', { className: 'stack' }, h('h2', {}, 'Messages privés'),
        conversations.length ? h('div', { className: 'list' }, conversations.map(conversationRow)) : h('p', { className: 'empty' }, 'Les messages Instagram et Messenger arriveront ici.'))),
  ];
}
function commentRow(c) {
  const reply = h('textarea', { rows: 2, 'aria-label': `Réponse à ${c.author}`, placeholder: 'Ta réponse, publique' });
  const row = h('article', {},
    h('p', {}, net(c.platform), h('strong', {}, c.author), h('span', { className: 'soft small' }, ` ${when(c.createdAt)}`)),
    h('p', { className: 'quote' }, c.text),
    c.postCaption !== null && h('p', { className: 'soft small' }, 'Sous ', webLink(c.postUrl, c.postCaption.slice(0, 70) || 'ce post') ?? c.postCaption.slice(0, 70)),
    reply,
    h('div', { className: 'row' },
      action('Répondre', async () => { if (!reply.value.trim()) return reply.focus(); await api(`/comments/${c.id}/reply`, 'POST', { text: reply.value }); row.remove(); toast('Réponse publiée.'); }),
      action('Classer sans répondre', async () => { await api(`/comments/${c.id}/handled`, 'POST', {}); row.remove(); }, { className: 'quiet' }),
      action(c.hidden ? 'Réafficher' : 'Masquer', async () => { await api(`/comments/${c.id}/hide`, 'POST', { hidden: !c.hidden }); await render(); }, { className: 'quiet' })));
  return row;
}
function conversationRow(c) {
  const detail = h('div', { className: 'stack', hidden: true });
  const show = (data) => {
    const text = h('textarea', { rows: 2, maxLength: 1000, 'aria-label': `Message à ${c.contact}` });
    const thread = h('div', { className: 'thread' }, data.messages.map((m) => h('p', { className: m.inbound ? '' : 'mine', title: when(m.createdAt) }, m.text)));
    detail.replaceChildren(thread, ...(data.canReply ? [text, h('div', { className: 'row' }, action('Envoyer', async () => {
      if (!text.value.trim()) return text.focus();
      show(await api(`/conversations/${c.id}/messages`, 'POST', { text: text.value })); toast('Message envoyé.');
    }))] : [h('p', { className: 'soft small' }, "Plus de 24 h depuis son dernier message : réponds depuis l'application du réseau.")]));
    thread.scrollTop = thread.scrollHeight;
  };
  return h('article', {},
    h('p', {}, net(c.platform), h('strong', {}, c.contact), h('span', { className: 'soft small' }, ` ${when(c.updatedAt)}${c.waitingForReply ? ', attend une réponse' : ''}`)),
    h('p', { className: 'quote' }, (c.lastMessage ?? '').slice(0, 140)),
    h('div', { className: 'row' }, action('Ouvrir la conversation', async () => {
      if (!detail.hidden) { detail.hidden = true; return; }
      detail.hidden = false; show(await api(`/conversations/${c.id}`));
    }, { className: 'quiet' })), detail);
}

// --- Statistiques ---
let period = 30;
async function statistiques() {
  const { accounts, top } = await api(`/stats?days=${period}`);
  const table = (heads, rows) => h('div', { className: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, heads.map((x) => h('th', { scope: 'col' }, x)))), h('tbody', {}, rows)));
  const change = (f) => (f ? `${f.change >= 0 ? '+' : ''}${number(f.change)}` : '–');
  return [
    h('div', { className: 'head' }, h('h1', {}, 'Statistiques'), h('select', { 'aria-label': 'Période', style: 'width:auto', onchange: (e) => { period = Number(e.target.value); render(); } },
      [7, 30, 90, 365].map((d) => h('option', { value: String(d), selected: d === period }, d === 365 ? '12 derniers mois' : `${d} derniers jours`)))),
    accounts.length ? table(['Compte', 'Abonnés', 'Évolution', 'Posts', 'Vues', "J'aime", 'Commentaires', 'Partages', 'Enregistrements'], accounts.map((a) => h('tr', {},
      h('td', {}, net(a.platform), a.username), [number(a.followers), change(a.followerChange), a.posts, a.views, a.likes, a.comments, a.shares, a.saves].map((v) => h('td', {}, typeof v === 'string' ? v : number(v))))))
      : h('p', { className: 'empty' }, 'Les chiffres apparaîtront après la connexion de ton premier compte.'),
    accounts.length > 0 && h('p', { className: 'soft small' }, "Un tiret signifie que le réseau ne fournit pas ce chiffre. L'évolution des abonnés se mesure à partir du jour de connexion."),
    top.length > 0 && h('section', { className: 'stack' }, h('h2', {}, 'Posts qui ont le plus fait réagir'), table(['Post', 'Date', 'Interactions', 'Vues'], top.map((p) => h('tr', {},
      h('td', {}, net(p.platform), webLink(p.url, p.caption.slice(0, 90) || 'Sans légende') ?? (p.caption.slice(0, 90) || 'Sans légende')), h('td', {}, when(p.publishedAt)), h('td', {}, number(p.interactions)), h('td', {}, number(p.views)))))),
  ];
}

// --- Médias ---
async function medias() {
  const items = await api('/media');
  return [
    h('div', { className: 'head' }, h('h1', {}, 'Médias'), fileInput(render)),
    items.length ? h('div', { className: 'gallery' }, items.map((m) => h('figure', {}, preview(m), h('figcaption', { title: m.name }, m.name),
      action('Supprimer', async () => { if (confirm(`Supprimer ${m.name} ?`)) { await api(`/media/${m.id}`, 'DELETE'); await render(); } }, { className: 'quiet danger' }))))
      : h('p', { className: 'empty' }, 'Ajoute tes photos et vidéos : elles pourront servir dans plusieurs posts.'),
  ];
}

// --- Connexions ---
async function connexions() {
  const grants = await api('/grants');
  const name = h('input', { placeholder: 'Mistral, script de sauvegarde…', maxLength: 80 });
  const write = h('input', { type: 'checkbox', checked: true });
  const result = h('div', { className: 'stack' });
  const profile = h('select', {}, overview.profiles.map((p) => h('option', { value: p.id }, p.name)));
  return [
    h('h1', {}, 'Connexions'),
    h('div', { className: 'columns' },
      h('section', { className: 'stack' }, h('h2', {}, 'Réseaux'),
        overview.accounts.length > 0 && h('div', { className: 'list' }, overview.accounts.map((a) => h('div', {},
          h('p', {}, net(a.platform), h('strong', {}, a.username), h('span', { className: 'soft small' }, ` ${LABELS[a.platform]}${a.lastSyncAt ? `, actualisé le ${when(a.lastSyncAt)}` : ''}`)),
          a.needsReconnect && h('p', { className: 'error' }, 'La connexion a expiré. Reconnecte ce compte.'), a.lastSyncError && h('p', { className: 'error small' }, a.lastSyncError),
          h('div', { className: 'row' }, action('Déconnecter', async () => {
            if (confirm(`Déconnecter ${a.username} ? Ses statistiques, commentaires et messages seront effacés d'ici.`)) { await api(`/accounts/${a.id}`, 'DELETE'); await render(); }
          }, { className: 'quiet danger' }))))),
        h('label', {}, 'Profil', profile),
        h('div', { className: 'row' }, action('Ajouter un profil', async () => { const n = prompt('Nom de la marque ou du client'); if (n?.trim()) { await api('/profiles', 'POST', { name: n }); await render(); } }, { className: 'quiet' })),
        overview.platforms.map((p) => h('div', { className: 'stack' },
          h('div', { className: 'row' }, h('button', { type: 'button', disabled: !p.configured, onclick: () => { location.href = `/connect/${p.platform}?profile=${profile.value}`; } }, net(p.platform), `Connecter ${p.label}`)),
          !p.configured && h('p', { className: 'soft small' }, `Ajoute d'abord les identifiants ${p.label} dans .env. Adresse de retour à déclarer : `, h('code', {}, p.redirectUri))))),
      h('section', { className: 'stack' }, h('h2', {}, 'Assistants IA'),
        h('p', {}, 'Dans Claude, ChatGPT ou tout client MCP, ajoute un connecteur avec cette adresse. Une page te demandera ton accord.'),
        h('div', { className: 'row' }, h('code', {}, overview.mcpUrl), action('Copier', async () => { await navigator.clipboard.writeText(overview.mcpUrl); toast('Adresse copiée.'); })),
        grants.length > 0 && h('div', { className: 'list' }, grants.map((g) => h('div', {},
          h('p', {}, h('strong', {}, g.name), h('span', { className: 'soft small' }, ` ${g.canWrite ? 'lit et publie' : 'lecture seule'}, ${g.lastUsedAt ? `utilisé le ${when(g.lastUsedAt)}` : 'jamais utilisé'}`)),
          h('div', { className: 'row' }, action("Retirer l'accès", async () => { await api(`/grants/${g.id}`, 'DELETE'); await render(); }, { className: 'quiet danger' }))))),
        h('h3', {}, 'Clé pour un outil sans page de connexion'),
        h('label', {}, 'Nom', name), h('label', { className: 'choice' }, write, 'Autoriser à publier et répondre'),
        h('div', { className: 'row' }, action('Créer une clé', async () => {
          if (!name.value.trim()) return name.focus();
          const { key } = await api('/keys', 'POST', { name: name.value, canWrite: write.checked });
          result.replaceChildren(h('p', {}, 'Copie cette clé maintenant, elle ne sera plus affichée. Elle est valable un an.'), h('code', {}, key));
        })), result,
        h('form', { method: 'post', action: '/logout' }, h('button', { className: 'quiet' }, 'Se déconnecter du tableau de bord')))),
  ];
}

const VIEWS = { planning, reception, statistiques, medias, connexions };
let rendering = 0;
async function render() {
  const turn = ++rendering;
  const name = Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : 'planning';
  for (const a of document.querySelectorAll('.bar nav a')) a.toggleAttribute('aria-current', a.hash === `#${name}`);
  document.querySelector('.bar nav [aria-current]').scrollIntoView({ inline: 'center', block: 'nearest' });
  try {
    overview = await api('/overview');
    const content = await VIEWS[name]();
    if (turn === rendering) view.replaceChildren(...content.flat().filter(Boolean));
  } catch (error) {
    if (turn === rendering) view.replaceChildren(h('div', { className: 'empty' }, h('p', { className: 'error' }, error.message), h('button', { type: 'button', onclick: render }, 'Réessayer')));
  }
}
addEventListener('hashchange', () => { render(); view.focus({ preventScroll: true }); scrollTo(0, 0); });
$('new-post').addEventListener('click', () => { if (overview) openEditor().catch((e) => toast(e.message)); });
render();
