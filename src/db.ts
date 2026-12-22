import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { join } from 'node:path';
import { config } from './config.ts';

const database = new DatabaseSync(join(config.dataDir, 'app.db'));
database.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

const migrations = [`
CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE accounts (
  id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id),
  platform TEXT NOT NULL, external_id TEXT NOT NULL, username TEXT NOT NULL, avatar_url TEXT,
  access_token TEXT NOT NULL, refresh_token TEXT, expires_at TEXT,
  needs_reconnect INTEGER NOT NULL DEFAULT 0, followers INTEGER, last_sync_at TEXT, last_sync_error TEXT,
  created_at TEXT NOT NULL, UNIQUE (platform, external_id));
CREATE TABLE media (
  id TEXT PRIMARY KEY, file TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, mime TEXT NOT NULL,
  bytes INTEGER NOT NULL, width INTEGER, height INTEGER, created_at TEXT NOT NULL);
CREATE TABLE posts (
  id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES profiles(id), content TEXT NOT NULL,
  status TEXT NOT NULL, scheduled_at TEXT, published_at TEXT, options TEXT NOT NULL DEFAULT '{}',
  source TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX posts_due ON posts(status, scheduled_at);
CREATE TABLE post_media (
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE, media_id TEXT NOT NULL REFERENCES media(id),
  position INTEGER NOT NULL, PRIMARY KEY (post_id, position));
CREATE TABLE post_targets (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, status TEXT NOT NULL,
  external_id TEXT, url TEXT, message TEXT, UNIQUE (post_id, account_id));
CREATE TABLE remote_posts (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, external_id TEXT NOT NULL,
  caption TEXT NOT NULL, url TEXT, published_at TEXT NOT NULL, views INTEGER, reach INTEGER,
  likes INTEGER, comments INTEGER, shares INTEGER, saves INTEGER, synced_at TEXT NOT NULL,
  PRIMARY KEY (account_id, external_id));
CREATE TABLE follower_history (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, day TEXT NOT NULL,
  followers INTEGER NOT NULL, PRIMARY KEY (account_id, day));
CREATE TABLE comments (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL, post_external_id TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL,
  status TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
  UNIQUE (account_id, external_id));
CREATE TABLE conversations (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL, contact_id TEXT NOT NULL, contact_name TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (account_id, external_id));
CREATE TABLE messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL, inbound INTEGER NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (conversation_id, external_id));
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE oauth_codes (
  hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
  scope TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE tokens (
  hash TEXT PRIMARY KEY, kind TEXT NOT NULL, grant_id TEXT NOT NULL, client_id TEXT NOT NULL,
  name TEXT NOT NULL, scope TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL, last_used_at TEXT);
CREATE INDEX tokens_grant ON tokens(grant_id);
`];

export const get = <T = any>(sql: string, ...args: SQLInputValue[]) => database.prepare(sql).get(...args) as T | undefined;
export const all = <T = any>(sql: string, ...args: SQLInputValue[]) => database.prepare(sql).all(...args) as T[];
export const run = (sql: string, ...args: SQLInputValue[]) => Number(database.prepare(sql).run(...args).changes);

/** Transaction synchrone : ne rien attendre à l'intérieur. */
export function tx<T>(work: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

const { user_version: version } = get<{ user_version: number }>('PRAGMA user_version')!;
for (let i = version; i < migrations.length; i++) {
  tx(() => database.exec(`${migrations[i]}; PRAGMA user_version = ${i + 1};`));
}
