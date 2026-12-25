export type PlatformName = 'instagram' | 'facebook' | 'tiktok';

export interface Session { externalId: string; username: string; token: string }

export interface ConnectedAccount {
  externalId: string; username: string; avatarUrl?: string;
  accessToken: string; refreshToken?: string; expiresAt?: string;
}

export interface PublishMedia { type: 'image' | 'video'; url: string; path: string; mime: string; bytes: number }

export interface PostOptions {
  /** Instagram, Facebook : premier commentaire posté juste après la publication. */
  firstComment?: string;
  /** Instagram : publier en story (un seul média, sans légende). */
  instagramStory?: boolean;
  /** Instagram : musique ou son ajouté à un reel, volumes de 1 à 100. */
  instagramAudio?: { audioId: string; title?: string; audioVolume?: number; videoVolume?: number };
  /** TikTok : visibilité, à choisir parmi celles que TikTok autorise pour ce compte. */
  tiktokPrivacy?: 'PUBLIC_TO_EVERYONE' | 'MUTUAL_FOLLOW_FRIENDS' | 'FOLLOWER_OF_CREATOR' | 'SELF_ONLY';
  /** TikTok : déposer dans l'app comme brouillon à terminer à la main. */
  tiktokDraft?: boolean;
  /** TikTok : interactions permises. Absent vaut non : TikTok exige que la personne les active elle-même. */
  tiktokAllowComment?: boolean;
  tiktokAllowDuet?: boolean;
  tiktokAllowStitch?: boolean;
  /** TikTok et Instagram : contenu réalisé ou modifié de façon réaliste par IA. */
  aiGenerated?: boolean;
  /** TikTok : le post fait la promotion de sa propre marque. */
  tiktokOwnBrand?: boolean;
  /** TikTok : le post fait la promotion d'une autre marque (partenariat rémunéré). */
  tiktokPaidPartnership?: boolean;
}

/** Options reçues de l'extérieur : null efface un réglage, absent le laisse tel quel. */
export type PostOptionsInput = { [K in keyof PostOptions]?: PostOptions[K] | null };

export interface AudioTrack { audioId: string; title: string; artist: string | null; durationSeconds: number; previewUrl: string | null; adsEligible: boolean | null }

export interface PublishInput { content: string; media: PublishMedia[]; options: PostOptions }
export interface PublishResult { externalId?: string; url?: string; message?: string }

export interface RemotePost {
  externalId: string; caption: string; url?: string; publishedAt: string;
  views?: number; reach?: number; likes?: number; comments?: number; shares?: number; saves?: number;
}
export interface RemoteComment { externalId: string; author: string; own: boolean; answered: boolean; text: string; createdAt: string; hidden?: boolean }
export interface RemoteConversation {
  externalId: string; contactId: string; contactName: string; updatedAt: string;
  messages: { externalId: string; inbound: boolean; text: string; createdAt: string }[];
}

export interface Provider {
  label: string;
  configured(): boolean;
  authorizeUrl(state: string, redirectUri: string): string;
  exchange(code: string, redirectUri: string): Promise<ConnectedAccount[]>;
  /** Renouvelle le jeton ; absent quand le jeton n'expire pas. */
  refresh?(token: string, refreshToken: string | null): Promise<Pick<ConnectedAccount, 'accessToken' | 'refreshToken' | 'expiresAt'>>;
  /** Avance avec laquelle renouveler. */
  refreshBeforeMs?: number;
  /** Lève une UserError si ce contenu ne peut pas partir sur ce réseau. */
  validate(input: Pick<PublishInput, 'content' | 'options'> & { media: Pick<PublishMedia, 'type'>[] }): void;
  publish(session: Session, input: PublishInput): Promise<PublishResult>;
  followers(session: Session): Promise<number | undefined>;
  posts(session: Session): Promise<RemotePost[]>;
  /** Musiques ou sons à ajouter à une vidéo ; sans recherche, les tendances. */
  searchAudio?(session: Session, query: string | undefined, type: 'music' | 'original_sound'): Promise<AudioTrack[]>;
  comments?(session: Session, postId: string): Promise<RemoteComment[]>;
  replyToComment?(session: Session, commentId: string, text: string): Promise<string>;
  hideComment?(session: Session, commentId: string, hidden: boolean): Promise<void>;
  conversations?(session: Session): Promise<RemoteConversation[]>;
  sendMessage?(session: Session, contactId: string, text: string): Promise<string>;
}
