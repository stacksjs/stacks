---
title: MediaHQ Asset Manager
description: Organize, tag, optimize, and transform images, video, audio, and files in the Stacks Admin Panel and insert them directly into the Visual Page Builder.
---
# MediaHQ Asset Manager

**MediaHQ** is the built-in Digital Asset Manager in the Stacks Admin Panel at `/library/media` (accessible via **Library > MediaHQ**, Spotlight `Cmd+K`, and `/content/files` when CMS is enabled).

It builds directly on Stacks' storage disks (`config/filesystems.ts`), background media pipeline (`@stacksjs/image`, `ts-images`, `@stacksjs/ai`, `@stacksjs/malware`), and advisory metadata store (`storage_items`, `storage_item_tasks`) so your storage bucket or local disk stays the single source of truth.

## Asset Library & Smart Filters

- **Multi-disk & folder management**: Switch configured disks (`public`, `private`, S3/R2), create folders, upload multi-file batches (up to 10 MB per file with automatic malware scanning), rename, duplicate, toggle public/private visibility, or delete assets and their derivatives cleanly.
- **Smart discovery**: Filter by asset category (**Images**, **Videos**, **Audio**, **Documents**, **Starred only**), filter by **#tags**, switch between **This folder** and **All folders** recursive search, and toggle **Grid** or **List** views.
- **Favorites & Tagging**: Star key assets directly from grid cards, list rows, or the inspector drawer, attach comma-separated tags (`PUT /api/dashboard/files/tags`), or run **AI Auto-Tag** (`POST /api/dashboard/files/reprocess` with `kinds: ['tag']`) to tag images via your configured vision model.

## Asset Inspector & Image Transform Studio

Selecting any asset opens the MediaHQ Inspector Drawer (`FileDetailsDrawer`):

- **Media inspection (`GET /api/dashboard/files/inspect`)**: Displays pixel dimensions, aspect ratio, dominant brand hex color with one-click copy, playable `<video>` / `<audio>` previews, copyable URL and `<img>` markup, background pipeline status (`scan`, `optimize`, `transcode`, `tag`, `preview`), and generated `.variants/` derivatives.
- **Image Transform Studio (`POST /api/dashboard/files/transform`)**: Non-destructively transforms raster images (PNG, JPEG, WebP, AVIF, GIF, BMP) in pure TypeScript via `ts-images` with one-click presets (`Hero 1600w`, `Card 800w`, `Square 512`, `Avatar 256`, `Grayscale WebP`) plus custom width/height, resize fit (`inside`, `cover`, `contain`, `fill`, `outside`), format conversion (`webp`, `png`, `jpeg`, `avif`), quality, rotation (`0°`/`90°`/`180°`/`270°`), vertical/horizontal flip, and visual effects (`grayscale`, `sepia`, `sharpen`, `blur`).
- **Security guards**: Active web markup (HTML, SVG, XML, scripts) is blocked from public disks and raster transforms, quarantine disks are isolated exclusively to **Security > Quarantine**, private disks require administrator authorization, and source images are checked against byte and pixel limits before decoding.

## Visual Page Builder Integration

The reusable `MediaPickerModal` component connects MediaHQ directly into the [Visual Page Builder](/dashboard/page-builder):

1. Open `/library/page-builder` and select a **Hero Banner** or **Content Split** block.
2. Click **Browse MediaHQ** to search, filter by tags or starred assets, or upload a new image straight to your public disk.
3. Click **Insert asset** to preview the image immediately on the builder canvas and compile its `<img>` tag into `./resources/views/*.stx`.
