#!/usr/bin/env node
//
// Reports which EXISTING `videoThumbnail` values are actually blank.
//
// WHY THIS EXISTS. `--force` on the backfill re-renders every video that
// already has a thumbnail, which for a company with 128 videos means ~88
// pointless downloads and decodes to repair however many are genuinely broken.
// This measures the damage first so the repair can be aimed.
//
// WHAT "BLANK" MEANS. A thumbnail captured on web is a screenshot of a
// RepaintBoundary over a `<video>` platform view, so it is a fully transparent
// PNG. PNG stores that as one enormous run of identical pixels, which deflate
// crushes to near nothing — a real decoded frame at this size does not go below
// a few KB. So SIZE alone separates them cleanly, with no PNG decoder needed.
// Anything in the ambiguous band is reported separately rather than guessed at.
//
// USAGE (from kleenops-media/functions):
//   node scripts/audit-video-thumbnails.js
//   node scripts/audit-video-thumbnails.js --company=<id>
//   node scripts/audit-video-thumbnails.js --list-blank     # ids only, for piping
//
// Read-only. Writes nothing, renders nothing, needs no ffmpeg.

const admin = require('firebase-admin');
const { storagePathFromValue } = require('../lib/videoThumbnail');

const STORAGE_BUCKET = 'kleenops.firebasestorage.app';

/// Below this, a PNG cannot be carrying a photographic frame — it is a flat
/// fill (transparent, black, or white). Deliberately conservative.
const BLANK_MAX_BYTES = 6 * 1024;

/// Between BLANK_MAX_BYTES and this, call it uncertain rather than guessing.
/// A very small or very dark real frame could land here.
const SUSPECT_MAX_BYTES = 15 * 1024;

function flag(name) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
}

const ONLY_COMPANY = typeof flag('company') === 'string' ? flag('company') : null;
const LIST_BLANK = flag('list-blank') === true;

admin.initializeApp({
  credential: admin.credential.applicationDefault(),
  storageBucket: STORAGE_BUCKET,
});

const db = admin.firestore();
const bucket = admin.storage().bucket();

const buckets = { blank: [], suspect: [], ok: [], missingObject: [], unreadable: [] };

async function inspect(companyId, doc) {
  const data = doc.data();
  const thumb = String(data.videoThumbnail || '').trim();
  if (!thumb) return;

  const thumbPath = storagePathFromValue(thumb);
  if (!thumbPath) {
    buckets.unreadable.push({ companyId, id: doc.id, thumb });
    return;
  }

  try {
    const file = bucket.file(thumbPath);
    const [exists] = await file.exists();
    if (!exists) {
      // The doc points at an object that is not there — the tile shows a broken
      // image, which is worse than showing the play icon over grey.
      buckets.missingObject.push({ companyId, id: doc.id, thumbPath });
      return;
    }
    const [metadata] = await file.getMetadata();
    const size = Number(metadata?.size || 0);
    const entry = { companyId, id: doc.id, thumbPath, size };

    if (size <= BLANK_MAX_BYTES) buckets.blank.push(entry);
    else if (size <= SUSPECT_MAX_BYTES) buckets.suspect.push(entry);
    else buckets.ok.push(entry);
  } catch (error) {
    buckets.unreadable.push({
      companyId,
      id: doc.id,
      thumbPath,
      error: String(error?.message || error),
    });
  }
}

async function companyIds() {
  if (ONLY_COMPANY) return [ONLY_COMPANY];
  const snap = await db.collection('company').select().get();
  return snap.docs.map((d) => d.id);
}

async function main() {
  for (const companyId of await companyIds()) {
    const files = db.collection('company').doc(companyId).collection('file');
    const [byMediaType, byFileType] = await Promise.all([
      files.where('mediaType', '==', 'video').get(),
      files.where('fileType', '==', 'video').get(),
    ]);
    const docs = new Map();
    for (const doc of [...byMediaType.docs, ...byFileType.docs]) docs.set(doc.id, doc);
    for (const doc of docs.values()) await inspect(companyId, doc);
  }

  if (LIST_BLANK) {
    for (const e of [...buckets.blank, ...buckets.missingObject]) {
      console.log(`${e.companyId}/${e.id}`);
    }
    return;
  }

  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  const show = (label, list, withSize = true) => {
    console.log(`\n${label}: ${list.length}`);
    for (const e of list.slice(0, 12)) {
      console.log(`  ${e.id}  ${withSize ? kb(e.size) : ''}  ${e.thumbPath || e.thumb || ''}`);
    }
    if (list.length > 12) console.log(`  … ${list.length - 12} more`);
  };

  show(`BLANK (<= ${kb(BLANK_MAX_BYTES)}) — needs re-render`, buckets.blank);
  show(`SUSPECT (${kb(BLANK_MAX_BYTES)}–${kb(SUSPECT_MAX_BYTES)}) — eyeball these`, buckets.suspect);
  show('OBJECT MISSING — doc points at nothing', buckets.missingObject, false);
  show('UNREADABLE', buckets.unreadable, false);
  console.log(`\nOK (real frames): ${buckets.ok.length}`);

  const needsWork = buckets.blank.length + buckets.missingObject.length;
  console.log(
    `\n--- ${needsWork} of ${
      buckets.blank.length + buckets.suspect.length + buckets.ok.length +
      buckets.missingObject.length + buckets.unreadable.length
    } existing thumbnails need re-rendering ---`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
