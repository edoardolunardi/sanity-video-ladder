# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2027-01-01

### Changed

- The Studio entry supports Sanity Studio v7 as well as v6. The `sanity` peer is now
  `^6.27.0 || ^7.0.0` and the `react` peer `^19.2.2`, the ranges Studio v6 and v7 themselves declare.
- `@sanity/ui` and `@sanity/icons` are regular dependencies rather than optional peers. A Studio
  shares its own copies when the versions match. A host that only uses `/core`, `/storage` or
  `/server` now installs them as well, though nothing outside `/studio` imports them.
- `/storage` and `/server` sign their bucket calls with `aws4fetch` instead of the AWS SDK, so a server
  bundle carries a few kilobytes in place of the SDK. The requests, the signed headers and the
  answers are the same.

### Fixed

- The endpoint works on Cloudflare Workers. The AWS SDK mixed its Node and browser builds in a Worker
  bundle, so every upload, listing, download and delete answered 500.

### Removed

- The undocumented second argument of `createStorage`, which took an AWS `S3Client`.
- Support for Studio 6.0 to 6.26 and for React below 19.2.2. Update `sanity` and `react` before
  updating this package.

## [0.2.0] - 2026-11-24

### Added

- `videoPoster(renditions, sources)` in `sanity-video-ladder/core`, which returns the poster of the
  rendition behind the first source, else of the next source that has one.

### Fixed

- The README's React and Astro examples used the 24 pixel `placeholder` as the video's poster, so a
  site that copied them showed a stretched blur until the video played while each rung's sharp poster
  went unused. They now set the poster with `videoPoster` and paint the placeholder behind the video as
  a blurred background.

## [0.1.1] - 2026-11-24

### Fixed

- A new document no longer fails validation on a video field nobody used. The playback switches had
  initial values, which Sanity writes into every new document, so each video field (a hidden one
  too) held an object without renditions and the renditions check refused to publish. The defaults
  are now written on upload or link, and the switches show once a rendition exists. Documents created
  in the Studio on 0.1.0 may still hold such an object; find them with
  `*[defined(<field>) && !defined(<field>.renditions)]` and unset the field, or upload a video into it.

## [0.1.0] - 2026-10-05

### Added

- `videoLadder()`, a Sanity Studio plugin that registers a video object type whose input probes a
  picked file, extracts a poster and a blur placeholder, transcodes a ladder of H.264 MP4 rungs in the
  editor's browser with MediaBunny, and uploads everything straight to the bucket. The tiers are
  configurable (`[240, 720]` by default), and a field can pick its own with `options: { tiers }`.
- The "Videos" tool and `VideoLibraryPicker`: every video in the bucket, where each is used, reuse in
  another field, per-file downloads, and deletion of videos nothing uses.
- `createVideoHandler()`, the endpoint the Studio talks to, for any runtime with the Fetch API. It
  presigns uploads and downloads, lists and deletes, and needs an `authorize` function.
- `createStorage()` and the `r2Storage()` preset, for any S3-compatible bucket. Upload URLs sign the
  content type and the immutable cache header, so an object can only be stored with both.
- `videoSources()`, which reads a `sizes`-style string such as
  `"(min-width: 48rem) original, 720"` into one `<source>` per media condition, along with
  `pickRendition()`, `videoAspectRatio()`, `hasRenditions()` and `VIDEO_PROJECTION`.
- The `sanity-video-ladder renditions` command, which adds, re-encodes or prunes rungs of existing
  videos with ffmpeg, configured by a `video-ladder.config.ts` in the host project.
