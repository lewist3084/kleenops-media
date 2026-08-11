#!/usr/bin/env node
//
// Renders poster frames for videos that were uploaded BEFORE
// `generateVideoThumbnail` existed — every video attached from a browser, plus
// any the trigger failed on.
//
// Runs the exact same `ensureVideoThumbnail` the trigger runs, so a video fixed
// here is indistinguishable from one that arrived after deploy.
//
// USAGE (from kleenops-media/functions):
//   node scripts/backfill-video-thumbnails.js --dry-run
//   node scripts/backfill-video-thumbnails.js --company=w88Fyu6fqZ39fCSUGxKf
//   node scripts/backfill-video-thumbnails.js
//   node scripts/backfill-video-thumbnails.js --force        # see below
//
// FLAGS
//   --dry-run          list what would change, touch nothing
//   --company=<id>     one company instead of all
//   --limit=<n>        stop after n videos (default: no limit)
//   --force            re-render even when `videoThumbnail` is already set.
//                      NEEDED FOR THE BLANK ONES: a video uploaded from the
//                      browser may already carry a thumbnail that is a fully
//                      transparent PNG, because the client captured a repaint
//                      boundary over a `<video>` platform view it cannot see.
//                      Those are non-empty, so a normal pass skips them.
//
// AUTH: needs application default credentials with Firestore + Storage admin.
//   gcloud auth application-default login
//
// EXIT CODES: 0 on completion, 1 on a fatal setup error. A per-video failure is
// logged and counted, not fatal — one unreadable upload must not strand the
// rest of the run.

const admin = require('firebase-admin');
const { ensureVideoThumbnail } = require('../lib/videoThumbnail');

const STORAGE_BUCKET = 'kleenops.firebasestorage.app';

function flag(name) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return null;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
}

const DRY_RUN = flag('dry-run') === true;
const FORCE = flag('force') === true;
const ONLY_COMPANY = typeof flag('company') === 'string' ? flag('company') : null;
const LIMIT = flag('limit') ? Number(flag('limit')) : Infinity;

admin.initializeApp({
  credential: admin.credential.applicationDefault(),
  storageBucket: STORAGE_BUCKET,
});

const db = admin.firestore();
const bucket = admin.storage().bucket();

// The generator logs through a firebase-functions logger in production; give it
// a console shim so the same code path works from a terminal.
const shimLogger = {
  debug: (msg, meta) => console.log(`  · ${msg}`, meta ? JSON.stringify(meta) : ''),
};

const tally = {
  scanned: 0,
  stamped: 0,
  reused: 0,
  skipped: 0,
  failed: 0,
};

async function companyIds() {
  if (ONLY_COMPANY) return [ONLY_COMPANY];
  const snap = await db.collection('company').select().get();
  return snap.docs.map((d) => d.id);
}

async function processCompany(companyId) {
  const files = db.collection('company').doc(companyId).collection('file');

  // `mediaType` is what every writer sets; single-field equality needs no
  // composite index. Older docs that only carry `fileType` are picked up by the
  // second query, and the id set dedupes the overlap.
  const [byMediaType, byFileType] = await Promise.all([
    files.where('mediaType', '==', 'video').get(),
    files.where('fileType', '==', 'video').get(),
  ]);

  const docs = new Map();
  for (const doc of [...byMediaType.docs, ...byFileType.docs]) {
    docs.set(doc.id, doc);
  }
  if (docs.size === 0) return;

  console.log(`\n${companyId} — ${docs.size} video file doc(s)`);

  for (const doc of docs.values()) {
    if (tally.scanned >= LIMIT) return;
    tally.scanned += 1;

    const data = doc.data();
    const existing = String(data.videoThumbnail || '').trim();

    if (DRY_RUN) {
      const verdict = existing && !FORCE ? 'skip (has thumbnail)' : 'would render';
      console.log(`  ${doc.id}  ${verdict}`);
      if (existing && !FORCE) tally.skipped += 1;
      else tally.stamped += 1;
      continue;
    }

    try {
      const result = await ensureVideoThumbnail({
        bucket,
        fileRef: doc.ref,
        data,
        logger: shimLogger,
        force: FORCE,
      });
      tally[result.status] = (tally[result.status] || 0) + 1;
      const detail = result.reason ? ` (${result.reason})` : '';
      console.log(`  ${doc.id}  ${result.status}${detail}`);
    } catch (error) {
      tally.failed += 1;
      console.error(`  ${doc.id}  ERROR ${String(error?.message || error)}`);
    }
  }
}

async function main() {
  const ids = await companyIds();
  console.log(
    `${DRY_RUN ? '[dry run] ' : ''}scanning ${ids.length} compan${ids.length === 1 ? 'y' : 'ies'}` +
      `${FORCE ? ' (force: existing thumbnails will be re-rendered)' : ''}`
  );

  for (const companyId of ids) {
    if (tally.scanned >= LIMIT) break;
    await processCompany(companyId);
  }

  console.log('\n--- done ---');
  console.table(tally);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
