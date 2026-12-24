import { AuthExpiredError, UnavailableError, UncertainError, UserError } from '../errors.ts';

interface CallOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: Record<string, string>;
  token?: string;
  /** Appel visible par d'autres (post, réponse, message) : un échec réseau laisse un doute sur le résultat. */
  commits?: boolean;
}

/** Les identifiants TikTok dépassent la précision des nombres JavaScript : on garde leurs chiffres exacts, en texte. */
const parse = (text: string) => JSON.parse(text, ((_key: string, value: unknown, context: { source: string }) =>
  typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) ? context.source : value) as (key: string, value: unknown) => unknown);

/** Appel JSON commun à Meta et TikTok. Les messages d'erreur ne contiennent jamais l'URL (elle peut porter un secret). */
export async function call<T = any>(network: string, url: string, options: CallOptions = {}): Promise<T> {
  const target = new URL(url);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) target.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.json !== undefined) headers['content-type'] = 'application/json; charset=UTF-8';
  // Écrit à la main : fetch ajouterait « ;charset=UTF-8 », que TikTok refuse sur ses jetons.
  if (options.form) headers['content-type'] = 'application/x-www-form-urlencoded';

  const doubt = (what: string) => new UncertainError(`${network} ${what} : l'envoi est peut-être passé. Vérifie sur le réseau avant de réessayer.`);
  let response: Response;
  let body: any;
  try {
    response = await fetch(target, {
      method: options.method ?? (options.json !== undefined || options.form ? 'POST' : 'GET'),
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.form ? new URLSearchParams(options.form).toString() : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    body = await response.text().then(parse).catch(() => null);
  } catch {
    if (options.commits) throw doubt("n'a pas répondu");
    throw new UnavailableError(`${network} est injoignable pour le moment.`, 502);
  }

  if (response.ok && body === null) {
    if (options.commits) throw doubt('a envoyé une réponse illisible');
    throw new UnavailableError(`${network} a envoyé une réponse illisible.`, 502);
  }
  const error = body?.error;
  const code = typeof error === 'object' ? error?.code : error;
  if (response.ok && (!error || code === 'ok')) return body as T;
  if (options.commits && response.status >= 500) throw doubt(`a renvoyé une erreur ${response.status}`);
  const detail = error?.error_user_msg || error?.message || body?.error_description || body?.error_message || `erreur ${response.status}`;
  const text = `${network} : ${detail}${code ? ` (code ${code})` : ''}`;
  if (code === 190 || code === 'access_token_invalid') throw new AuthExpiredError(`${text}. Reconnecte le compte.`);
  if (response.status >= 500 || response.status === 429) throw new UnavailableError(text, 502);
  throw new UserError(text, 502);
}
