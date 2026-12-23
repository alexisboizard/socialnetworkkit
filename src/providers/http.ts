import { AuthExpiredError, UncertainError, UserError } from '../errors.ts';

interface CallOptions {
  method?: 'GET' | 'POST';
  query?: Record<string, string | number | undefined>;
  json?: unknown;
  form?: Record<string, string>;
  token?: string;
  /** Appel qui rend le contenu public : un échec réseau laisse un doute sur le résultat. */
  commits?: boolean;
}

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

  let response: Response;
  let body: any;
  try {
    response = await fetch(target, {
      method: options.method ?? (options.json !== undefined || options.form ? 'POST' : 'GET'),
      headers,
      body: options.json !== undefined ? JSON.stringify(options.json) : options.form ? new URLSearchParams(options.form).toString() : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    body = await response.json().catch(() => null);
  } catch {
    if (options.commits) throw new UncertainError(`${network} n'a pas répondu : la publication est peut-être partie. Vérifie sur le réseau avant de réessayer.`);
    throw new UserError(`${network} est injoignable pour le moment.`, 502);
  }

  const error = body?.error;
  const code = typeof error === 'object' ? error?.code : error;
  if (response.ok && (!error || code === 'ok')) return body as T;
  if (options.commits && response.status >= 500) {
    throw new UncertainError(`${network} a renvoyé une erreur ${response.status} : la publication est peut-être partie. Vérifie sur le réseau avant de réessayer.`);
  }
  const detail = error?.error_user_msg || error?.message || body?.error_description || body?.error_message || `erreur ${response.status}`;
  const text = `${network} : ${detail}${code ? ` (code ${code})` : ''}`;
  if (code === 190 || code === 'access_token_invalid') throw new AuthExpiredError(`${text}. Reconnecte le compte.`);
  throw new UserError(text, 502);
}
