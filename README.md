# kleenops-media

Server-side media derivatives for the `kleenops` Firebase project. Currently one
job: **video poster frames**.

Deploys to the same project as `kleenops/functions`, as a separate codebase
(`media`), the same way `kleenops-ble-ingest` does.

## Why this is not in `kleenops/functions`

It ships `ffmpeg-static`, an ~80 MB binary. Cloud Functions gen2 builds every
function in a codebase from one source bundle, so folding this in would have
added that 80 MB to all ~200 function images there — including ones already
tuned around a cold-start memory ceiling.

## What it does

`generateVideoThumbnail` fires on `company/{companyId}/file/{fileId}` creation.
For a video doc with no `videoThumbnail`, it decodes one frame and writes:

- the JPEG to `<video folder>/thumbnails/<video basename>.jpg`
- `videoThumbnail` (a tokenised download URL) + `videoThumbnailPath` on the doc
- `coverThumbnailUrl` on the owning task, when this file is still its cover

The client already knew how to display this. `FileCarouselViewer._buildMediaTile`
renders `thumbnailUrl` behind the play icon the moment it is non-empty, and
`PlanningRequestFileMedia` already read `videoThumbnail` off the `file` doc.
Nothing ever wrote it.

### Why a Firestore trigger and not a Storage one

The upload and the `file` doc are minutes apart — the uploader pushes bytes when
the member picks the file, but the doc is not written until they save the form.
An `onObjectFinalized` trigger would fire first, find no doc to stamp, and the
thumbnail would never reach the record that needs it. Firing on the doc means
the target is guaranteed to exist, and it costs nothing on the images and PDFs
that are most uploads.

### Why the client cannot do this itself

`file_uploader.dart` already tries (`_ensureInitialThumbnail`). On mobile it
works — VideoCompress returns a real decoded frame. On **web it cannot ever
work**: the fallback captures a `RepaintBoundary`, but a `VideoPlayer` on web is
an `HtmlElementView`, a `<video>` DOM node outside the Flutter canvas, so
`toImage()` returns a transparent hole. Uploading that blank PNG was worse than
uploading nothing — it set `videoThumbnail` to a non-empty value, which
suppressed both the client's own retry and this function. Both web capture paths
are now short-circuited (`file_uploader.dart`, `video_field.dart`) so the field
stays empty, which is the signal this function waits for.

## Deploy

From **this** directory, not from `kleenops/`:

```sh
cd functions && npm install && cd ..
FUNCTIONS_DISCOVERY_TIMEOUT=180 firebase deploy --only functions:media
```

`FUNCTIONS_DISCOVERY_TIMEOUT=180` is required for every deploy on this project.

### ARM64 dev boxes

`.npmrc` pins `platform=linux` / `arch=x64`, because ffmpeg-static has no
Windows ARM64 build and an unpinned install here dies with "No binary found for
architecture". The pin also stops an x64 Mac from shipping a Darwin binary to a
Linux function.

Consequence: the downloaded binary does not run on the dev box. To exercise the
decode path locally, install ffmpeg and point at it via `FFMPEG_BIN`.

## Backfill

Every video uploaded before this deployed is a grey box. Fix them with:

```sh
cd functions
node scripts/audit-video-thumbnails.js                       # are the existing ones real?
node scripts/backfill-video-thumbnails.js --dry-run          # what is missing
node scripts/backfill-video-thumbnails.js --company=<id>     # one company
node scripts/backfill-video-thumbnails.js                    # everything
```

**Audit before reaching for `--force`.** `--force` re-renders videos that
already have a thumbnail, which costs a full download and decode each. That is
only worth it if those thumbnails are blank — and as measured on 2026-08-06 they
are not: all 88 existing ones are real frames (smallest >15 KB; a transparent
PNG cannot reach that). `audit-video-thumbnails.js` is read-only and settles the
question in seconds.

The blank-thumbnail risk was real but did not land: on web, `video_field.dart`
threw on `getTemporaryDirectory()` *before* the upload, so the field was left
empty rather than filled with a transparent PNG. Re-check with the audit if that
ever changes.

Needs application default credentials:
`gcloud auth application-default login`.

## Tests

```sh
cd functions && npm test
```

Covers the path/URL derivation — the part that fails silently when wrong (a bad
derivation writes a thumbnail nothing reads, which looks exactly like "the video
had no frame"). The decode itself fails loudly and is not covered.

## Not covered

Videos that live outside a `company/{cid}/file/{fid}` doc — message board posts
and training elements carry their own thumbnail fields — are untouched by this
trigger. Extending to them means another writer, not another decoder.
