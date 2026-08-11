// kleenops-media — server-side media derivatives.
//
// SEPARATE CODEBASE ON PURPOSE. This ships `ffmpeg-static`, an ~80 MB binary.
// Cloud Functions gen2 builds every function in a codebase from one source
// bundle, so folding this into `kleenops/functions` would have added that 80 MB
// to all ~200 images there — including the ones already tuned around a
// cold-start memory ceiling. `kleenops-ble-ingest` set the precedent for
// isolating a workload this way; this is the second one.
//
// DEPLOY (from this directory, NOT from kleenops/):
//   FUNCTIONS_DISCOVERY_TIMEOUT=180 firebase deploy --only functions:media

const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

const { ensureVideoThumbnail } = require('./lib/videoThumbnail');

admin.initializeApp();

const db = admin.firestore();

/// Keeps the list-tile cover in step with the carousel.
///
/// `PlanningRequestFileMedia.sync` denormalizes the first attachment onto the
/// task as `coverFileUrl` / `coverThumbnailUrl` so list rows can draw a
/// thumbnail without a per-row query. It runs at SAVE time, before this
/// function has rendered anything, so a video cover is written with a null
/// thumbnail. Without this the details carousel would show the poster frame
/// while the list row it came from stayed blank.
///
/// Guarded on the cover still being THIS file: by the time the render
/// finishes the member may have reordered the attachments, and overwriting the
/// cover thumbnail with a frame from what is now attachment three would be
/// worse than leaving it alone.
async function refreshTaskCoverThumbnail({ data, thumbUrl }) {
  const taskRef = data?.taskId;
  if (!taskRef || typeof taskRef.get !== 'function') return;

  const fileUrl = String(data?.fileUrl || data?.downloadUrl || '').trim();
  if (!fileUrl) return;

  const snap = await taskRef.get();
  if (!snap.exists) return;

  const cover = String(snap.data()?.coverFileUrl || '').trim();
  if (cover !== fileUrl) return;

  await taskRef.set({ coverThumbnailUrl: thumbUrl }, { merge: true });
}

/// Renders a poster frame for every video attachment as its `file` doc appears.
///
/// A FIRESTORE trigger rather than a Storage `onObjectFinalized` one, because
/// the upload and the doc are minutes apart: the uploader pushes bytes when the
/// member picks the file, but the `file` doc is not written until they save the
/// form. A Storage trigger would fire first, find nothing to stamp, and the
/// thumbnail would never reach the doc that needs it. Firing on the doc means
/// the target is guaranteed to exist, and it costs nothing on the images and
/// PDFs that make up most uploads.
exports.generateVideoThumbnail = onDocumentCreated(
  {
    document: 'company/{companyId}/file/{fileId}',
    region: 'us-central1',
    // /tmp is a tmpfs, so the downloaded video is charged against this. Sized
    // against MAX_SOURCE_BYTES (200 MB) plus ffmpeg and node.
    memory: '1GiB',
    cpu: 1,
    timeoutSeconds: 300,
    // DELIBERATELY SMALL. A new trigger reserves regional Cloud Run CPU whether
    // or not it ever runs, and us-central1 on this project has been down to
    // under 1 vCPU free before — `catalogLinkCompanyObject` could not be
    // created at all until it was shrunk. cpu:1 x maxInstances:2 reserves 2.
    // If the deploy is rejected on CPU quota, drop this to 1 before touching
    // anything else; uploads arrive from a person, at human speed, and an
    // event-driven gen2 function is concurrency-1 regardless.
    maxInstances: 2,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;

    const data = snap.data() || {};
    const { companyId, fileId } = event.params;

    let result;
    try {
      result = await ensureVideoThumbnail({
        bucket: admin.storage().bucket(),
        fileRef: snap.ref,
        data,
        logger,
      });
    } catch (error) {
      // Not rethrown. A retry would download the same unreadable bytes and
      // fail the same way; the backfill script is the deliberate second attempt.
      logger.error('video thumbnail generation threw', {
        companyId,
        fileId,
        error: String(error?.stack || error),
      });
      return;
    }

    if (result.status === 'skipped') return;

    if (result.status === 'failed') {
      logger.warn('video thumbnail could not be produced', {
        companyId,
        fileId,
        reason: result.reason,
        videoPath: result.videoPath,
      });
      return;
    }

    logger.info('video thumbnail ready', {
      companyId,
      fileId,
      status: result.status,
      thumbPath: result.thumbPath,
    });

    try {
      await refreshTaskCoverThumbnail({ data, thumbUrl: result.thumbUrl });
    } catch (error) {
      // The carousel already has its poster frame; a stale list-tile cover is
      // not worth failing the invocation over.
      logger.warn('could not refresh task cover thumbnail', {
        companyId,
        fileId,
        error: String(error?.message || error),
      });
    }
  }
);
