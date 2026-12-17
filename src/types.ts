export type RotationDegrees = 0 | 90 | 180 | 270;

export interface PhotoRecord {
    id?: number;
    path: string;
    created: string;
    mediaType: 'image' | 'video';
    hash?: string | null;
    isFavorite?: boolean;
    originalPath?: string | null;
    rotation: RotationDegrees;
}

export interface ScannedPhoto {
    path: string;
    created: string;
    mediaType: 'image' | 'video';
    hash?: string;
}

export interface QuoteEntry {
    content: string;
    type: 'quote';
    author: string;
}

export interface DbStats {
    totalPhotos: number;
    totalQuotes: number;
    indexedHashes: number;
    favoritesCount: number;
}

export type MontageTheme = 'same_day' | 'on_this_day' | 'album' | 'favorites';

export interface MontageHeroVideo {
    mediaUrl: string;
    rect: {
        leftPct: number;
        topPct: number;
        widthPct: number;
        heightPct: number;
    };
    borderRadiusPx: number;
}

export interface MemoryPayload {
    text: string;
    type: 'quote' | 'video' | 'montage';
    author: string | null;
    date: string;
    imagePathEncoded: string;
    mediaUrl: string;
    isVideo: boolean;
    isFavorite: boolean;
    rotation: RotationDegrees;
    isSystemAlert?: boolean;
    isMontage?: boolean;
    montageTheme?: MontageTheme;
    montageTitle?: string;
    montageSubtitle?: string;
    montageHeroVideo?: MontageHeroVideo;
    displayDurationMs?: number;
}

export interface SystemStatus extends DbStats {
    queueDepth: number;
    isIndexing: boolean;
    nasOnline: boolean;
    uptimeSeconds: number;
}
