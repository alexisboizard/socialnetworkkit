import { config } from '../config.ts';
import { UserError } from '../errors.ts';
import { call } from './http.ts';
import type { Provider, RemotePost } from './types.ts';

const NET = 'Facebook';
const graph = (path: string) => `${config.urls.facebookGraph}/${config.graphVersion}/${path}`;
const iso = (value: string) => new Date(value).toISOString();

const SCOPES = [
  'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'pages_read_user_content',
  'pages_manage_engagement', 'pages_messaging', 'read_insights', 'business_management',
];

export const facebook: Provider = {
  label: NET,
  configured: () => Boolean(config.facebook.id && config.facebook.secret),

  authorizeUrl(state, redirectUri) {
    const params = new URLSearchParams({ client_id: config.facebook.id, redirect_uri: redirectUri, response_type: 'code', state });
    if (config.facebook.loginConfigId) params.set('config_id', config.facebook.loginConfigId);
    else params.set('scope', SCOPES.join(','));
    return `https://www.facebook.com/${config.graphVersion}/dialog/oauth?${params}`;
  },

  async exchange(code, redirectUri) {
    const app = { client_id: config.facebook.id, client_secret: config.facebook.secret };
    const short = await call(NET, graph('oauth/access_token'), { query: { ...app, redirect_uri: redirectUri, code } });
    const long = await call(NET, graph('oauth/access_token'), {
      query: { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token },
    });
    const { data } = await call(NET, graph('me/accounts'), {
      query: { fields: 'id,name,access_token,picture{url}', limit: 100 }, token: long.access_token,
    });
    if (!data?.length) throw new UserError("Aucune Page Facebook n'a été autorisée. Recommence en cochant au moins une Page.");
    // Un jeton de Page issu d'un jeton long n'a pas de date d'expiration.
    return data.map((p: any) => ({ externalId: p.id, username: p.name, avatarUrl: p.picture?.data?.url, accessToken: p.access_token }));
  },

  validate({ content, media }) {
    if (!content.trim() && !media.length) throw new UserError('Un post Facebook a besoin de texte ou de médias.');
    if (media.length > 1 && media.some((m) => m.type === 'video')) {
      throw new UserError('Sur Facebook, un post contient soit une seule vidéo, soit des images.');
    }
    if (media.length > 10) throw new UserError('10 images au maximum sur Facebook.');
  },

  async publish(s, { content, media, options }) {
    let id: string;
    if (media[0]?.type === 'video') {
      ({ id } = await call(NET, graph(`${s.externalId}/videos`), { form: { file_url: media[0].url, description: content }, token: s.token, commits: true }));
    } else if (media.length === 1) {
      const r = await call(NET, graph(`${s.externalId}/photos`), { form: { url: media[0]!.url, message: content }, token: s.token, commits: true });
      id = r.post_id ?? r.id;
    } else {
      const form: Record<string, string> = { message: content };
      for (const [i, m] of media.entries()) {
        const photo = await call(NET, graph(`${s.externalId}/photos`), { form: { url: m.url, published: 'false' }, token: s.token });
        form[`attached_media[${i}]`] = JSON.stringify({ media_fbid: photo.id });
      }
      const link = content.match(/https?:\/\/\S+/)?.[0];
      if (!media.length && link) form.link = link;
      ({ id } = await call(NET, graph(`${s.externalId}/feed`), { form, token: s.token, commits: true }));
    }

    let message: string | undefined;
    if (options.firstComment) {
      await call(NET, graph(`${id}/comments`), { form: { message: options.firstComment }, token: s.token })
        .catch((e) => { message = `Publié, mais le premier commentaire a échoué. ${e.message}`; });
    }
    const link = await call(NET, graph(id), { query: { fields: 'permalink_url' }, token: s.token }).catch(() => null);
    const url = link?.permalink_url && new URL(link.permalink_url, 'https://www.facebook.com').href;
    return { externalId: id, url, message };
  },

  async followers(s) {
    return (await call(NET, graph(s.externalId), { query: { fields: 'followers_count' }, token: s.token })).followers_count;
  },

  async posts(s) {
    const { data } = await call(NET, graph(`${s.externalId}/posts`), {
      query: {
        fields: 'id,message,permalink_url,created_time,shares,reactions.limit(0).summary(total_count),comments.limit(0).summary(total_count)', limit: 25,
      }, token: s.token,
    });
    const posts: RemotePost[] = [];
    for (const p of data ?? []) {
      const insights = await call(NET, graph(`${p.id}/insights`), {
        query: { metric: 'post_media_view,post_total_media_view_unique' }, token: s.token,
      }).catch(() => null);
      const metric = (name: string) => insights?.data?.find((d: any) => d.name === name)?.values?.[0]?.value;
      posts.push({
        externalId: p.id, caption: p.message ?? '', url: p.permalink_url, publishedAt: iso(p.created_time),
        likes: p.reactions?.summary?.total_count, comments: p.comments?.summary?.total_count, shares: p.shares?.count ?? 0,
        views: metric('post_media_view'), reach: metric('post_total_media_view_unique'),
      });
    }
    return posts;
  },

  async comments(s, postId) {
    const { data } = await call(NET, graph(`${postId}/comments`), {
      query: { fields: 'id,message,from,created_time,is_hidden,comments{id,message,from,created_time,is_hidden}', order: 'reverse_chronological', limit: 50 }, token: s.token,
    });
    return (data ?? []).flatMap((c: any) => {
      const replies: any[] = c.comments?.data ?? [];
      const lastOwn = Math.max(0, ...replies.filter((r) => r.from?.id === s.externalId).map((r) => Date.parse(r.created_time)));
      return [c, ...replies].map((x) => ({
        externalId: x.id, author: x.from?.name ?? 'Utilisateur Facebook', own: x.from?.id === s.externalId,
        answered: lastOwn > Date.parse(x.created_time), text: x.message || '[pièce jointe]', createdAt: iso(x.created_time), hidden: x.is_hidden,
      }));
    });
  },
  async replyToComment(s, commentId, text) {
    return (await call(NET, graph(`${commentId}/comments`), { form: { message: text }, token: s.token })).id;
  },
  async hideComment(s, commentId, hidden) {
    await call(NET, graph(commentId), { form: { is_hidden: String(hidden) }, token: s.token });
  },

  async conversations(s) {
    const { data } = await call(NET, graph(`${s.externalId}/conversations`), {
      query: { platform: 'messenger', fields: 'id,updated_time,participants,messages.limit(20){id,created_time,from,message}', limit: 20 }, token: s.token,
    });
    return (data ?? []).flatMap((c: any) => {
      const contact = c.participants?.data?.find((p: any) => p.id !== s.externalId);
      if (!contact) return [];
      return [{
        externalId: c.id, contactId: contact.id, contactName: contact.name ?? 'inconnu', updatedAt: iso(c.updated_time),
        messages: (c.messages?.data ?? []).map((m: any) => ({
          externalId: m.id, inbound: m.from?.id !== s.externalId, text: m.message || '[pièce jointe]', createdAt: iso(m.created_time),
        })),
      }];
    });
  },
  async sendMessage(s, contactId, text) {
    const r = await call(NET, graph(`${s.externalId}/messages`), {
      json: { recipient: { id: contactId }, messaging_type: 'RESPONSE', message: { text } }, token: s.token,
    });
    return r.message_id;
  },
};
