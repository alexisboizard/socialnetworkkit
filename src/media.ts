import { lookup as dnsLookup } from 'node:dns';
import { createWriteStream } from 'node:fs';
import { open, readdir, rename, rm, stat } from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import sharp from 'sharp';
import { config } from './config.ts';
import { all, get, run, tx } from './db.ts';
import { UserError } from './errors.ts';
import type { PublishMedia } from './providers/types.ts';
import { newId, now } from './util.ts';

interface MediaRow { id: string; file: string; name: string; type: 'image' | 'video'; mime: string; bytes: number; width: number | null; height: number | null; created_at: string }

const view = (m: MediaRow) => ({
  id: m.id, name: m.name, type: m.type, bytes: m.bytes, width: m.width, height: m.height,
  url: `${config.publicUrl}/media/${m.file}`, createdAt: m.created_at,
});

export const listMedia = (limit = 50) => all<MediaRow>('SELECT * FROM media ORDER BY created_at DESC LIMIT ?', limit).map(view);
export const mediaForPost = (postId: string) =>
  all<MediaRow>('SELECT m.* FROM post_media p JOIN media m ON m.id = p.media_id WHERE p.post_id = ? ORDER BY p.position', postId).map(view);
export const publishMediaForPost = (postId: string): PublishMedia[] =>
  all<MediaRow>('SELECT m.* FROM post_media p JOIN media m ON m.id = p.media_id WHERE p.post_id = ? ORDER BY p.position', postId)
    .map((m) => ({ type: m.type, url: view(m).url, path: join(config.mediaDir, m.file), mime: m.mime, bytes: m.bytes }));

export function requireMedia(ids: string[]) {
  return ids.map((id) => {
    const media = get<MediaRow>('SELECT * FROM media WHERE id = ?', id);
    if (!media) throw new UserError(`Média inconnu : ${id}`, 404);
    return media;
  });
}

export const tempPath = () => join(config.mediaDir, `.${newId('tmp')}`);

/** Au démarrage : fichiers à moitié reçus, laissés par un arrêt brutal. */
export async function cleanTemp() {
  for (const name of await readdir(config.mediaDir)) if (name.startsWith('.tmp_')) await rm(join(config.mediaDir, name), { force: true });
}

const MAX_SIDE = 2880; // le double de ce qu'affiche Instagram, et sous sa limite de 8 Mo

/** Le type vient du contenu du fichier, jamais de son nom. Les images deviennent des JPEG, seul format accepté partout. */
export async function importFile(path: string, name: string) {
  try {
    const head = Buffer.alloc(16);
    const file = await open(path);
    await file.read(head, 0, 16, 0);
    await file.close();

    const id = newId('med');
    let row: Pick<MediaRow, 'file' | 'type' | 'mime' | 'width' | 'height'>;
    if (head.toString('latin1', 4, 8) === 'ftyp' && !/avif|heic|heix|mif1/.test(head.toString('latin1', 8, 12))) {
      const mov = head.toString('latin1', 8, 12) === 'qt  ';
      row = { file: `${id}.${mov ? 'mov' : 'mp4'}`, type: 'video', mime: mov ? 'video/quicktime' : 'video/mp4', width: null, height: null };
      await rename(path, join(config.mediaDir, row.file));
    } else {
      const file = `${id}.jpg`;
      const info = await sharp(path).rotate().resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#fff' }).jpeg({ quality: 92 }).toFile(join(config.mediaDir, file))
        .catch(() => { throw new UserError('Format non reconnu. Envoie une image (JPEG, PNG, WebP…) ou une vidéo MP4 ou MOV.'); });
      row = { file, type: 'image', mime: 'image/jpeg', width: info.width, height: info.height };
    }
    const { size } = await stat(join(config.mediaDir, row.file));
    run('INSERT INTO media VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, row.file, name.slice(0, 200) || row.file, row.type, row.mime, size, row.width, row.height, now());
    return view(requireMedia([id])[0]!);
  } finally {
    await rm(path, { force: true });
  }
}

const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(net, bits, 'ipv4');

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  // IPv6 : seulement l'unicast global, hors tunnels qui embarquent une adresse IPv4.
  return /^[23]/i.test(address) && !/^(2002|2001:0{0,4}):/i.test(address);
}

/** Vérifie l'adresse au moment même de la connexion, pour qu'un nom de domaine ne puisse pas mener au réseau interne. */
const safeLookup: any = (host: string, options: any, done: any) => {
  dnsLookup(host, { ...options, all: true }, (error, addresses: any) => {
    if (error) return done(error);
    if (!addresses.length || addresses.some((a: any) => !isPublicAddress(a.address))) return done(new UserError('Cette adresse ne pointe pas vers Internet.'));
    return options.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family);
  });
};

async function openUrl(address: string, redirects = 0): Promise<http.IncomingMessage> {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new UserError('Adresse invalide : il faut une URL http ou https.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new UserError('Cette adresse ne pointe pas vers Internet.');
  const response = await new Promise<http.IncomingMessage>((ok, fail) => {
    (url.protocol === 'https:' ? https : http)
      .get(url, { lookup: safeLookup, timeout: 30_000 }, ok)
      .on('timeout', function (this: http.ClientRequest) { this.destroy(new Error('délai dépassé')); })
      .on('error', (e) => fail(e instanceof UserError ? e : new UserError(`Téléchargement impossible : ${e.message}`)));
  });
  if ([301, 302, 303, 307, 308].includes(response.statusCode!) && response.headers.location) {
    response.resume();
    if (redirects >= 5) throw new UserError('Trop de redirections.');
    return openUrl(new URL(response.headers.location, url).href, redirects + 1);
  }
  if (response.statusCode !== 200) {
    response.resume();
    throw new UserError(`Téléchargement impossible : réponse ${response.statusCode}.`);
  }
  return response;
}

/** Dernier morceau du chemin ; un encodage invalide est gardé tel quel. */
export function nameFromUrl(address: string): string {
  const name = new URL(address).pathname.split('/').pop() ?? '';
  try { return decodeURIComponent(name); } catch { return name; }
}

export async function importUrl(address: string) {
  const response = await openUrl(address);
  const path = tempPath();
  let size = 0;
  const limit = new Transform({
    transform(chunk, _enc, done) {
      size += chunk.length;
      done(size > config.maxUploadBytes ? new UserError('Fichier trop volumineux.', 413) : null, chunk);
    },
  });
  try {
    await pipeline(response, limit, createWriteStream(path));
  } catch (error) {
    await rm(path, { force: true });
    if (error instanceof UserError) throw error;
    console.error('Import', error);
    throw new UserError('Le téléchargement a été interrompu. Réessaie.', 502);
  }
  return importFile(path, nameFromUrl(address));
}

export async function deleteMedia(id: string) {
  const [media] = requireMedia([id]);
  const used = get(`SELECT 1 FROM post_media m JOIN posts p ON p.id = m.post_id WHERE m.media_id = ? AND p.status != 'published'`, id);
  if (used) throw new UserError("Ce média est utilisé par un post qui n'est pas encore publié.", 409);
  tx(() => {
    run('DELETE FROM post_media WHERE media_id = ?', id);
    run('DELETE FROM media WHERE id = ?', id);
  });
  await rm(join(config.mediaDir, media!.file), { force: true });
}
