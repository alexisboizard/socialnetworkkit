import { facebook } from './facebook.ts';
import { instagram } from './instagram.ts';
import { tiktok } from './tiktok.ts';
import type { PlatformName, Provider } from './types.ts';

export const providers: Record<PlatformName, Provider> = { instagram, facebook, tiktok };
export const isPlatform = (value: string): value is PlatformName => Object.hasOwn(providers, value);
