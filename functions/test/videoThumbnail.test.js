// Covers the pure path/URL logic in lib/videoThumbnail.js.
//
// This is the part that fails SILENTLY when it is wrong: a bad derivation
// produces a thumbnail at a path nothing reads, or resolves a video path that
// does not exist, and both look identical to "the video had no frame" from the
// outside. The decode itself fails loudly and is not covered here.
//
//   node --test test/

const test = require('node:test');
const assert = require('node:assert');

const {
  resolveVideoPath,
  storagePathFromValue,
  thumbnailPathFor,
} = require('../lib/videoThumbnail');

const BUCKET = 'kleenops.firebasestorage.app';
const OBJECT = 'company/w88Fyu6fqZ39fCSUGxKf/videoMessages/1754500000000.mp4';

test('storagePathFromValue: firebase download URL', () => {
  const url =
    `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/` +
    `${encodeURIComponent(OBJECT)}?alt=media&token=8f1c-abc`;
  assert.strictEqual(storagePathFromValue(url), OBJECT);
});

test('storagePathFromValue: gs:// URL', () => {
  assert.strictEqual(storagePathFromValue(`gs://${BUCKET}/${OBJECT}`), OBJECT);
});

test('storagePathFromValue: a bare path passes through', () => {
  assert.strictEqual(storagePathFromValue(OBJECT), OBJECT);
});

test('storagePathFromValue: empty-ish values yield empty', () => {
  for (const value of [null, undefined, '', '   ']) {
    assert.strictEqual(storagePathFromValue(value), '');
  }
});

test('storagePathFromValue: an http URL that is not a storage URL yields empty', () => {
  assert.strictEqual(storagePathFromValue('https://example.com/clip.mp4'), '');
});

test('resolveVideoPath prefers the explicit storagePath', () => {
  const data = {
    storagePath: OBJECT,
    fileUrl: `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/other.mp4?alt=media`,
  };
  assert.strictEqual(resolveVideoPath(data), OBJECT);
});

test('resolveVideoPath falls back through the URL fields in order', () => {
  const url =
    `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/` +
    `${encodeURIComponent(OBJECT)}?alt=media&token=8f1c-abc`;
  // No storagePath — the shape older writers left behind.
  assert.strictEqual(resolveVideoPath({ downloadUrl: url }), OBJECT);
  assert.strictEqual(resolveVideoPath({ videoUrl: url }), OBJECT);
  assert.strictEqual(resolveVideoPath({}), '');
});

test('thumbnailPathFor lands beside the video, under thumbnails/', () => {
  assert.strictEqual(
    thumbnailPathFor(OBJECT),
    'company/w88Fyu6fqZ39fCSUGxKf/videoMessages/thumbnails/1754500000000.jpg'
  );
});

test('thumbnailPathFor handles a name with dots and no extension', () => {
  assert.strictEqual(
    thumbnailPathFor('company/x/taskAlertVideos/my.clip.v2.mov'),
    'company/x/taskAlertVideos/thumbnails/my.clip.v2.jpg'
  );
  assert.strictEqual(
    thumbnailPathFor('company/x/taskAlertVideos/noext'),
    'company/x/taskAlertVideos/thumbnails/noext.jpg'
  );
});

test('thumbnailPathFor output can never be mistaken for a video input', () => {
  // The structural loop guard: the generator only accepts video docs, and a
  // .jpg is not one. Re-deriving from the output must not reproduce the input.
  const thumb = thumbnailPathFor(OBJECT);
  assert.ok(thumb.endsWith('.jpg'));
  assert.notStrictEqual(thumb, OBJECT);
});
