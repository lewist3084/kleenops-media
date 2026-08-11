// lib/videoThumbnail.js
//
// Generates the poster frame for a video and stamps it onto the `file` doc that
// owns the video, as `videoThumbnail`.
//
// WHY THIS IS SERVER-SIDE AT ALL. `file_uploader.dart` already tries to make a
// thumbnail on the client (`_ensureInitialThumbnail`), and on mobile it works —
// VideoCompress hands back a real decoded frame. On WEB it cannot ever work:
// the fallback is `WidgetCaptureController.capture()`, i.e.
// `RenderRepaintBoundary.toImage()`, and a `VideoPlayer` on web is an
// `HtmlElementView` — a `<video>` DOM node living OUTSIDE the Flutter canvas.
// A repaint boundary cannot see it, so the capture returns a transparent hole.
// Worse, uploading that blank PNG sets `videoThumbnail` to a non-empty value,
// which makes `_ensureInitialThumbnail`'s "already has one" check suppress
// every later attempt. Every video uploaded from the browser is therefore a
// permanent grey box. Deciding the frame here removes the platform from the
// question entirely.
//
// The thumbnail path is DERIVED from the video path, not random:
//     company/x/videoMessages/1699.mp4
//  -> company/x/videoMessages/thumbnails/1699.jpg
// which is what makes a re-run free. `sync()` in planning_request_file_media
// deletes and recreates its `file` docs on every save, so this generator is
// re-entered constantly; finding the derived object already in Storage turns
// those repeats into a metadata read instead of a decode.

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ffmpegPath = require('ffmpeg-static');

/// Videos above this are skipped rather than decoded. /tmp in a Cloud Function
/// is a tmpfs — bytes written there are charged against the function's MEMORY,
/// not disk — so the cap and the `memory` setting on the trigger move together.
/// Mobile uploads run through `VideoCompress` first and land at 10–30 MB; this
/// ceiling only exists for a raw browser upload of a long 4K clip.
const MAX_SOURCE_BYTES = 200 * 1024 * 1024;

/// Seek targets, in order. One second in is past the fade-in/exposure-settle
/// that makes frame zero of a phone video a grey or black rectangle — which is
/// exactly the picture this whole exercise exists to stop showing. A clip
/// shorter than that yields nothing at 1s, so frame zero is the fallback.
const SEEK_SECONDS = [1, 0];

/// Long edge of the poster frame. The carousel frame is 200px tall and capped
/// at 356px wide (`_kMediaFrameHeight` / `_kMaxMediaAspectRatio` in
/// file_carousel_viewer.dart), so 640 is already 2x for high-DPI and there is
/// nothing to gain above it.
const THUMB_WIDTH = 640;

const FIREBASE_HOST = 'https://firebasestorage.googleapis.com';

/// Field names that may hold the video's location, in the order the readers
/// check them. Mirrors `_stringFromData` in planning_request_file_media.dart —
/// the two lists have to agree or this stamps a doc the client never reads.
const URL_FIELDS = ['fileUrl', 'downloadUrl', 'url', 'videoUrl'];

/// Turns whatever is stored on a `file` doc into a bucket-relative object path.
/// Accepts a Firebase download URL, a `gs://` URL, or an already-plain path.
/// Returns '' when the value is none of those.
function storagePathFromValue(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';

  if (trimmed.startsWith('gs://')) {
    const withoutScheme = trimmed.slice('gs://'.length);
    const slash = withoutScheme.indexOf('/');
    return slash === -1 ? '' : withoutScheme.slice(slash + 1);
  }

  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const url = new URL(trimmed);
      // .../v0/b/<bucket>/o/<url-encoded object path>
      const marker = '/o/';
      const at = url.pathname.indexOf(marker);
      if (at === -1) return '';
      return decodeURIComponent(url.pathname.slice(at + marker.length));
    } catch (_) {
      return '';
    }
  }

  // Anything else is treated as a storage path, matching resolveStorageUrl's
  // final branch in shared_widgets/lib/utils/storage_url.dart.
  return trimmed;
}

/// The video's object path from a `file` doc, preferring the explicit
/// `storagePath` written by `PlanningRequestFileMedia.sync`.
function resolveVideoPath(data) {
  const explicit = String(data?.storagePath || '').trim();
  if (explicit) return explicit;
  for (const field of URL_FIELDS) {
    const derived = storagePathFromValue(data?.[field]);
    if (derived) return derived;
  }
  return '';
}

/// `company/x/videoMessages/1699.mp4` -> `company/x/videoMessages/thumbnails/1699.jpg`
///
/// The `thumbnails/` segment matches where the client-side capture already
/// writes (`'${widget.videoStorageFolder}/thumbnails/$timestamp.png'`), so both
/// producers land in one folder and the storage rules covering it are unchanged.
function thumbnailPathFor(videoPath) {
  const dir = path.posix.dirname(videoPath);
  const base = path.posix.basename(videoPath).replace(/\.[^.]*$/, '');
  const folder = dir === '.' ? 'thumbnails' : `${dir}/thumbnails`;
  return `${folder}/${base}.jpg`;
}

function downloadUrlFor(bucketName, objectPath, token) {
  const encoded = encodeURIComponent(objectPath);
  return `${FIREBASE_HOST}/v0/b/${bucketName}/o/${encoded}?alt=media&token=${token}`;
}

/// Reads the object's existing download token, or mints and attaches one.
/// A thumbnail with no token has no URL the app can load, so this never
/// returns empty for an object that exists.
async function ensureDownloadToken(file) {
  const [metadata] = await file.getMetadata();
  const existing = metadata?.metadata?.firebaseStorageDownloadTokens;
  if (existing) {
    // Firebase stores multiple tokens comma-separated; any one of them works.
    const first = String(existing).split(',')[0].trim();
    if (first) return first;
  }
  const token = randomUUID();
  await file.setMetadata({
    metadata: { firebaseStorageDownloadTokens: token },
  });
  return token;
}

/// Runs ffmpeg and resolves with the JPEG bytes it wrote to stdout.
function runFfmpeg(localVideoPath, seekSeconds) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      // ffmpeg-static returns null — not an error — when it has no binary for
      // the current platform, so without this the failure would surface as an
      // unhelpful `spawn null ENOENT`. Expected on the Windows ARM64 dev box;
      // never expected in a deployed function, where .npmrc pins linux/x64.
      reject(
        new Error(
          `no ffmpeg binary for ${process.platform}/${process.arch}. ` +
            'Set FFMPEG_BIN to a local ffmpeg, or see .npmrc.'
        )
      );
      return;
    }
    const args = [
      '-nostdin',
      '-loglevel', 'error',
      // BEFORE -i: this is an input seek, so ffmpeg jumps to the nearest
      // keyframe and decodes one frame instead of walking the file.
      '-ss', String(seekSeconds),
      '-i', localVideoPath,
      '-frames:v', '1',
      // Never upscale a small video into a blurry larger JPEG. The escaped
      // comma is a filtergraph comma, not an argument separator.
      '-vf', `scale='min(${THUMB_WIDTH}\\,iw)':-2`,
      // image2pipe, NOT image2: the image2 muxer wants a filename pattern it
      // can number, and fails writing its header to a pipe. A single-frame
      // mjpeg stream is byte-identical to a .jpg file.
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', '4',
      'pipe:1',
    ];

    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    let stderr = '';

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => {
      // Keep only the tail; a failing decode can produce a lot of this.
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(Buffer.concat(stdout));
    });
  });
}

/// Decodes one frame out of `videoPath` and returns it as JPEG bytes.
async function renderPosterFrame({ bucket, videoPath, logger }) {
  const source = bucket.file(videoPath);
  const [exists] = await source.exists();
  if (!exists) {
    return { ok: false, reason: 'source-missing' };
  }

  const [metadata] = await source.getMetadata();
  const size = Number(metadata?.size || 0);
  if (size > MAX_SOURCE_BYTES) {
    return { ok: false, reason: 'source-too-large', size };
  }

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'poster-'));
  const localPath = path.join(scratch, 'source');
  try {
    await source.download({ destination: localPath });

    for (const seek of SEEK_SECONDS) {
      let bytes;
      try {
        bytes = await runFfmpeg(localPath, seek);
      } catch (error) {
        // A seek past the end of a short clip is an expected miss, not a
        // failure — fall through and try the next target.
        logger?.debug?.('poster frame seek failed', {
          videoPath,
          seek,
          error: String(error?.message || error),
        });
        continue;
      }
      if (bytes && bytes.length > 0) {
        return { ok: true, bytes, seek };
      }
    }

    return { ok: false, reason: 'no-frame-decoded' };
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/// Ensures a poster frame exists for the video on [fileRef] and that the doc
/// points at it.
///
/// Idempotent by design, because `sync()` recreates these docs on every save:
/// an unchanged video re-enters here and costs one `exists()` call.
///
/// Returns `{ status }` where status is one of:
///   'stamped'   — a thumbnail is now on the doc (freshly rendered)
///   'reused'    — the derived object was already in Storage
///   'skipped'   — not a video, already has one, or no resolvable path
///   'failed'    — the video could not be decoded (reason included)
async function ensureVideoThumbnail({
  bucket,
  fileRef,
  data,
  logger,
  force = false,
}) {
  const mediaType = String(data?.mediaType || data?.fileType || '')
    .trim()
    .toLowerCase();
  if (mediaType !== 'video' && !String(data?.contentType || '').startsWith('video/')) {
    return { status: 'skipped', reason: 'not-a-video' };
  }

  const existing = String(data?.videoThumbnail || '').trim();
  if (existing && !force) {
    return { status: 'skipped', reason: 'already-has-thumbnail' };
  }

  const videoPath = resolveVideoPath(data);
  if (!videoPath) {
    return { status: 'skipped', reason: 'no-storage-path' };
  }

  // A .jpg can never be mistaken for a video, so the output of this function
  // can never be an input to it — the loop is closed structurally rather than
  // by a flag somebody has to remember to set.
  const thumbPath = thumbnailPathFor(videoPath);
  const thumbFile = bucket.file(thumbPath);

  const [thumbExists] = await thumbFile.exists();
  let reused = thumbExists;

  if (!thumbExists) {
    const rendered = await renderPosterFrame({ bucket, videoPath, logger });
    if (!rendered.ok) {
      return { status: 'failed', reason: rendered.reason, videoPath };
    }
    await thumbFile.save(rendered.bytes, {
      resumable: false,
      contentType: 'image/jpeg',
      metadata: {
        // The bytes are addressed by the video's own path, so they can never
        // change without the video changing. Safe to cache hard.
        cacheControl: 'public, max-age=31536000, immutable',
        metadata: {
          firebaseStorageDownloadTokens: randomUUID(),
          posterFrameFor: videoPath,
          posterFrameSeconds: String(rendered.seek),
        },
      },
    });
  }

  const token = await ensureDownloadToken(thumbFile);
  const thumbUrl = downloadUrlFor(bucket.name, thumbPath, token);

  await fileRef.set(
    {
      videoThumbnail: thumbUrl,
      videoThumbnailPath: thumbPath,
      updatedAt: new Date(),
    },
    { merge: true }
  );

  return {
    status: reused ? 'reused' : 'stamped',
    thumbUrl,
    thumbPath,
    videoPath,
  };
}

module.exports = {
  MAX_SOURCE_BYTES,
  ensureVideoThumbnail,
  resolveVideoPath,
  storagePathFromValue,
  thumbnailPathFor,
};
