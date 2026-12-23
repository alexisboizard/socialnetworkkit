import { requireAccount, requireProfile, withAccount } from './accounts.ts';
import { all, get, run, tx } from './db.ts';
import { UncertainError, UserError } from './errors.ts';
import { mediaForPost, publishMediaForPost, requireMedia } from './media.ts';
import { providers } from './providers/index.ts';
import type { PlatformName, PostOptions, PostOptionsInput } from './providers/types.ts';
import { newId, now, parseDate, waitAtMost } from './util.ts';

type PostStatus = 'draft' | 'scheduled' | 'publishing' | 'published' | 'partial' | 'failed';
interface PostRow { id: string; profile_id: string; content: string; status: PostStatus; scheduled_at: string | null; published_at: string | null; options: string; source: string; created_at: string }
interface TargetRow { id: string; post_id: string; account_id: string; status: string; external_id: string | null; url: string | null; message: string | null }

export interface PostInput {
  accountIds?: string[]; content?: string; mediaIds?: string[]; scheduledFor?: string | null; options?: PostOptionsInput;
}

const withoutNulls = (options: PostOptionsInput) => Object.fromEntries(Object.entries(options).filter(([, v]) => v !== null)) as PostOptions;

/** Au-delà de ce retard (serveur éteint), un post programmé n'est plus envoyé tout seul. */
const MAX_LATE_MS = 2 * 3600_000;

function requirePost(id: string): PostRow {
  const post = get<PostRow>('SELECT * FROM posts WHERE id = ?', id);
  if (!post) throw new UserError(`Post inconnu : ${id}`, 404);
  return post;
}

function view(p: PostRow) {
  return {
    id: p.id, profileId: p.profile_id, content: p.content, status: p.status, scheduledFor: p.scheduled_at, publishedAt: p.published_at,
    options: JSON.parse(p.options) as PostOptions, source: p.source, createdAt: p.created_at, media: mediaForPost(p.id),
    targets: all(`SELECT t.account_id AS accountId, a.platform, a.username, t.status, t.url, t.message
                  FROM post_targets t JOIN accounts a ON a.id = t.account_id WHERE t.post_id = ? ORDER BY a.platform`, p.id) as
      { accountId: string; platform: PlatformName; username: string; status: string; url: string | null; message: string | null }[],
  };
}

export const getPost = (id: string) => view(requirePost(id));

export function listPosts(filter: { status?: string; from?: string; to?: string; limit?: number } = {}) {
  return all<PostRow>(
    `SELECT * FROM posts WHERE (?1 IS NULL OR status = ?1)
       AND (?2 IS NULL OR COALESCE(published_at, scheduled_at, created_at) >= ?2)
       AND (?3 IS NULL OR COALESCE(published_at, scheduled_at, created_at) < ?3)
     ORDER BY COALESCE(published_at, scheduled_at, created_at) DESC LIMIT ?4`,
    filter.status ?? null, filter.from ? parseDate(filter.from) : null, filter.to ? parseDate(filter.to) : null, filter.limit ?? 50,
  ).map(view);
}

/** Un brouillon peut être incomplet ; un post programmé ou publié doit passer les règles de chaque réseau. */
function assertReady(accountIds: string[], content: string, mediaIds: string[], options: PostOptions) {
  if (!accountIds.length) throw new UserError('Choisis au moins un compte.');
  const media = requireMedia(mediaIds);
  for (const id of accountIds) {
    const account = requireAccount(id);
    if (account.needs_reconnect) throw new UserError(`Le compte ${account.username} doit être reconnecté avant de publier.`);
    providers[account.platform].validate({ content, media, options });
  }
}

function futureDate(value: string): string {
  const date = parseDate(value);
  if (Date.parse(date) < Date.now() - 60_000) throw new UserError(`La date ${date} est déjà passée.`);
  return date;
}

function save(id: string, accountIds: string[], mediaIds: string[]) {
  run('DELETE FROM post_targets WHERE post_id = ?', id);
  run('DELETE FROM post_media WHERE post_id = ?', id);
  for (const accountId of accountIds) {
    run(`INSERT INTO post_targets (id, post_id, account_id, status) VALUES (?, ?, ?, 'pending')`, newId('tgt'), id, accountId);
  }
  mediaIds.forEach((mediaId, i) => run('INSERT INTO post_media VALUES (?, ?, ?)', id, mediaId, i));
}

export function createPost(input: PostInput & { profileId?: string }, source: string) {
  const accountIds = [...new Set(input.accountIds ?? [])];
  const profiles = new Set(accountIds.map((id) => requireAccount(id).profile_id));
  if (profiles.size > 1) throw new UserError('Ces comptes appartiennent à des profils différents : crée un post par profil.');
  const profileId = [...profiles][0] ?? input.profileId;
  if (!profileId) throw new UserError('Indique au moins un compte ou un profil.');
  requireProfile(profileId);
  const { content = '', mediaIds = [] } = input;
  const options = withoutNulls(input.options ?? {});
  requireMedia(mediaIds);
  const scheduled = input.scheduledFor ? futureDate(input.scheduledFor) : null;
  if (scheduled) assertReady(accountIds, content, mediaIds, options);
  const id = newId('post');
  tx(() => {
    run(`INSERT INTO posts (id, profile_id, content, status, scheduled_at, options, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, profileId, content, scheduled ? 'scheduled' : 'draft', scheduled, JSON.stringify(options), source, now(), now());
    save(id, accountIds, mediaIds);
  });
  return getPost(id);
}

export function updatePost(id: string, input: PostInput) {
  const post = requirePost(id);
  if (!['draft', 'scheduled', 'failed'].includes(post.status)) throw new UserError('Ce post est déjà parti : il ne peut plus être modifié ici.', 409);
  const current = getPost(id);
  if (current.targets.some((t) => t.status === 'uncertain')) throw new UserError('Ce post est peut-être déjà en ligne. Vérifie sur le réseau, puis crée un nouveau post si besoin.', 409);
  const accountIds = [...new Set(input.accountIds ?? current.targets.map((t) => t.accountId))];
  if (accountIds.some((a) => requireAccount(a).profile_id !== post.profile_id)) throw new UserError("Ce compte appartient à un autre profil que le post.");
  const content = input.content ?? post.content;
  const mediaIds = input.mediaIds ?? current.media.map((m) => m.id);
  const options = withoutNulls({ ...current.options, ...input.options });
  requireMedia(mediaIds);
  const keepsDate = input.scheduledFor === undefined && post.status === 'scheduled';
  const scheduled = input.scheduledFor ? futureDate(input.scheduledFor) : keepsDate ? post.scheduled_at : null;
  if (scheduled) assertReady(accountIds, content, mediaIds, options);
  tx(() => {
    run('UPDATE posts SET content = ?, status = ?, scheduled_at = ?, options = ?, updated_at = ? WHERE id = ?',
      content, scheduled ? 'scheduled' : 'draft', scheduled, JSON.stringify(options), now(), id);
    save(id, accountIds, mediaIds);
  });
  return getPost(id);
}

export function deletePost(id: string) {
  if (requirePost(id).status === 'publishing') throw new UserError('Ce post est en cours de publication.', 409);
  run('DELETE FROM posts WHERE id = ?', id);
}

function settle(postId: string) {
  const statuses = all<{ status: string }>('SELECT status FROM post_targets WHERE post_id = ?', postId).map((t) => t.status);
  const done = statuses.filter((s) => s === 'published').length;
  const status: PostStatus = done && done === statuses.length ? 'published' : done ? 'partial' : 'failed';
  run('UPDATE posts SET status = ?, published_at = COALESCE(published_at, ?), updated_at = ? WHERE id = ?', status, done ? now() : null, now(), postId);
}

async function publishTarget(post: PostRow, target: TargetRow) {
  run(`UPDATE post_targets SET status = 'publishing', message = NULL WHERE id = ?`, target.id);
  try {
    const result = await withAccount(target.account_id, (provider, session) => {
      const input = { content: post.content, media: publishMediaForPost(post.id), options: JSON.parse(post.options) as PostOptions };
      provider.validate(input);
      return provider.publish(session, input);
    });
    run(`UPDATE post_targets SET status = 'published', external_id = ?, url = ?, message = ? WHERE id = ?`,
      result.externalId ?? null, result.url ?? null, result.message ?? null, target.id);
  } catch (error) {
    if (!(error instanceof UserError)) console.error('Publication', target.id, error);
    run('UPDATE post_targets SET status = ?, message = ? WHERE id = ?', error instanceof UncertainError ? 'uncertain' : 'failed',
      error instanceof UserError ? error.message : 'Erreur interne pendant la publication.', target.id);
  }
}

const running = new Set<Promise<void>>();
export const publicationsDone = () => Promise.all(running);

function start(post: PostRow): Promise<void> {
  const targets = all<TargetRow>(`SELECT * FROM post_targets WHERE post_id = ? AND status = 'pending'`, post.id);
  const job = Promise.all(targets.map((t) => publishTarget(post, t))).then(() => settle(post.id));
  running.add(job);
  void job.finally(() => running.delete(job));
  return job;
}

/**
 * Publie maintenant, ou relance les réseaux en échec. Ne republie jamais là où c'est déjà en ligne.
 * Rend la main au bout de `waitMs` : la publication continue en arrière-plan.
 */
export async function publishPost(id: string, { retryUncertain = false, waitMs = 20_000 } = {}) {
  const post = requirePost(id);
  if (post.status === 'published') throw new UserError('Ce post est déjà publié.', 409);
  if (post.status === 'publishing') throw new UserError('Ce post est déjà en cours de publication.', 409);
  const { targets, content, media, options } = getPost(id);
  const todo = targets.filter((t) => t.status !== 'published' && (retryUncertain || t.status !== 'uncertain'));
  if (targets.length && !todo.length) {
    throw new UserError('Le résultat est incertain sur ce réseau. Vérifie que le post n’y est pas déjà, puis relance en le confirmant (retryUncertain).', 409);
  }
  assertReady(todo.map((t) => t.accountId), content, media.map((m) => m.id), options);
  tx(() => {
    run(`UPDATE posts SET status = 'publishing', updated_at = ? WHERE id = ?`, now(), id);
    for (const t of todo) run(`UPDATE post_targets SET status = 'pending' WHERE post_id = ? AND account_id = ?`, id, t.accountId);
  });
  await waitAtMost(start(post), waitMs);
  return getPost(id);
}

export function publishDue() {
  const due = all<PostRow>(`SELECT * FROM posts WHERE status = 'scheduled' AND scheduled_at <= ?`, now());
  for (const post of due) {
    if (Date.now() - Date.parse(post.scheduled_at!) > MAX_LATE_MS) {
      tx(() => {
        run(`UPDATE posts SET status = 'failed', updated_at = ? WHERE id = ?`, now(), post.id);
        run(`UPDATE post_targets SET status = 'failed', message = ? WHERE post_id = ?`,
          "Heure manquée de plus de 2 h (serveur arrêté). Relance la publication si le post est toujours d'actualité.", post.id);
      });
      continue;
    }
    run(`UPDATE posts SET status = 'publishing', updated_at = ? WHERE id = ?`, now(), post.id);
    void start(post);
  }
}

/** Au démarrage : une publication interrompue a pu aboutir, donc on ne la relance pas seule. */
export function recoverInterrupted() {
  for (const { id } of all<{ id: string }>(`SELECT id FROM posts WHERE status = 'publishing'`)) {
    run(`UPDATE post_targets SET status = 'uncertain', message = ? WHERE post_id = ? AND status = 'publishing'`,
      'Le serveur a redémarré pendant la publication. Vérifie sur le réseau avant de réessayer.', id);
    run(`UPDATE post_targets SET status = 'failed', message = 'Publication interrompue avant l''envoi.' WHERE post_id = ? AND status = 'pending'`, id);
    settle(id);
  }
}
