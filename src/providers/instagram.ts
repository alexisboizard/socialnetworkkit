import { config } from '../config.ts';
import { UncertainError, UserError } from '../errors.ts';
import { sleep } from '../util.ts';
import { call } from './http.ts';
import type { ConnectedAccount, Provider, PublishMedia, RemotePost, Session } from './types.ts';

const NET = 'Instagram';
/**
 * Meta propose deux parcours. Avec la connexion Facebook, tout passe par graph.facebook.com avec le jeton de la Page
 * liée au compte (« me » y désigne donc la Page). Sinon, par graph.instagram.com avec un jeton Instagram.
 */
const viaFacebook = Boolean(config.instagram.loginConfigId);
const graph = (path: string) => `${viaFacebook ? config.urls.facebookGraph : config.urls.instagramGraph}/${config.graphVersion}/${path}`;
const iso = (value: string) => new Date(value).toISOString();

const SCOPES = [
  'instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_comments',
  'instagram_business_manage_messages', 'instagram_business_manage_insights',
];

async function exchangeViaFacebook(code: string, redirectUri: string): Promise<ConnectedAccount[]> {
  const app = { client_id: config.instagram.id, client_secret: config.instagram.secret };
  const first = await call('Meta', graph('oauth/access_token'), { query: { ...app, redirect_uri: redirectUri, code } });
  // Selon la configuration, Meta rend un jeton court à prolonger, ou un jeton système déjà permanent.
  const long = first.expires_in
    ? await call('Meta', graph('oauth/access_token'), { query: { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: first.access_token } })
    : first;
  const fields = 'id,name,access_token,instagram_business_account{id,username,profile_picture_url}';
  const pages: any[] = (await call('Meta', graph('me/accounts'), { query: { fields, limit: 100 }, token: long.access_token })).data ?? [];
  const isLinked = (page: any) => Boolean(page.instagram_business_account && page.access_token);

  if (!pages.some(isLinked)) {
    // me/accounts oublie parfois des Pages pourtant autorisées (portefeuille business) : le jeton, lui, les connaît.
    const { data: token } = await call('Meta', graph('debug_token'), {
      query: { input_token: long.access_token }, token: `${app.client_id}|${app.client_secret}`,
    });
    const granted: string[] = token?.scopes ?? [];
    const pageIds = new Set<string>((token?.granular_scopes ?? [])
      .filter((g: any) => g.scope.startsWith('pages_')).flatMap((g: any) => g.target_ids ?? []));
    for (const id of pageIds) {
      if (pages.some((page) => page.id === id)) continue;
      const page = await call('Meta', graph(id), { query: { fields }, token: long.access_token }).catch(() => null);
      if (page) pages.push(page);
    }
    if (!pages.some(isLinked)) {
      const missing = ['instagram_basic', 'pages_show_list', 'pages_read_engagement'].filter((scope) => !granted.includes(scope));
      if (missing.length) {
        throw new UserError(`Meta n'a pas accordé ces autorisations : ${missing.join(', ')}. Ajoute-les à la configuration Facebook Login for Business, puis reconnecte-toi.`);
      }
      if (!pages.length) throw new UserError("Meta n'a transmis aucune Page Facebook. Recommence et, dans la fenêtre Facebook, coche la Page liée à ton compte Instagram.");
      throw new UserError(`Meta a transmis ${pages.map((page) => `« ${page.name} »`).join(', ')}, mais sans compte Instagram lié. Lie ton compte Instagram à cette Page, puis recommence en cochant aussi le compte Instagram.`);
    }
  }
  return pages.filter(isLinked).map(({ access_token, instagram_business_account: ig }: any) => ({
    externalId: String(ig.id), username: ig.username, avatarUrl: ig.profile_picture_url, accessToken: access_token,
  }));
}

async function createContainer(s: Session, params: Record<string, string>): Promise<string> {
  const { id } = await call<{ id: string }>(NET, graph(`${s.externalId}/media`), { form: params, token: s.token });
  return id;
}

async function waitUntilReady(s: Session, container: string): Promise<void> {
  for (let i = 0; i < 120; i++) {
    const state = await call(NET, graph(container), { query: { fields: 'status_code,status' }, token: s.token });
    if (state.status_code === 'FINISHED') return;
    if (state.status_code === 'ERROR' || state.status_code === 'EXPIRED') {
      throw new UserError(`Instagram a refusé le média : ${state.status ?? state.status_code}`);
    }
    await sleep(config.pollIntervalMs);
  }
  throw new UserError("Instagram n'a pas fini de traiter le média après 10 minutes. Rien n'a été publié.");
}

const mediaParam = (m: PublishMedia): Record<string, string> => (m.type === 'video' ? { video_url: m.url } : { image_url: m.url });

export const instagram: Provider = {
  label: NET,
  configured: () => Boolean(config.instagram.id && config.instagram.secret),

  authorizeUrl(state, redirectUri) {
    if (viaFacebook) {
      return `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${new URLSearchParams({
        client_id: config.instagram.id, config_id: config.instagram.loginConfigId, redirect_uri: redirectUri,
        response_type: 'code', override_default_response_type: 'true', state,
      })}`;
    }
    return `https://www.instagram.com/oauth/authorize?${new URLSearchParams({
      client_id: config.instagram.id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(','), state,
    })}`;
  },

  async exchange(code, redirectUri) {
    if (viaFacebook) return exchangeViaFacebook(code, redirectUri);
    const short = await call(NET, `${config.urls.instagramApi}/oauth/access_token`, {
      form: { client_id: config.instagram.id, client_secret: config.instagram.secret, grant_type: 'authorization_code', redirect_uri: redirectUri, code },
    });
    const shortToken = short.access_token ?? short.data?.[0]?.access_token;
    const long = await call(NET, `${config.urls.instagramGraph}/access_token`, {
      query: { grant_type: 'ig_exchange_token', client_secret: config.instagram.secret, access_token: shortToken },
    });
    const me = await call(NET, graph('me'), { query: { fields: 'user_id,username,profile_picture_url' }, token: long.access_token });
    return [{
      externalId: String(me.user_id), username: me.username, avatarUrl: me.profile_picture_url,
      accessToken: long.access_token, expiresAt: new Date(Date.now() + long.expires_in * 1000).toISOString(),
    }];
  },

  refreshBeforeMs: 10 * 86400_000,
  async refresh(token) {
    const r = await call(NET, `${config.urls.instagramGraph}/refresh_access_token`, {
      query: { grant_type: 'ig_refresh_token', access_token: token },
    });
    return { accessToken: r.access_token, expiresAt: new Date(Date.now() + r.expires_in * 1000).toISOString() };
  },

  validate({ content, media, options }) {
    if (!media.length) throw new UserError('Instagram exige au moins une image ou une vidéo.');
    if (options.instagramStory && media.length > 1) throw new UserError('Une story Instagram contient un seul média.');
    if (options.instagramAudio) {
      if (!viaFacebook) throw new UserError("L'ajout de musique demande la connexion Instagram par Facebook (voir README).");
      if (options.instagramStory || media.length !== 1 || media[0]!.type !== 'video') throw new UserError("Instagram n'accepte l'ajout de musique que sur un reel : une seule vidéo, hors story.");
    }
    if (media.length > 20) throw new UserError('Instagram accepte 20 médias au maximum.');
    if (content.length > 2200) throw new UserError('La légende Instagram est limitée à 2200 caractères.');
    if ((content.match(/#[\p{L}\p{N}_]+/gu) ?? []).length > 30) throw new UserError('Instagram accepte 30 hashtags au maximum.');
  },

  async publish(s, { content, media, options }) {
    let container: string;
    const label: Record<string, string> = options.aiGenerated ? { is_ai_generated: 'true' } : {};
    if (options.instagramStory) {
      container = await createContainer(s, { media_type: 'STORIES', ...label, ...mediaParam(media[0]!) });
    } else if (media.length === 1) {
      const only = media[0]!;
      const audio = options.instagramAudio;
      container = await createContainer(s, {
        caption: content, ...label, ...mediaParam(only), ...(only.type === 'video' ? { media_type: 'REELS' } : {}),
        ...(audio ? { audio_configuration: JSON.stringify({ audio_id: audio.audioId, audio_volume: audio.audioVolume ?? 100, video_volume: audio.videoVolume ?? 100 }) } : {}),
      });
    } else {
      const children: string[] = [];
      for (const m of media) {
        children.push(await createContainer(s, { is_carousel_item: 'true', ...mediaParam(m), ...(m.type === 'video' ? { media_type: 'VIDEO' } : {}) }));
      }
      for (const child of children) await waitUntilReady(s, child);
      container = await createContainer(s, { media_type: 'CAROUSEL', caption: content, ...label, children: children.join(',') });
    }
    await waitUntilReady(s, container);
    const { id } = await call(NET, graph(`${s.externalId}/media_publish`), { form: { creation_id: container }, token: s.token, commits: true });
    if (!id) throw new UncertainError("Instagram n'a pas confirmé la publication. Vérifie sur le compte.");

    // À partir d'ici le post est en ligne : rien ne doit plus le faire passer en échec.
    let message: string | undefined;
    if (options.firstComment && !options.instagramStory) {
      await call(NET, graph(`${id}/comments`), { form: { message: options.firstComment }, token: s.token })
        .catch((e) => { message = `Publié, mais le premier commentaire a échoué. ${e.message}`; });
    }
    const link = await call(NET, graph(id), { query: { fields: 'permalink' }, token: s.token }).catch(() => null);
    return { externalId: String(id), url: link?.permalink, message };
  },

  async followers(s) {
    return (await call(NET, graph(s.externalId), { query: { fields: 'followers_count' }, token: s.token })).followers_count;
  },

  async posts(s) {
    const { data } = await call(NET, graph(`${s.externalId}/media`), {
      query: { fields: 'id,caption,permalink,timestamp,like_count,comments_count', limit: 25 }, token: s.token,
    });
    const posts: RemotePost[] = [];
    for (const m of data ?? []) {
      // Les statistiques manquent pour certains posts (antérieurs au passage en compte pro, par exemple).
      const insights = await call(NET, graph(`${m.id}/insights`), { query: { metric: 'views,reach,shares,saved' }, token: s.token }).catch(() => null);
      const metric = (name: string) => insights?.data?.find((d: any) => d.name === name)?.values?.[0]?.value;
      posts.push({
        externalId: m.id, caption: m.caption ?? '', url: m.permalink, publishedAt: iso(m.timestamp),
        likes: m.like_count, comments: m.comments_count,
        views: metric('views'), reach: metric('reach'), shares: metric('shares'), saves: metric('saved'),
      });
    }
    return posts;
  },

  searchAudio: viaFacebook ? async (s, query, type) => {
    const { audio } = await call(NET, graph('ig_audio'), {
      query: { audio_type: type, user_id: s.externalId, search_query: query || undefined }, token: s.token,
    });
    return (audio ?? []).map((a: any) => ({
      audioId: String(a.audio_id), title: a.title ?? 'Sans titre', artist: a.display_artist ?? a.ig_username ?? null,
      durationSeconds: Math.round((a.duration_in_ms ?? 0) / 1000), previewUrl: a.download_url || a.on_platform_audio_preview_link || null,
      adsEligible: a.is_ads_eligible ?? null,
    }));
  } : undefined,

  async comments(s, postId) {
    const { data } = await call(NET, graph(`${postId}/comments`), {
      query: { fields: 'id,text,username,timestamp,hidden,replies{id,text,username,timestamp,hidden}', limit: 50 }, token: s.token,
    });
    return (data ?? []).flatMap((c: any) => {
      const replies: any[] = c.replies?.data ?? [];
      const lastOwn = Math.max(0, ...replies.filter((r) => r.username === s.username).map((r) => Date.parse(r.timestamp)));
      return [c, ...replies].map((x) => ({
        externalId: x.id, author: x.username ?? 'inconnu', own: x.username === s.username,
        answered: lastOwn > Date.parse(x.timestamp), text: x.text ?? '', createdAt: iso(x.timestamp), hidden: x.hidden,
      }));
    });
  },
  async replyToComment(s, commentId, text) {
    return (await call(NET, graph(`${commentId}/replies`), { form: { message: text }, token: s.token })).id;
  },
  async hideComment(s, commentId, hidden) {
    await call(NET, graph(commentId), { form: { hide: String(hidden) }, token: s.token });
  },

  async conversations(s) {
    const { data } = await call(NET, graph('me/conversations'), {
      query: { platform: 'instagram', fields: 'id,updated_time,messages.limit(20){id,created_time,from,to,message}', limit: 20 }, token: s.token,
    });
    return (data ?? []).flatMap((c: any) => {
      const messages: any[] = c.messages?.data ?? [];
      const people = messages.flatMap((m) => [m.from, ...(m.to?.data ?? [])]).filter(Boolean);
      const contact = people.find((p) => String(p.id) !== s.externalId && p.username !== s.username);
      if (!contact) return [];
      return [{
        externalId: c.id, contactId: String(contact.id), contactName: contact.username ?? 'inconnu', updatedAt: iso(c.updated_time),
        messages: messages.map((m) => ({
          externalId: m.id, inbound: String(m.from?.id) === String(contact.id), text: m.message || '[pièce jointe]', createdAt: iso(m.created_time),
        })),
      }];
    });
  },
  async sendMessage(s, contactId, text) {
    return (await call(NET, graph('me/messages'), { json: { recipient: { id: contactId }, message: { text } }, token: s.token })).message_id;
  },
};
