import { open } from 'node:fs/promises';
import { config } from '../config.ts';
import { UncertainError, UserError } from '../errors.ts';
import { sleep } from '../util.ts';
import { call } from './http.ts';
import type { Provider, PublishMedia, Session } from './types.ts';

const NET = 'TikTok';
const api = (path: string) => `${config.urls.tiktok}/v2/${path}`;
const SCOPES = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list', 'video.publish', 'video.upload'];
const MB = 1024 * 1024;

const tokens = (r: any) => ({
  accessToken: r.access_token as string, refreshToken: r.refresh_token as string,
  expiresAt: new Date(Date.now() + r.expires_in * 1000).toISOString(),
});

/** Ce que TikTok autorise en ce moment pour ce compte. */
export async function tiktokCreatorInfo(s: Session) {
  const { data } = await call(NET, api('post/publish/creator_info/query/'), { json: {}, token: s.token });
  return {
    nickname: data.creator_nickname as string,
    privacyOptions: data.privacy_level_options as string[],
    commentDisabled: Boolean(data.comment_disabled), duetDisabled: Boolean(data.duet_disabled), stitchDisabled: Boolean(data.stitch_disabled),
    maxVideoSeconds: data.max_video_post_duration_sec as number,
  };
}

export function chunkPlan(bytes: number) {
  // Un seul morceau jusqu'à 64 Mo ; au-delà, 32 Mo, le dernier morceau absorbant le reste.
  if (bytes <= 64 * MB) return { chunk_size: bytes, total_chunk_count: 1 };
  return { chunk_size: 32 * MB, total_chunk_count: Math.floor(bytes / (32 * MB)) };
}

async function sendFile(url: string, video: PublishMedia): Promise<void> {
  const { chunk_size, total_chunk_count } = chunkPlan(video.bytes);
  const file = await open(video.path);
  try {
    for (let i = 0; i < total_chunk_count; i++) {
      const start = i * chunk_size;
      const end = i === total_chunk_count - 1 ? video.bytes : start + chunk_size;
      const buffer = Buffer.alloc(end - start);
      await file.read(buffer, 0, buffer.length, start);
      const response = await fetch(url, {
        method: 'PUT', body: buffer, signal: AbortSignal.timeout(10 * 60_000),
        headers: { 'content-type': video.mime, 'content-range': `bytes ${start}-${end - 1}/${video.bytes}` },
      }).catch(() => null);
      if (response?.ok) continue;
      // Le dernier morceau déclenche la publication : une coupure ou une erreur du serveur est ambiguë.
      if ((!response || response.status >= 500) && i === total_chunk_count - 1) throw new UncertainError("L'envoi à TikTok a été coupé à la fin. Vérifie sur le compte avant de réessayer.");
      throw new UserError(`TikTok a refusé le fichier vidéo (${response?.status ?? 'connexion coupée'}).`, 502);
    }
  } finally {
    await file.close();
  }
}

export const tiktok: Provider = {
  label: NET,
  configured: () => Boolean(config.tiktok.id && config.tiktok.secret),

  authorizeUrl(state, redirectUri) {
    return `https://www.tiktok.com/v2/auth/authorize/?${new URLSearchParams({
      client_key: config.tiktok.id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(','), state,
    })}`;
  },

  async exchange(code, redirectUri) {
    const r = await call(NET, api('oauth/token/'), {
      form: { client_key: config.tiktok.id, client_secret: config.tiktok.secret, grant_type: 'authorization_code', code, redirect_uri: redirectUri },
    });
    const { data } = await call(NET, api('user/info/'), { query: { fields: 'open_id,avatar_url,display_name,username' }, token: r.access_token });
    return [{ externalId: data.user.open_id, username: data.user.username || data.user.display_name, avatarUrl: data.user.avatar_url, ...tokens(r) }];
  },

  refreshBeforeMs: 30 * 60_000,
  async refresh(_token, refreshToken) {
    return tokens(await call(NET, api('oauth/token/'), {
      form: { client_key: config.tiktok.id, client_secret: config.tiktok.secret, grant_type: 'refresh_token', refresh_token: refreshToken ?? '' },
    }));
  },

  validate({ content, media, options }) {
    if (!media.length) throw new UserError('TikTok exige une vidéo ou des images.');
    if (media.some((m) => m.type === 'video') && media.length > 1) throw new UserError('Sur TikTok : une seule vidéo, ou bien des images.');
    if (media.length > 35) throw new UserError('TikTok accepte 35 images au maximum.');
    if (content.length > 2200) throw new UserError('La légende TikTok est limitée à 2200 caractères.');
    if (options.tiktokPaidPartnership && options.tiktokPrivacy === 'SELF_ONLY') {
      throw new UserError('TikTok refuse un partenariat rémunéré visible par toi uniquement : change la visibilité.');
    }
    if (!options.tiktokDraft && !options.tiktokPrivacy) {
      throw new UserError('Choisis la visibilité TikTok (tiktokPrivacy), ou dépose un brouillon dans l’app (tiktokDraft).');
    }
  },

  async publish(s, { content, media, options }) {
    const draft = Boolean(options.tiktokDraft);
    const post: Record<string, unknown> = {};
    const video = media[0]!.type === 'video' ? media[0]! : null;
    if (!draft) {
      const creator = await tiktokCreatorInfo(s);
      if (!creator.privacyOptions.includes(options.tiktokPrivacy!)) {
        throw new UserError(`TikTok n'autorise pas cette visibilité pour ce compte. Choix possibles : ${creator.privacyOptions.join(', ')}.`);
      }
      Object.assign(post, {
        privacy_level: options.tiktokPrivacy, disable_comment: creator.commentDisabled,
        brand_content_toggle: Boolean(options.tiktokPaidPartnership), brand_organic_toggle: Boolean(options.tiktokOwnBrand), is_aigc: Boolean(options.aiGenerated),
      });
      if (video) Object.assign(post, { disable_duet: creator.duetDisabled, disable_stitch: creator.stitchDisabled });
    }

    let publishId: string;
    if (video) {
      const { data } = await call(NET, api(draft ? 'post/publish/inbox/video/init/' : 'post/publish/video/init/'), {
        token: s.token,
        json: {
          ...(draft ? {} : { post_info: { ...post, title: content } }),
          source_info: { source: 'FILE_UPLOAD', video_size: video.bytes, ...chunkPlan(video.bytes) },
        },
      });
      publishId = data.publish_id;
      await sendFile(data.upload_url, video);
    } else {
      const { data } = await call(NET, api('post/publish/content/init/'), {
        token: s.token, commits: true,
        json: {
          media_type: 'PHOTO', post_mode: draft ? 'MEDIA_UPLOAD' : 'DIRECT_POST',
          post_info: { ...post, description: content },
          source_info: { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: media.map((m) => m.url) },
        },
      });
      publishId = data.publish_id;
    }

    for (let i = 0; i < 120; i++) {
      await sleep(config.pollIntervalMs);
      // Une lecture ratée ne dit rien du résultat : on relit au tour suivant.
      const state = await call(NET, api('post/publish/status/fetch/'), { json: { publish_id: publishId }, token: s.token }).catch(() => null);
      if (state?.data?.status === 'FAILED') throw new UserError(`TikTok a refusé le post : ${state.data.fail_reason}`);
      if (state?.data?.status === 'SEND_TO_USER_INBOX') {
        const caption = video && content.trim() ? " TikTok ne reçoit pas la légende d'une vidéo en brouillon : copie-la depuis ce post." : '';
        return { message: `Brouillon déposé dans l'app TikTok : termine-le depuis tes notifications.${caption}` };
      }
      if (state?.data?.status === 'PUBLISH_COMPLETE') {
        const id = state.data.publicaly_available_post_id?.[0]; // orthographe de TikTok
        return id ? { externalId: String(id), url: `https://www.tiktok.com/@${s.username}/video/${id}` } : {};
      }
    }
    throw new UncertainError("TikTok n'a pas confirmé la publication après 10 minutes. Vérifie sur le compte avant de réessayer.");
  },

  async followers(s) {
    return (await call(NET, api('user/info/'), { query: { fields: 'follower_count' }, token: s.token })).data.user.follower_count;
  },

  async posts(s) {
    const { data } = await call(NET, api('video/list/'), {
      query: { fields: 'id,title,video_description,share_url,create_time,view_count,like_count,comment_count,share_count' },
      json: { max_count: 20 }, token: s.token,
    });
    return (data.videos ?? []).map((v: any) => ({
      externalId: String(v.id), caption: v.video_description || v.title || '', url: v.share_url,
      publishedAt: new Date(v.create_time * 1000).toISOString(),
      views: v.view_count, likes: v.like_count, comments: v.comment_count, shares: v.share_count,
    }));
  },
};
