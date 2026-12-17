import crypto from 'crypto';
import path from 'path';
import { promises as fsPromises } from 'fs';
import sharp, { OverlayOptions } from 'sharp';
import { config, isVideoFile, normalizeRotation } from './config';
import {
    getAnniversaryPhotos,
    getFavoritePhotosSample,
    getPhotosInDateRange,
    getPhotosInDirectory,
    getRandomPhoto,
    selectSmartPhoto
} from './db';
import {
    cleanupLruDir,
    ensureMediaCacheDirs,
    ensureOptimizedVideo,
    probeVideoMetadata
} from './media';
import { safeReadFile, safeStat } from './nas';
import { MemoryPayload, MontageHeroVideo, MontageTheme, PhotoRecord, RotationDegrees } from './types';

export interface BentoSlot {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface BentoTemplate {
    id: string;
    heroOrientation: 'portrait' | 'landscape';
    tileCount: number;
    slots: BentoSlot[];
}

export interface DecodedTileInput {
    record: PhotoRecord;
    buffer: Buffer;
    width: number;
    height: number;
    aspect: number;
}

export interface MontageCluster {
    theme: MontageTheme;
    title: string;
    subtitle?: string;
    photos: PhotoRecord[];
    heroVideo?: PhotoRecord;
}

const GUTTER_PX = 6;
const CORNER_RADIUS_PX = 8;
const CANVAS_BG = { r: 8, g: 8, b: 8, alpha: 1 };

const THEME_ROTATION: MontageTheme[] = ['on_this_day', 'same_day', 'album', 'favorites'];
let themeCursor = 0;
const recentTemplateIds: string[] = [];
const RECENT_TEMPLATE_HISTORY = 4;

// Folders that are generic phone/camera dumps rather than meaningful named albums
const GENERIC_FOLDER_PATTERN =
    /^(mobilebackup|downloads?|whatsapp.*|dcim|camera.*|screenshots?|pictures|photos?|iphone|android|backup|exports?|temp|tmp|misc|others?|unsorted|new folder|nova pasta|sem nome|unnamed|adriana phone|adriana mac|carlos phone|_photoframe_.*|\d{4}|\d{1,2}|\d{4}[-_.\s]\d{1,2}|(\d{1,2}\s+)?(jan|fev|feb|mar|abr|apr|mai|may|jun|jul|ago|aug|set|sep|out|oct|nov|dez|dec)[a-z]*(\s+\d{2,4})?)$/i;

function mirrorTemplateX(tpl: BentoTemplate, W: number): BentoTemplate {
    return {
        ...tpl,
        id: `${tpl.id}_mx`,
        slots: tpl.slots.map(s => ({
            left: W - s.left - s.width,
            top: s.top,
            width: s.width,
            height: s.height
        }))
    };
}

function mirrorTemplateY(tpl: BentoTemplate, H: number): BentoTemplate {
    return {
        ...tpl,
        id: `${tpl.id}_my`,
        slots: tpl.slots.map(s => ({
            left: s.left,
            top: H - s.top - s.height,
            width: s.width,
            height: s.height
        }))
    };
}

/**
 * Generates 20 distinct, pixel-aligned asymmetric Bento templates for any display size
 * (default 1280x800) with uniform 6px gutters and edge-to-edge outer framing.
 */
export function buildBentoTemplates(
    W = config.screenWidth,
    H = config.screenHeight,
    G = GUTTER_PX
): BentoTemplate[] {
    // 1. Portrait Side Hero + 4 tiles (5 total)
    const p5LeftW = Math.round((W - G) * 0.42);
    const p5RightX = p5LeftW + G;
    const p5RightW = W - p5RightX;
    const p5TopH = Math.round((H - G) * 0.52);
    const p5BotY = p5TopH + G;
    const p5BotH = H - p5BotY;
    const p5TopLeftW = Math.round((p5RightW - G) * 0.58);
    const p5TopRightX = p5RightX + p5TopLeftW + G;
    const p5TopRightW = W - p5TopRightX;
    const p5BotLeftW = Math.round((p5RightW - G) * 0.44);
    const p5BotRightX = p5RightX + p5BotLeftW + G;
    const p5BotRightW = W - p5BotRightX;

    const portraitSide5: BentoTemplate = {
        id: 'portrait_side_5',
        heroOrientation: 'portrait',
        tileCount: 5,
        slots: [
            { left: 0, top: 0, width: p5LeftW, height: H },
            { left: p5RightX, top: 0, width: p5TopLeftW, height: p5TopH },
            { left: p5TopRightX, top: 0, width: p5TopRightW, height: p5TopH },
            { left: p5RightX, top: p5BotY, width: p5BotLeftW, height: p5BotH },
            { left: p5BotRightX, top: p5BotY, width: p5BotRightW, height: p5BotH }
        ]
    };

    // 2. Portrait Center Triptych Hero + 4 tiles (5 total)
    const pc5LeftW = Math.round((W - 2 * G) * 0.29);
    const pc5HeroX = pc5LeftW + G;
    const pc5HeroW = Math.round((W - 2 * G) * 0.39);
    const pc5RightX = pc5HeroX + pc5HeroW + G;
    const pc5RightW = W - pc5RightX;
    const pc5LeftTopH = Math.round((H - G) * 0.58);
    const pc5LeftBotY = pc5LeftTopH + G;
    const pc5LeftBotH = H - pc5LeftBotY;
    const pc5RightTopH = Math.round((H - G) * 0.41);
    const pc5RightBotY = pc5RightTopH + G;
    const pc5RightBotH = H - pc5RightBotY;

    const portraitCenter5: BentoTemplate = {
        id: 'portrait_center_5',
        heroOrientation: 'portrait',
        tileCount: 5,
        slots: [
            { left: pc5HeroX, top: 0, width: pc5HeroW, height: H },
            { left: 0, top: 0, width: pc5LeftW, height: pc5LeftTopH },
            { left: 0, top: pc5LeftBotY, width: pc5LeftW, height: pc5LeftBotH },
            { left: pc5RightX, top: 0, width: pc5RightW, height: pc5RightTopH },
            { left: pc5RightX, top: pc5RightBotY, width: pc5RightW, height: pc5RightBotH }
        ]
    };

    // 3. Portrait Side Hero + 5 tiles (6 total)
    const p6LeftW = Math.round((W - G) * 0.40);
    const p6RightX = p6LeftW + G;
    const p6RightW = W - p6RightX;
    const p6TopH = Math.round((H - G) * 0.54);
    const p6BotY = p6TopH + G;
    const p6BotH = H - p6BotY;
    const p6TopLeftW = Math.round((p6RightW - G) * 0.56);
    const p6TopRightX = p6RightX + p6TopLeftW + G;
    const p6TopRightW = W - p6TopRightX;
    const p6BotCol1W = Math.floor((p6RightW - 2 * G) / 3);
    const p6BotCol2W = p6BotCol1W;
    const p6BotCol3W = p6RightW - 2 * G - p6BotCol1W - p6BotCol2W;

    const portraitSide6: BentoTemplate = {
        id: 'portrait_side_6',
        heroOrientation: 'portrait',
        tileCount: 6,
        slots: [
            { left: 0, top: 0, width: p6LeftW, height: H },
            { left: p6RightX, top: 0, width: p6TopLeftW, height: p6TopH },
            { left: p6TopRightX, top: 0, width: p6TopRightW, height: p6TopH },
            { left: p6RightX, top: p6BotY, width: p6BotCol1W, height: p6BotH },
            { left: p6RightX + p6BotCol1W + G, top: p6BotY, width: p6BotCol2W, height: p6BotH },
            { left: p6RightX + p6BotCol1W + p6BotCol2W + 2 * G, top: p6BotY, width: p6BotCol3W, height: p6BotH }
        ]
    };

    // 4. Portrait Center Triptych Hero + 5 tiles (6 total: 2-stack left, hero center, 3-stack right)
    const pc6LeftW = Math.round((W - 2 * G) * 0.31);
    const pc6HeroX = pc6LeftW + G;
    const pc6HeroW = Math.round((W - 2 * G) * 0.38);
    const pc6RightX = pc6HeroX + pc6HeroW + G;
    const pc6RightW = W - pc6RightX;
    const pc6LeftTopH = Math.round((H - G) * 0.55);
    const pc6LeftBotY = pc6LeftTopH + G;
    const pc6LeftBotH = H - pc6LeftBotY;
    const pc6R1H = Math.floor((H - 2 * G) / 3);
    const pc6R2H = pc6R1H;
    const pc6R3H = H - 2 * G - pc6R1H - pc6R2H;

    const portraitCenter6: BentoTemplate = {
        id: 'portrait_center_6',
        heroOrientation: 'portrait',
        tileCount: 6,
        slots: [
            { left: pc6HeroX, top: 0, width: pc6HeroW, height: H },
            { left: 0, top: 0, width: pc6LeftW, height: pc6LeftTopH },
            { left: 0, top: pc6LeftBotY, width: pc6LeftW, height: pc6LeftBotH },
            { left: pc6RightX, top: 0, width: pc6RightW, height: pc6R1H },
            { left: pc6RightX, top: pc6R1H + G, width: pc6RightW, height: pc6R2H },
            { left: pc6RightX, top: pc6R1H + pc6R2H + 2 * G, width: pc6RightW, height: pc6R3H }
        ]
    };

    // 5. Landscape Corner Hero + 4 tiles (5 total)
    const l5LeftW = Math.round((W - G) * 0.62);
    const l5RightX = l5LeftW + G;
    const l5RightW = W - l5RightX;
    const l5HeroH = Math.round((H - G) * 0.62);
    const l5BotY = l5HeroH + G;
    const l5BotH = H - l5BotY;
    const l5BotLeftW = Math.floor((l5LeftW - G) / 2);
    const l5BotRightW = l5LeftW - G - l5BotLeftW;
    const l5RightTopH = Math.round((H - G) * 0.44);
    const l5RightBotY = l5RightTopH + G;
    const l5RightBotH = H - l5RightBotY;

    const landscapeCorner5: BentoTemplate = {
        id: 'landscape_corner_5',
        heroOrientation: 'landscape',
        tileCount: 5,
        slots: [
            { left: 0, top: 0, width: l5LeftW, height: l5HeroH },
            { left: 0, top: l5BotY, width: l5BotLeftW, height: l5BotH },
            { left: l5BotLeftW + G, top: l5BotY, width: l5BotRightW, height: l5BotH },
            { left: l5RightX, top: 0, width: l5RightW, height: l5RightTopH },
            { left: l5RightX, top: l5RightBotY, width: l5RightW, height: l5RightBotH }
        ]
    };

    // 6. Landscape Cinema Strip Hero + 4 tiles (5 total: top wide hero + portrait accent, bottom 3 staggered)
    const lc5TopH = Math.round((H - G) * 0.58);
    const lc5BotY = lc5TopH + G;
    const lc5BotH = H - lc5BotY;
    const lc5HeroW = Math.round((W - G) * 0.67);
    const lc5TopRightX = lc5HeroW + G;
    const lc5TopRightW = W - lc5TopRightX;
    const lc5B1W = Math.round((W - 2 * G) * 0.30);
    const lc5B2W = Math.round((W - 2 * G) * 0.39);
    const lc5B3W = W - 2 * G - lc5B1W - lc5B2W;

    const landscapeCinema5: BentoTemplate = {
        id: 'landscape_cinema_5',
        heroOrientation: 'landscape',
        tileCount: 5,
        slots: [
            { left: 0, top: 0, width: lc5HeroW, height: lc5TopH },
            { left: lc5TopRightX, top: 0, width: lc5TopRightW, height: lc5TopH },
            { left: 0, top: lc5BotY, width: lc5B1W, height: lc5BotH },
            { left: lc5B1W + G, top: lc5BotY, width: lc5B2W, height: lc5BotH },
            { left: lc5B1W + lc5B2W + 2 * G, top: lc5BotY, width: lc5B3W, height: lc5BotH }
        ]
    };

    // 7. Landscape Corner Hero + 5 tiles (6 total)
    const l6LeftW = Math.round((W - G) * 0.60);
    const l6RightX = l6LeftW + G;
    const l6RightW = W - l6RightX;
    const l6HeroH = Math.round((H - G) * 0.60);
    const l6BotY = l6HeroH + G;
    const l6BotH = H - l6BotY;
    const l6BotLeftW = Math.floor((l6LeftW - G) / 2);
    const l6BotRightW = l6LeftW - G - l6BotLeftW;
    const l6RightTopH = Math.round((H - G) * 0.46);
    const l6RightBotY = l6RightTopH + G;
    const l6RightBotH = H - l6RightBotY;
    const l6RightBotLeftW = Math.floor((l6RightW - G) / 2);
    const l6RightBotRightW = l6RightW - G - l6RightBotLeftW;

    const landscapeCorner6: BentoTemplate = {
        id: 'landscape_corner_6',
        heroOrientation: 'landscape',
        tileCount: 6,
        slots: [
            { left: 0, top: 0, width: l6LeftW, height: l6HeroH },
            { left: 0, top: l6BotY, width: l6BotLeftW, height: l6BotH },
            { left: l6BotLeftW + G, top: l6BotY, width: l6BotRightW, height: l6BotH },
            { left: l6RightX, top: 0, width: l6RightW, height: l6RightTopH },
            { left: l6RightX, top: l6RightBotY, width: l6RightBotLeftW, height: l6RightBotH },
            { left: l6RightX + l6RightBotLeftW + G, top: l6RightBotY, width: l6RightBotRightW, height: l6RightBotH }
        ]
    };

    // 8. Landscape Cinema Strip Hero + 5 tiles (6 total: top hero + 2 stacked right, bottom 3 staggered)
    const lc6TopH = Math.round((H - G) * 0.57);
    const lc6BotY = lc6TopH + G;
    const lc6BotH = H - lc6BotY;
    const lc6HeroW = Math.round((W - G) * 0.62);
    const lc6TopRightX = lc6HeroW + G;
    const lc6TopRightW = W - lc6TopRightX;
    const lc6TopRightTopH = Math.floor((lc6TopH - G) / 2);
    const lc6TopRightBotH = lc6TopH - G - lc6TopRightTopH;
    const lc6B1W = Math.round((W - 2 * G) * 0.36);
    const lc6B2W = Math.round((W - 2 * G) * 0.28);
    const lc6B3W = W - 2 * G - lc6B1W - lc6B2W;

    const landscapeCinema6: BentoTemplate = {
        id: 'landscape_cinema_6',
        heroOrientation: 'landscape',
        tileCount: 6,
        slots: [
            { left: 0, top: 0, width: lc6HeroW, height: lc6TopH },
            { left: lc6TopRightX, top: 0, width: lc6TopRightW, height: lc6TopRightTopH },
            { left: lc6TopRightX, top: lc6TopRightTopH + G, width: lc6TopRightW, height: lc6TopRightBotH },
            { left: 0, top: lc6BotY, width: lc6B1W, height: lc6BotH },
            { left: lc6B1W + G, top: lc6BotY, width: lc6B2W, height: lc6BotH },
            { left: lc6B1W + lc6B2W + 2 * G, top: lc6BotY, width: lc6B3W, height: lc6BotH }
        ]
    };

    return [
        // Portrait 5-tile (4 shapes)
        portraitSide5,
        mirrorTemplateX(portraitSide5, W),
        portraitCenter5,
        mirrorTemplateY(portraitCenter5, H),
        // Portrait 6-tile (4 shapes)
        portraitSide6,
        mirrorTemplateX(portraitSide6, W),
        portraitCenter6,
        mirrorTemplateX(portraitCenter6, W),
        // Landscape 5-tile (6 shapes)
        landscapeCorner5,
        mirrorTemplateX(landscapeCorner5, W),
        mirrorTemplateY(landscapeCorner5, H),
        landscapeCinema5,
        mirrorTemplateX(landscapeCinema5, W),
        mirrorTemplateY(landscapeCinema5, H),
        // Landscape 6-tile (6 shapes)
        landscapeCorner6,
        mirrorTemplateX(landscapeCorner6, W),
        mirrorTemplateY(landscapeCorner6, H),
        landscapeCinema6,
        mirrorTemplateX(landscapeCinema6, W),
        mirrorTemplateY(landscapeCinema6, H)
    ];
}

export function selectBentoTemplate(
    tileCount: number,
    heroOrientation: 'portrait' | 'landscape',
    W = config.screenWidth,
    H = config.screenHeight
): BentoTemplate {
    const templates = buildBentoTemplates(W, H);
    const targetCount = tileCount >= 6 ? 6 : 5;
    const pool = templates.filter(
        t => t.tileCount === targetCount && t.heroOrientation === heroOrientation
    );
    if (pool.length === 0) return templates[0];

    // Avoid repeating any of the last several template shapes
    const fresh = pool.filter(t => !recentTemplateIds.includes(t.id));
    const candidates = fresh.length > 0 ? fresh : pool;
    const chosen = candidates[Math.floor(Math.random() * candidates.length)];

    recentTemplateIds.push(chosen.id);
    if (recentTemplateIds.length > RECENT_TEMPLATE_HISTORY) {
        recentTemplateIds.shift();
    }
    return chosen;
}

/**
 * Optimal monotonic orientation matching: pairs narrowest photos with tallest slots
 * and widest photos with widest slots to minimize cropping distortion.
 */
export function matchPhotosToSlots<T extends { aspect: number }>(
    photos: T[],
    slots: BentoSlot[]
): Array<{ slot: BentoSlot; photo: T }> {
    const sortedSlots = [...slots].sort((a, b) => a.width / a.height - b.width / b.height);
    const sortedPhotos = [...photos].sort((a, b) => a.aspect - b.aspect);
    const pairs: Array<{ slot: BentoSlot; photo: T }> = [];
    const count = Math.min(sortedSlots.length, sortedPhotos.length);
    for (let i = 0; i < count; i++) {
        pairs.push({ slot: sortedSlots[i], photo: sortedPhotos[i] });
    }
    return pairs;
}

function getEffectiveDimensions(
    metaWidth: number,
    metaHeight: number,
    exifOrientation: number | undefined,
    manualRotation: RotationDegrees
): { width: number; height: number } {
    const exifSwaps = exifOrientation !== undefined && exifOrientation >= 5 && exifOrientation <= 8;
    const rotSwaps = manualRotation === 90 || manualRotation === 270;
    const totalSwaps = exifSwaps !== rotSwaps;
    return totalSwaps
        ? { width: metaHeight, height: metaWidth }
        : { width: metaWidth, height: metaHeight };
}

function isNamedAlbumDir(dirPath: string): boolean {
    if (!dirPath) return false;
    const base = path.basename(dirPath).trim();
    if (!base || base.length < 3) return false;
    if (GENERIC_FOLDER_PATTERN.test(base)) return false;
    if (dirPath.includes(config.defaultsFolder) || dirPath.includes(config.omittedFolder) || dirPath.includes(config.duplicatesFolder)) {
        return false;
    }
    return true;
}

function formatAlbumLabel(dirPath: string, items: PhotoRecord[]): string {
    const rawName = path.basename(dirPath)
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const years = items
        .map(i => new Date(i.created).getUTCFullYear())
        .filter(y => Number.isFinite(y) && y > 1980 && y < 2100);

    const uniqueYears = Array.from(new Set(years)).sort((a, b) => a - b);
    const yearSuffix =
        uniqueYears.length === 1
            ? ` · ${uniqueYears[0]}`
            : uniqueYears.length > 1
                ? ` · ${uniqueYears[0]}–${uniqueYears[uniqueYears.length - 1]}`
                : '';

    return `${rawName.toUpperCase()}${yearSuffix}`;
}

function formatMonthYear(date: Date): string {
    return date
        .toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
        .toUpperCase();
}

function formatDayDate(date: Date): string {
    return date
        .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
        .toUpperCase();
}

/**
 * Filters raw DB candidates to readable NAS files, deduplicated by path & content hash,
 * enforcing at most 1 eligible video + up to targetPhotos static images.
 */
async function validateClusterCandidates(
    candidates: PhotoRecord[],
    targetTotal = 6,
    allowVideo = true
): Promise<{ photos: PhotoRecord[]; heroVideo?: PhotoRecord }> {
    const photos: PhotoRecord[] = [];
    let heroVideo: PhotoRecord | undefined;
    const seenPaths = new Set<string>();
    const seenHashes = new Set<string>();

    for (const item of candidates) {
        if (photos.length + (heroVideo ? 1 : 0) >= targetTotal) break;
        if (seenPaths.has(item.path)) continue;
        if (item.hash && seenHashes.has(item.hash)) continue;

        const isVid = item.mediaType === 'video' || isVideoFile(item.path);
        if (isVid && (!allowVideo || heroVideo)) continue;

        const stat = await safeStat(item.path, 2500);
        if (!stat || stat.size <= 0) continue;

        const maxSize = isVid ? config.maxVideoSizeBytes : config.maxImageSizeBytes;
        if (stat.size > maxSize) continue;

        seenPaths.add(item.path);
        if (item.hash) seenHashes.add(item.hash);

        if (isVid) {
            heroVideo = item;
        } else {
            photos.push(item);
        }
    }

    return { photos, heroVideo };
}

function pickTargetTileCount(): 5 | 6 {
    return Math.random() < 0.45 ? 5 : 6;
}

async function buildOnThisDayCluster(referenceDate = new Date()): Promise<MontageCluster | null> {
    const raw = getAnniversaryPhotos(referenceDate, 10, 90);
    if (raw.length < 5) return null;

    // Prefer 1 item per distinct year so the montage spans multiple years
    const byYear = new Map<number, PhotoRecord[]>();
    for (const item of raw) {
        const y = new Date(item.created).getUTCFullYear();
        if (!Number.isFinite(y) || y <= 1980) continue;
        if (!byYear.has(y)) byYear.set(y, []);
        byYear.get(y)!.push(item);
    }

    const interleaved: PhotoRecord[] = [];
    const years = Array.from(byYear.keys()).sort(() => Math.random() - 0.5);
    let round = 0;
    while (interleaved.length < 24) {
        let addedAny = false;
        for (const y of years) {
            const list = byYear.get(y)!;
            if (round < list.length) {
                interleaved.push(list[round]);
                addedAny = true;
            }
        }
        if (!addedAny) break;
        round++;
    }

    const { photos, heroVideo } = await validateClusterCandidates(interleaved, pickTargetTileCount(), true);
    const total = photos.length + (heroVideo ? 1 : 0);
    if (total < 5 || photos.length < 4) return null;

    const allItems = heroVideo ? [heroVideo, ...photos] : photos;
    const itemYears = allItems
        .map(i => new Date(i.created).getUTCFullYear())
        .filter(y => Number.isFinite(y) && y > 1980)
        .sort((a, b) => a - b);

    const monthName = referenceDate.toLocaleDateString('en-US', { month: 'long' }).toUpperCase();
    const yearSpan =
        itemYears.length > 1 && itemYears[0] !== itemYears[itemYears.length - 1]
            ? `${itemYears[0]}–${itemYears[itemYears.length - 1]}`
            : itemYears[0]
                ? String(itemYears[0])
                : '';

    const title = yearSpan
        ? `${monthName} THROUGH THE YEARS · ${yearSpan}`
        : `${monthName} THROUGH THE YEARS`;

    return { theme: 'on_this_day', title, photos, heroVideo };
}

async function buildSameDayCluster(): Promise<MontageCluster | null> {
    for (let attempt = 0; attempt < 6; attempt++) {
        const seed = attempt < 3 ? selectSmartPhoto() : getRandomPhoto();
        if (!seed) return null;

        const seedTime = new Date(seed.created).getTime();
        if (isNaN(seedTime)) continue;

        const windowMs = 36 * 60 * 60 * 1000; // ±36h captures a single day or weekend outing
        const startIso = new Date(seedTime - windowMs).toISOString();
        const endIso = new Date(seedTime + windowMs).toISOString();

        const siblings = getPhotosInDateRange(startIso, endIso, 40);
        if (siblings.length < 5) continue;

        const ordered = [seed, ...siblings.filter(s => s.path !== seed.path)];
        const { photos, heroVideo } = await validateClusterCandidates(ordered, pickTargetTileCount(), true);
        const total = photos.length + (heroVideo ? 1 : 0);
        if (total < 5 || photos.length < 4) continue;

        const seedDate = new Date(seedTime);
        const sameCalendarDay = (heroVideo ? [heroVideo, ...photos] : photos).every(item => {
            const d = new Date(item.created);
            return (
                d.getUTCFullYear() === seedDate.getUTCFullYear() &&
                d.getUTCMonth() === seedDate.getUTCMonth() &&
                d.getUTCDate() === seedDate.getUTCDate()
            );
        });

        const title = sameCalendarDay
            ? `A DAY TO REMEMBER · ${formatDayDate(seedDate)}`
            : `MEMORIES FROM ${formatMonthYear(seedDate)}`;

        return { theme: 'same_day', title, photos, heroVideo };
    }

    return null;
}

async function buildAlbumCluster(): Promise<MontageCluster | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
        const seed = attempt < 4 ? selectSmartPhoto() : getRandomPhoto();
        if (!seed) return null;

        const dir = path.dirname(seed.path);
        if (!isNamedAlbumDir(dir)) continue;

        const siblings = getPhotosInDirectory(dir, 50);
        if (siblings.length < 5) continue;

        const { photos, heroVideo } = await validateClusterCandidates(siblings, pickTargetTileCount(), true);
        const total = photos.length + (heroVideo ? 1 : 0);
        if (total < 5 || photos.length < 4) continue;

        const allItems = heroVideo ? [heroVideo, ...photos] : photos;
        const title = formatAlbumLabel(dir, allItems);
        return { theme: 'album', title, photos, heroVideo };
    }

    return null;
}

async function buildFavoritesCluster(): Promise<MontageCluster | null> {
    const favs = getFavoritePhotosSample(30);
    if (favs.length < 5) return null;

    const { photos, heroVideo } = await validateClusterCandidates(favs, pickTargetTileCount(), true);
    const total = photos.length + (heroVideo ? 1 : 0);
    if (total < 5 || photos.length < 4) return null;

    return {
        theme: 'favorites',
        title: 'FAVORITE MOMENTS',
        photos,
        heroVideo
    };
}

/**
 * Selects a curated montage cluster by rotating through themes with graceful fallback.
 */
export async function selectCuratedCluster(preferredTheme?: MontageTheme): Promise<MontageCluster | null> {
    const startIdx = preferredTheme
        ? Math.max(0, THEME_ROTATION.indexOf(preferredTheme))
        : themeCursor % THEME_ROTATION.length;

    for (let offset = 0; offset < THEME_ROTATION.length; offset++) {
        const theme = THEME_ROTATION[(startIdx + offset) % THEME_ROTATION.length];
        let cluster: MontageCluster | null = null;

        try {
            if (theme === 'on_this_day') cluster = await buildOnThisDayCluster();
            else if (theme === 'same_day') cluster = await buildSameDayCluster();
            else if (theme === 'album') cluster = await buildAlbumCluster();
            else if (theme === 'favorites') cluster = await buildFavoritesCluster();
        } catch (err: any) {
            console.warn(`⚠️ Montage cluster (${theme}) failed:`, err?.message || err);
        }

        if (cluster) {
            themeCursor = (startIdx + offset + 1) % THEME_ROTATION.length;
            return cluster;
        }
    }

    return null;
}

/**
 * Renders a single 1280x800 WebP Bento montage from decoded photo inputs.
 * When `heroVideoSlotActive` is true, slot[0] is left dark for the frontend `<video>` cutout overlay.
 */
export async function renderMontageBuffer(
    decodedPhotos: DecodedTileInput[],
    options: {
        heroVideoOrientation?: 'portrait' | 'landscape';
        screenWidth?: number;
        screenHeight?: number;
    } = {}
): Promise<{
    webpBuffer: Buffer;
    template: BentoTemplate;
    heroSlot: BentoSlot;
}> {
    const W = options.screenWidth ?? config.screenWidth;
    const H = options.screenHeight ?? config.screenHeight;
    const hasHeroVideo = Boolean(options.heroVideoOrientation);

    const totalTiles = decodedPhotos.length + (hasHeroVideo ? 1 : 0);
    if (totalTiles < 5) {
        throw new Error(`Not enough photos for montage (${totalTiles} tiles)`);
    }

    let heroOrientation: 'portrait' | 'landscape';
    let heroPhoto: DecodedTileInput | null = null;
    let remainingPhotos: DecodedTileInput[] = [];

    if (hasHeroVideo) {
        heroOrientation = options.heroVideoOrientation!;
        remainingPhotos = decodedPhotos.slice(0, totalTiles >= 6 ? 5 : 4);
    } else {
        // Choose hero orientation naturally from available portraits/landscapes so both families rotate
        const portraits = decodedPhotos.filter(p => p.aspect < 0.95);
        const landscapes = decodedPhotos.filter(p => p.aspect >= 0.95);
        if (portraits.length > 0 && landscapes.length > 0) {
            heroOrientation = Math.random() < portraits.length / decodedPhotos.length ? 'portrait' : 'landscape';
        } else {
            heroOrientation = portraits.length > 0 ? 'portrait' : 'landscape';
        }

        const pool = heroOrientation === 'portrait' ? portraits : landscapes;
        const heroCandidate = pool.length > 0
            ? pool[Math.floor(Math.random() * pool.length)]
            : decodedPhotos[0];
        const heroIdx = decodedPhotos.indexOf(heroCandidate);
        heroPhoto = decodedPhotos[heroIdx];
        remainingPhotos = decodedPhotos.filter((_, i) => i !== heroIdx).slice(0, totalTiles >= 6 ? 5 : 4);
    }

    const template = selectBentoTemplate(totalTiles, heroOrientation, W, H);
    const heroSlot = template.slots[0];
    const supportingSlots = template.slots.slice(1);

    const assignments: Array<{ slot: BentoSlot; photo: DecodedTileInput }> = [];
    if (heroPhoto) {
        assignments.push({ slot: heroSlot, photo: heroPhoto });
    }
    assignments.push(...matchPhotosToSlots(remainingPhotos, supportingSlots));

    const compositeInputs: OverlayOptions[] = [];

    // Process tiles sequentially to keep Pi 4 peak RAM bounded
    for (const { slot, photo } of assignments) {
        const rot = normalizeRotation(photo.record.rotation);
        const pipeline = sharp(photo.buffer, { failOn: 'none' }).autoOrient();
        if (rot !== 0) {
            pipeline.rotate(rot);
        }

        const { data: tileRaw, info: tileInfo } = await pipeline
            .resize(slot.width, slot.height, {
                fit: 'cover',
                position: sharp.strategy.attention
            })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });

        const roundedMask = Buffer.from(
            `<svg width="${slot.width}" height="${slot.height}">` +
            `<rect x="0" y="0" width="${slot.width}" height="${slot.height}" rx="${CORNER_RADIUS_PX}" ry="${CORNER_RADIUS_PX}" fill="#fff"/>` +
            `</svg>`
        );

        const { data: maskedRaw, info: maskedInfo } = await sharp(tileRaw, {
            raw: { width: tileInfo.width, height: tileInfo.height, channels: tileInfo.channels }
        })
            .composite([{ input: roundedMask, blend: 'dest-in' }])
            .raw()
            .toBuffer({ resolveWithObject: true });

        compositeInputs.push({
            input: maskedRaw,
            raw: { width: maskedInfo.width, height: maskedInfo.height, channels: maskedInfo.channels },
            left: slot.left,
            top: slot.top
        });
    }

    const webpBuffer = await sharp({
        create: {
            width: W,
            height: H,
            channels: 4,
            background: CANVAS_BG
        }
    })
        .composite(compositeInputs)
        .webp({ quality: 85 })
        .toBuffer();

    return { webpBuffer, template, heroSlot };
}

/**
 * Full end-to-end curated montage builder:
 * 1. Selects a themed cluster from SQLite (rotating themes)
 * 2. Reads & inspects 4-6 photos + optionally pre-transcodes 1 hero video
 * 3. Composites a single 1280x800 WebP into cache/montages/<id>.webp
 * 4. Returns a ready-to-serve MemoryPayload
 */
export async function buildCuratedMontagePayload(preferredTheme?: MontageTheme): Promise<MemoryPayload | null> {
    ensureMediaCacheDirs();

    const cluster = await selectCuratedCluster(preferredTheme);
    if (!cluster) return null;

    // Decode photo buffers & inspect effective dimensions
    const decodedPhotos: DecodedTileInput[] = [];
    for (const photo of cluster.photos) {
        try {
            const buffer = await safeReadFile(photo.path, 15000);
            const meta = await sharp(buffer, { failOn: 'none' }).metadata();
            if (!meta.width || !meta.height) continue;

            const eff = getEffectiveDimensions(meta.width, meta.height, meta.orientation, normalizeRotation(photo.rotation));
            decodedPhotos.push({
                record: photo,
                buffer,
                width: eff.width,
                height: eff.height,
                aspect: eff.width / eff.height
            });
        } catch (err: any) {
            console.warn(`⚠️ Montage skipped unreadable photo ${path.basename(photo.path)}:`, err?.message || err);
        }
    }

    // Optional hero video: probe orientation & pre-transcode in serial ffmpeg queue
    let heroVideo: PhotoRecord | undefined = cluster.heroVideo;
    let heroVideoOrientation: 'portrait' | 'landscape' | undefined;
    if (heroVideo) {
        try {
            const [probe] = await Promise.all([
                probeVideoMetadata(heroVideo.path),
                ensureOptimizedVideo(heroVideo.path)
            ]);
            const vw = probe.displayWidth || probe.width || 1280;
            const vh = probe.displayHeight || probe.height || 720;
            heroVideoOrientation = vh > vw ? 'portrait' : 'landscape';
        } catch (err: any) {
            console.warn(`⚠️ Montage hero video skipped (${path.basename(heroVideo.path)}):`, err?.message || err);
            heroVideo = undefined;
            heroVideoOrientation = undefined;
        }
    }

    const totalTiles = decodedPhotos.length + (heroVideo ? 1 : 0);
    if (totalTiles < 5 || decodedPhotos.length < 4) {
        return null;
    }

    const { webpBuffer, template, heroSlot } = await renderMontageBuffer(decodedPhotos, {
        heroVideoOrientation,
        screenWidth: config.screenWidth,
        screenHeight: config.screenHeight
    });

    // Stable content-addressed cache ID
    const hashInput = [
        'm1',
        template.id,
        cluster.theme,
        heroVideo?.path || '',
        ...decodedPhotos.map(p => `${p.record.path}:${p.record.rotation}`)
    ].join('|');
    const montageId = crypto.createHash('sha256').update(hashInput).digest('hex').substring(0, 24);
    const cachedPath = path.join(config.montageCacheDir, `${montageId}.webp`);
    const tempPath = path.join(config.montageCacheDir, `${montageId}.tmp.webp`);

    await fsPromises.writeFile(tempPath, webpBuffer);
    await fsPromises.rename(tempPath, cachedPath);

    cleanupLruDir(
        config.montageCacheDir,
        '.webp',
        config.montageCacheMaxFiles,
        config.montageCacheMaxSizeBytes,
        'Montage cache'
    ).catch(() => {});

    let montageHeroVideo: MontageHeroVideo | undefined;
    if (heroVideo) {
        montageHeroVideo = {
            mediaUrl: `/api/media?path=${encodeURIComponent(heroVideo.path)}`,
            rect: {
                leftPct: Number(((heroSlot.left / config.screenWidth) * 100).toFixed(4)),
                topPct: Number(((heroSlot.top / config.screenHeight) * 100).toFixed(4)),
                widthPct: Number(((heroSlot.width / config.screenWidth) * 100).toFixed(4)),
                heightPct: Number(((heroSlot.height / config.screenHeight) * 100).toFixed(4))
            },
            borderRadiusPx: CORNER_RADIUS_PX
        };
    }

    console.log(
        `🖼️ Built ${cluster.theme} montage (${template.id}, ${decodedPhotos.length} photos${heroVideo ? ' + 1 hero video' : ''}): "${cluster.title}" (${(webpBuffer.length / 1024).toFixed(0)} KB)`
    );

    const markerPath = `MONTAGE:${montageId}`;
    return {
        text: '',
        type: 'montage',
        author: null,
        date: '',
        imagePathEncoded: encodeURIComponent(markerPath),
        mediaUrl: `/api/montage/${montageId}`,
        isVideo: false,
        isFavorite: false,
        rotation: 0,
        isMontage: true,
        montageTheme: cluster.theme,
        montageTitle: cluster.title,
        montageHeroVideo,
        displayDurationMs: config.montageIntervalSeconds * 1000
    };
}
