import { requireAccount, withAccount } from './accounts.ts';
import { config } from './config.ts';
import { all, get, run, tx } from './db.ts';
import { AuthExpiredError, UserError } from './errors.ts';
import { localSlot, newId, now } from './util.ts';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function syncAccount(accountId: string) {
  requireAccount(accountId);
  const problems: string[] = [];
  const step = (label: string, work: Promise<void> | undefined) => work?.catch((e) => {
    if (e instanceof AuthExpiredError) throw e; // inutile de continuer : withAccount marque le compte
    problems.push(`${label} : ${errorText(e)}`);
  });

  await withAccount(accountId, async (provider, session) => {
    await step('Abonnés', provider.followers(session).then((followers) => {
      if (followers === undefined) return;
      run('UPDATE accounts SET followers = ? WHERE id = ?', followers, accountId);
      run('INSERT INTO follower_history VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET followers = excluded.followers', accountId, now().slice(0, 10), followers);
    }));

    await step('Posts', provider.posts(session).then(async (posts) => {
      tx(() => {
        for (const p of posts) {
          run(`INSERT INTO remote_posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT DO UPDATE SET caption = excluded.caption, url = excluded.url, views = COALESCE(excluded.views, views), reach = COALESCE(excluded.reach, reach),
                 likes = excluded.likes, comments = excluded.comments, shares = COALESCE(excluded.shares, shares), saves = COALESCE(excluded.saves, saves), synced_at = excluded.synced_at`,
            accountId, p.externalId, p.caption, p.url ?? null, p.publishedAt, p.views ?? null, p.reach ?? null,
            p.likes ?? null, p.comments ?? null, p.shares ?? null, p.saves ?? null, now());
        }
      });
      if (!provider.comments) return;
      for (const p of posts.filter((x) => x.comments)) {
        for (const c of await provider.comments(session, p.externalId)) {
          run(`INSERT INTO comments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (account_id, external_id) DO UPDATE SET text = excluded.text, hidden = excluded.hidden,
                 status = CASE WHEN excluded.status = 'handled' THEN 'handled' ELSE comments.status END`,
            newId('com'), accountId, c.externalId, p.externalId, c.author, c.text,
            c.own ? 'own' : c.answered ? 'handled' : 'pending', c.hidden ? 1 : 0, c.createdAt);
        }
      }
    }));

    await step('Messages', provider.conversations?.(session).then((conversations) => tx(() => {
      for (const c of conversations) {
        run(`INSERT INTO conversations VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (account_id, external_id) DO UPDATE SET contact_name = excluded.contact_name, updated_at = excluded.updated_at`,
          newId('cnv'), accountId, c.externalId, c.contactId, c.contactName, c.updatedAt);
        const { id } = get<{ id: string }>('SELECT id FROM conversations WHERE account_id = ? AND external_id = ?', accountId, c.externalId)!;
        for (const m of c.messages) {
          run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING', newId('msg'), id, m.externalId, m.inbound ? 1 : 0, m.text, m.createdAt);
        }
      }
    })));
  }).catch((e) => { problems.push(errorText(e)); });

  run('UPDATE accounts SET last_sync_at = ?, last_sync_error = ? WHERE id = ?', now(), problems.join('\n') || null, accountId);
  return { accountId, problems };
}

export async function syncAll() {
  for (const { id } of all<{ id: string }>('SELECT id FROM accounts WHERE needs_reconnect = 0')) {
    await syncAccount(id).catch((e) => console.error('Synchronisation', id, errorText(e)));
  }
}

const COMMENT_SELECT = `SELECT c.id, c.account_id AS accountId, a.platform, a.username AS account, c.author, c.text, c.status, c.hidden, c.created_at AS createdAt,
  r.caption AS postCaption, r.url AS postUrl FROM comments c JOIN accounts a ON a.id = c.account_id
  LEFT JOIN remote_posts r ON r.account_id = c.account_id AND r.external_id = c.post_external_id`;

export function listComments(filter: { status?: 'pending' | 'handled' | 'all'; accountId?: string; limit?: number } = {}) {
  const status = filter.status ?? 'pending';
  return all(`${COMMENT_SELECT} WHERE (?1 = 'all' OR c.status = ?1) AND (?2 IS NULL OR c.account_id = ?2) ORDER BY c.created_at DESC LIMIT ?3`,
    status, filter.accountId ?? null, filter.limit ?? 50).map((c) => ({ ...c, hidden: Boolean(c.hidden) }));
}

function requireComment(id: string) {
  const comment = get<{ id: string; account_id: string; external_id: string; post_external_id: string }>('SELECT * FROM comments WHERE id = ?', id);
  if (!comment) throw new UserError(`Commentaire inconnu : ${id}`, 404);
  return comment;
}

export async function replyToComment(id: string, text: string) {
  const comment = requireComment(id);
  await withAccount(comment.account_id, async (provider, session) => {
    if (!provider.replyToComment) throw new UserError('Ce réseau ne permet pas de répondre aux commentaires.');
    const replyId = await provider.replyToComment(session, comment.external_id, text);
    run(`INSERT INTO comments VALUES (?, ?, ?, ?, ?, ?, 'own', 0, ?) ON CONFLICT DO NOTHING`,
      newId('com'), comment.account_id, replyId, comment.post_external_id, session.username, text, now());
  });
  run(`UPDATE comments SET status = 'handled' WHERE id = ?`, id);
}

export function setCommentHandled(id: string, handled: boolean) {
  requireComment(id);
  run(`UPDATE comments SET status = ? WHERE id = ? AND status != 'own'`, handled ? 'handled' : 'pending', id);
}

export async function hideComment(id: string, hidden: boolean) {
  const comment = requireComment(id);
  await withAccount(comment.account_id, async (provider, session) => {
    if (!provider.hideComment) throw new UserError('Ce réseau ne permet pas de masquer les commentaires.');
    await provider.hideComment(session, comment.external_id, hidden);
  });
  run('UPDATE comments SET hidden = ? WHERE id = ?', hidden ? 1 : 0, id);
}

const REPLY_WINDOW_MS = 24 * 3600_000;
const canReply = (lastInbound: string | null) => Boolean(lastInbound && Date.now() - Date.parse(lastInbound) < REPLY_WINDOW_MS);

const CONVERSATION_SELECT = `SELECT c.id, c.account_id AS accountId, a.platform, a.username AS account, c.contact_name AS contact, c.updated_at AS updatedAt,
  (SELECT text FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS lastMessage,
  (SELECT inbound FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS waiting,
  (SELECT MAX(created_at) FROM messages WHERE conversation_id = c.id AND inbound = 1) AS lastInbound
  FROM conversations c JOIN accounts a ON a.id = c.account_id`;
const conversationView = ({ lastInbound, waiting, ...c }: any) => ({ ...c, waitingForReply: Boolean(waiting), canReply: canReply(lastInbound) });

export const listConversations = (filter: { accountId?: string; limit?: number } = {}) =>
  all(`${CONVERSATION_SELECT} WHERE (?1 IS NULL OR c.account_id = ?1) ORDER BY c.updated_at DESC LIMIT ?2`, filter.accountId ?? null, filter.limit ?? 50).map(conversationView);

export function getConversation(id: string) {
  const row = get(`${CONVERSATION_SELECT} WHERE c.id = ?`, id);
  if (!row) throw new UserError(`Conversation inconnue : ${id}`, 404);
  const messages = all('SELECT id, inbound, text, created_at AS createdAt FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 100', id);
  return { ...conversationView(row), messages: messages.reverse().map((m) => ({ ...m, inbound: Boolean(m.inbound) })) };
}

export async function sendMessage(conversationId: string, text: string) {
  const conversation = getConversation(conversationId);
  if (!conversation.canReply) throw new UserError("Meta n'autorise une réponse que dans les 24 h suivant le dernier message de la personne. Ce délai est passé.");
  if (Buffer.byteLength(text) > 1000) throw new UserError('Ce message est trop long : 1000 octets au maximum, un accent en compte 2 et un emoji 4.');
  const { contact_id } = get<{ contact_id: string }>('SELECT contact_id FROM conversations WHERE id = ?', conversationId)!;
  const externalId = await withAccount(conversation.accountId, (provider, session) => provider.sendMessage!(session, contact_id, text));
  run('INSERT INTO messages VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT DO NOTHING', newId('msg'), conversationId, externalId, text, now());
  run('UPDATE conversations SET updated_at = ? WHERE id = ?', now(), conversationId);
  return getConversation(conversationId);
}

const since = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
const INTERACTIONS = '(COALESCE(likes, 0) + COALESCE(comments, 0) + COALESCE(shares, 0) + COALESCE(saves, 0))';

/** Chiffres des posts publiés sur la période, y compris ceux publiés hors de la plateforme. */
export function getStats(days = 30) {
  return all<any>('SELECT id, platform, username, followers, last_sync_at FROM accounts ORDER BY platform').map((a) => {
    const totals = get(`SELECT COUNT(*) AS posts, SUM(views) AS views, SUM(likes) AS likes, SUM(comments) AS comments, SUM(shares) AS shares, SUM(saves) AS saves
      FROM remote_posts WHERE account_id = ? AND published_at >= ?`, a.id, since(days));
    const first = get<{ day: string; followers: number }>('SELECT day, followers FROM follower_history WHERE account_id = ? AND day >= ? ORDER BY day LIMIT 1', a.id, since(days).slice(0, 10));
    return {
      accountId: a.id, platform: a.platform, username: a.username, followers: a.followers,
      followerChange: first && a.followers !== null ? { since: first.day, change: a.followers - first.followers } : null,
      lastSyncAt: a.last_sync_at, ...totals,
    };
  });
}

export const topPosts = (days = 90, limit = 10, accountId?: string) =>
  all(`SELECT a.platform, a.username, r.caption, r.url, r.published_at AS publishedAt, views, reach, likes, comments, shares, saves, ${INTERACTIONS} AS interactions
       FROM remote_posts r JOIN accounts a ON a.id = r.account_id WHERE r.published_at >= ?1 AND (?2 IS NULL OR r.account_id = ?2)
       ORDER BY interactions DESC, views DESC LIMIT ?3`, since(days), accountId ?? null, limit);

const DAYS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

/** Créneaux de 3 h classés par interactions moyennes, sur les posts passés du compte. */
export function bestTimes(accountId: string) {
  requireAccount(accountId);
  const posts = all<{ published_at: string; interactions: number }>(`SELECT published_at, ${INTERACTIONS} AS interactions FROM remote_posts WHERE account_id = ? AND published_at >= ?`, accountId, since(180));
  const slots = new Map<string, number[]>();
  for (const p of posts) {
    const { weekday, hour } = localSlot(p.published_at);
    const from = Math.floor(hour / 3) * 3;
    const key = `${DAYS[weekday]} ${from} h - ${from + 3} h`;
    slots.set(key, [...(slots.get(key) ?? []), p.interactions]);
  }
  return {
    timezone: config.timezone, postsAnalyzed: posts.length,
    reliable: posts.length >= 20,
    note: posts.length >= 20 ? undefined : 'Moins de 20 posts analysés : simple indication.',
    slots: [...slots].map(([slot, v]) => ({ slot, posts: v.length, averageInteractions: Math.round(v.reduce((a, b) => a + b, 0) / v.length) }))
      .sort((a, b) => b.averageInteractions - a.averageInteractions).slice(0, 8),
  };
}
