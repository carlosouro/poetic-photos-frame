import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import sharp from 'sharp';

import {
    buildBentoTemplates,
    matchPhotosToSlots,
    renderMontageBuffer,
    selectBentoTemplate
} from '../dist/montage.js';

async function waitForServer(baseUrl, timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${baseUrl}/api/config`);
            if (res.ok) return;
        } catch {}
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('Test server failed to boot in time');
}

test('Bento templates are pixel-aligned inside 1280x800 with non-overlapping slots and rotate without immediate repeats', () => {
    const W = 1280;
    const H = 800;
    const templates = buildBentoTemplates(W, H);
    assert.equal(templates.length, 20);

    // Every template ID must be unique
    const ids = new Set(templates.map(t => t.id));
    assert.equal(ids.size, templates.length);

    for (const tpl of templates) {
        assert.equal(tpl.slots.length, tpl.tileCount);
        for (let i = 0; i < tpl.slots.length; i++) {
            const s = tpl.slots[i];
            assert.ok(s.width > 100 && s.height > 100, `${tpl.id} slot ${i} too small (${s.width}x${s.height})`);
            assert.ok(s.left >= 0 && s.top >= 0, `${tpl.id} slot ${i} negative origin`);
            assert.ok(s.left + s.width <= W, `${tpl.id} slot ${i} exceeds width`);
            assert.ok(s.top + s.height <= H, `${tpl.id} slot ${i} exceeds height`);

            // Verify zero overlap with other slots
            for (let j = i + 1; j < tpl.slots.length; j++) {
                const o = tpl.slots[j];
                const overlaps =
                    s.left < o.left + o.width &&
                    s.left + s.width > o.left &&
                    s.top < o.top + o.height &&
                    s.top + s.height > o.top;
                assert.equal(overlaps, false, `${tpl.id} slots ${i} and ${j} overlap`);
            }
        }
    }

    // Verify anti-repeat variety across consecutive selections
    const picks = [
        selectBentoTemplate(6, 'landscape', W, H).id,
        selectBentoTemplate(6, 'landscape', W, H).id,
        selectBentoTemplate(6, 'landscape', W, H).id,
        selectBentoTemplate(6, 'landscape', W, H).id
    ];
    assert.equal(new Set(picks).size, 4, `Expected 4 distinct consecutive landscape_6 templates, got: ${picks.join(', ')}`);
});

test('matchPhotosToSlots pairs portrait photos to tall slots and landscape photos to wide slots', () => {
    const slots = [
        { left: 0, top: 0, width: 600, height: 300 }, // wide (2.0)
        { left: 0, top: 0, width: 250, height: 450 }, // tall (0.55)
        { left: 0, top: 0, width: 400, height: 400 }  // square (1.0)
    ];
    const photos = [
        { id: 'land', aspect: 1.77 },
        { id: 'port', aspect: 0.66 },
        { id: 'sq', aspect: 1.0 }
    ];

    const matched = matchPhotosToSlots(photos, slots);
    assert.equal(matched.length, 3);
    assert.equal(matched[0].photo.id, 'port');
    assert.equal(matched[0].slot.width, 250);
    assert.equal(matched[1].photo.id, 'sq');
    assert.equal(matched[1].slot.width, 400);
    assert.equal(matched[2].photo.id, 'land');
    assert.equal(matched[2].slot.width, 600);
});

test('renderMontageBuffer renders 1280x800 WebP for both photo-only and hero-video cutout layouts', async () => {
    const colors = [
        { r: 220, g: 60, b: 60 },
        { r: 60, g: 200, b: 80 },
        { r: 60, g: 120, b: 230 },
        { r: 230, g: 180, b: 50 },
        { r: 190, g: 70, b: 210 },
        { r: 60, g: 210, b: 210 }
    ];

    const decoded = [];
    for (let i = 0; i < colors.length; i++) {
        const isPortrait = i % 2 === 0;
        const w = isPortrait ? 600 : 900;
        const h = isPortrait ? 900 : 600;
        const buffer = await sharp({
            create: { width: w, height: h, channels: 3, background: colors[i] }
        }).jpeg({ quality: 90 }).toBuffer();

        decoded.push({
            record: { path: `/fake/img_${i}.jpg`, created: '2024-07-01T12:00:00Z', mediaType: 'image', rotation: 0 },
            buffer,
            width: w,
            height: h,
            aspect: w / h
        });
    }

    // 1. Photo-only 6-tile montage
    const fullMontage = await renderMontageBuffer(decoded);
    const fullMeta = await sharp(fullMontage.webpBuffer).metadata();
    assert.equal(fullMeta.format, 'webp');
    assert.equal(fullMeta.width, 1280);
    assert.equal(fullMeta.height, 800);

    // Center of hero slot should be bright (not dark canvas background)
    const heroCx = Math.floor(fullMontage.heroSlot.left + fullMontage.heroSlot.width / 2);
    const heroCy = Math.floor(fullMontage.heroSlot.top + fullMontage.heroSlot.height / 2);
    const { data: heroPx } = await sharp(fullMontage.webpBuffer)
        .extract({ left: heroCx, top: heroCy, width: 1, height: 1 })
        .raw()
        .toBuffer({ resolveWithObject: true });
    assert.ok(heroPx[0] + heroPx[1] + heroPx[2] > 150, 'Expected rendered photo pixels inside hero slot');

    // 2. Hybrid hero-video cutout (5 photos + 1 landscape hero video slot left dark)
    const videoMontage = await renderMontageBuffer(decoded.slice(0, 5), {
        heroVideoOrientation: 'landscape'
    });
    assert.equal(videoMontage.template.heroOrientation, 'landscape');
    assert.equal(videoMontage.template.tileCount, 6);
    const vidMeta = await sharp(videoMontage.webpBuffer).metadata();
    assert.equal(vidMeta.width, 1280);
    assert.equal(vidMeta.height, 800);

    // Center of hero cutout must remain dark (#080808) for the frontend <video> overlay
    const cutCx = Math.floor(videoMontage.heroSlot.left + videoMontage.heroSlot.width / 2);
    const cutCy = Math.floor(videoMontage.heroSlot.top + videoMontage.heroSlot.height / 2);
    const { data: cutPx } = await sharp(videoMontage.webpBuffer)
        .extract({ left: cutCx, top: cutCy, width: 1, height: 1 })
        .raw()
        .toBuffer({ resolveWithObject: true });
    assert.ok(cutPx[0] < 20 && cutPx[1] < 20 && cutPx[2] < 20, `Expected dark hero cutout, got RGB(${cutPx[0]},${cutPx[1]},${cutPx[2]})`);
});

test('End-to-end Montage API: serves curated Bento montage every N slides and validates /api/montage/:id', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poetic-montage-e2e-'));
    const nasDir = path.join(tmpDir, 'nas');
    const albumDir = path.join(nasDir, 'Sessao Algarve');
    const cacheDir = path.join(tmpDir, 'cache');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const dbPath = path.join(cacheDir, 'memories.db');
    const db = new Database(dbPath);
    db.exec(`
        CREATE TABLE photos (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT UNIQUE NOT NULL,
            created TEXT NOT NULL,
            media_type TEXT DEFAULT 'image',
            hash TEXT,
            month INTEGER NOT NULL,
            day INTEGER NOT NULL,
            is_favorite INTEGER DEFAULT 0
        );
        CREATE TABLE quotes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            photo_path TEXT UNIQUE NOT NULL REFERENCES photos(path) ON DELETE CASCADE,
            content TEXT NOT NULL,
            type TEXT NOT NULL DEFAULT 'quote',
            author TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);

    const palette = [
        { r: 200, g: 80, b: 60 },
        { r: 60, g: 160, b: 200 },
        { r: 80, g: 190, b: 100 },
        { r: 220, g: 170, b: 60 },
        { r: 160, g: 90, b: 190 },
        { r: 70, g: 180, b: 180 }
    ];

    for (let i = 0; i < 6; i++) {
        const filePath = path.join(albumDir, `algarve_${i}.jpg`);
        const isPort = i % 2 === 0;
        await sharp({
            create: { width: isPort ? 640 : 960, height: isPort ? 960 : 640, channels: 3, background: palette[i] }
        }).jpeg({ quality: 88 }).toFile(filePath);

        db.prepare(`INSERT INTO photos (path, created, media_type, hash, month, day, is_favorite) VALUES (?, ?, 'image', ?, 7, 15, 1)`)
            .run(filePath, `2023-07-15T1${i}:00:00.000Z`, `hash_${i}`);
        db.prepare(`INSERT INTO quotes (photo_path, content, type, author) VALUES (?, ?, 'quote', ?)`)
            .run(filePath, `Unique Algarve memory quote #${i}.`, 'Sophia de Mello Breyner');
    }
    db.close();

    const port = 3860 + Math.floor(Math.random() * 200);
    const baseUrl = `http://127.0.0.1:${port}`;
    const serverProc = spawn(process.execPath, ['dist/server.js'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: String(port),
            NAS_ROOT_PATH: nasDir,
            CACHE_DIR: cacheDir,
            DB_PATH: dbPath,
            VIDEO_CACHE_DIR: path.join(cacheDir, 'transcoded'),
            IMAGE_CACHE_DIR: path.join(cacheDir, 'images'),
            MONTAGE_CACHE_DIR: path.join(cacheDir, 'montages'),
            MONTAGE_EVERY_N_SLIDES: '2',
            MONTAGE_INTERVAL_SECONDS: '28',
            GEMINI_API_KEY: ''
        },
        stdio: 'pipe'
    });

    try {
        await waitForServer(baseUrl);

        // 1. Config exposes montage cadence and duration
        const cfg = await (await fetch(`${baseUrl}/api/config`)).json();
        assert.equal(cfg.montageEveryNSlides, 2);
        assert.equal(cfg.montageIntervalMs, 28000);

        // 2. Pop 3 slides -> at least one must be a curated montage
        const slides = [];
        for (let i = 0; i < 3; i++) {
            slides.push(await (await fetch(`${baseUrl}/api/next-memory`)).json());
        }

        const montage = slides.find(s => s.isMontage);
        assert.ok(montage, `Expected a montage within 3 slides when MONTAGE_EVERY_N_SLIDES=2, got: ${JSON.stringify(slides.map(s => s.type))}`);
        assert.equal(montage.type, 'montage');
        assert.equal(montage.isVideo, false);
        assert.equal(montage.displayDurationMs, 28000);
        assert.ok(montage.montageTitle && montage.montageTitle.length > 0);
        assert.ok(montage.mediaUrl.startsWith('/api/montage/'));

        // 3. Montage image endpoint returns 200 image/webp at 1280x800
        const imgRes = await fetch(`${baseUrl}${montage.mediaUrl}`);
        assert.equal(imgRes.status, 200);
        assert.equal(imgRes.headers.get('content-type'), 'image/webp');
        const imgBuf = Buffer.from(await imgRes.arrayBuffer());
        const meta = await sharp(imgBuf).metadata();
        assert.equal(meta.width, 1280);
        assert.equal(meta.height, 800);

        // 4. Invalid montage IDs are rejected
        const badRes = await fetch(`${baseUrl}/api/montage/not-a-valid-hex-id`);
        assert.equal(badRes.status, 400);
    } finally {
        serverProc.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 300));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
