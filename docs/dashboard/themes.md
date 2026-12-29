---
title: Dashboard Themes
description: Choose a theme for each appearance, edit your own themes, and import or export theme JSON.
---

# Dashboard themes

Open **Settings → Appearance**. Choose **Auto** to follow your operating system, or choose **Light** or **Dark** to keep that appearance. Then select a palette in **Light theme** and another in **Dark theme**. Each palette comes with dashboard layout, navigation, overview, and corner radius settings. An explicit sidebar style choice takes priority over the theme's sidebar layout.

**Tint with theme** applies the theme to the content, sidebar, and window frame. Turn it off for a neutral sidebar and frame while keeping the content colors. Learn which changes carry to another device in [dashboard preferences](/dashboard/preferences).

## Bundled themes

The pickers group bundled and custom themes. Search by name or description to narrow the list. A dashboard uses Studio until you or [the app](/bootcamp/dashboard) choose another theme.

| Theme | Light | Dark |
| --- | --- | --- |
| Studio | ![Studio, light appearance](/images/dashboard/themes/stacks-studio-light.webp) | ![Studio, dark appearance](/images/dashboard/themes/stacks-studio-dark.webp) |
| The Original | ![The Original, light appearance](/images/dashboard/themes/original-light.webp) | ![The Original, dark appearance](/images/dashboard/themes/original-dark.webp) |
| System Cleaner | ![System Cleaner, light appearance](/images/dashboard/themes/system-cleaner-light.webp) | ![System Cleaner, dark appearance](/images/dashboard/themes/system-cleaner-dark.webp) |
| Limestone | ![Limestone, light appearance](/images/dashboard/themes/stacks-limestone-light.webp) | ![Limestone, dark appearance](/images/dashboard/themes/stacks-limestone-dark.webp) |
| Claywork | ![Claywork, light appearance](/images/dashboard/themes/stacks-claywork-light.webp) | ![Claywork, dark appearance](/images/dashboard/themes/stacks-claywork-dark.webp) |
| Rainwash | ![Rainwash, light appearance](/images/dashboard/themes/stacks-rainwash-light.webp) | ![Rainwash, dark appearance](/images/dashboard/themes/stacks-rainwash-dark.webp) |
| Ink and Signal | ![Ink and Signal, light appearance](/images/dashboard/themes/stacks-ink-and-signal-light.webp) | ![Ink and Signal, dark appearance](/images/dashboard/themes/stacks-ink-and-signal-dark.webp) |
| Orchard | ![Orchard, light appearance](/images/dashboard/themes/stacks-orchard-light.webp) | ![Orchard, dark appearance](/images/dashboard/themes/stacks-orchard-dark.webp) |
| Fanfare | ![Fanfare, light appearance](/images/dashboard/themes/stacks-fanfare-light.webp) | ![Fanfare, dark appearance](/images/dashboard/themes/stacks-fanfare-dark.webp) |
| Citrine | ![Citrine, light appearance](/images/dashboard/themes/stacks-citrine-light.webp) | ![Citrine, dark appearance](/images/dashboard/themes/stacks-citrine-dark.webp) |
| Poolglass | ![Poolglass, light appearance](/images/dashboard/themes/stacks-poolglass-light.webp) | ![Poolglass, dark appearance](/images/dashboard/themes/stacks-poolglass-dark.webp) |
| Plum Ink | ![Plum Ink, light appearance](/images/dashboard/themes/stacks-plum-ink-light.webp) | ![Plum Ink, dark appearance](/images/dashboard/themes/stacks-plum-ink-dark.webp) |
| Deep Sound | ![Deep Sound, light appearance](/images/dashboard/themes/stacks-deep-sound-light.webp) | ![Deep Sound, dark appearance](/images/dashboard/themes/stacks-deep-sound-dark.webp) |
| Copper Ember | ![Copper Ember, light appearance](/images/dashboard/themes/stacks-copper-ember-light.webp) | ![Copper Ember, dark appearance](/images/dashboard/themes/stacks-copper-ember-dark.webp) |
| Violet Circuit | ![Violet Circuit, light appearance](/images/dashboard/themes/stacks-violet-circuit-light.webp) | ![Violet Circuit, dark appearance](/images/dashboard/themes/stacks-violet-circuit-dark.webp) |

## Create or edit a theme

- Select **New theme** to start with The Original or **Duplicate** to start with an existing theme. Bundled themes can be duplicated.
- Make changes in the editor. You can see colors and layout in the dashboard while you edit. Dark and light palettes each have their own fields. Contrast warnings show which foreground and background combinations fall below a 4.5:1 ratio.
- Choose **Save theme** to keep the changes, or **Cancel** to restore your saved appearance.
- In **Custom themes**, choose **Edit** to revise a saved theme, **Export theme** to download its JSON, or **Delete theme** to remove it. Any side using a deleted theme returns to the dashboard's default theme.
- Choose **Import theme** to open a JSON file or **Paste JSON** to enter it directly. An import can be up to 16,384 bytes. Importing a custom theme with an existing ID replaces that theme. Give the import a unique ID to keep both. You can keep up to 24 custom themes.

## Theme file format

A theme is a JSON object. Both palettes must provide all the color fields listed below. The import validator accepts six-digit hexadecimal colors such as `#ffffff` and normalizes them to lowercase.

| JSON field | Editor label | Accepted value |
| --- | --- | --- |
| `version` | Generated | `1`. |
| `id` | Generated | At most 48 lowercase letters, digits, and hyphens. Begin with a letter. Hyphens must separate nonempty groups. A custom theme cannot use a bundled ID. |
| `name` | Name | Nonblank string, at most 64 characters before trimming. |
| `description` | Description | Optional string, at most 180 characters before trimming. |
| `layout` | Layout | `flush` or `inset`. |
| `navigation` | Navigation | `plain`, `tiles`, `badges`, or `sections`. `badges` colors every sidebar badge with the theme's accent, and draws the page's cards as borderless washes. |
| `overview` | Overview | `panel` or `immersive`. Defaults to `panel` when omitted. |
| `radius` | Corner radius (px) | Integer from 0 to 24. |
| `light` | Light palette | Object with every palette field. |
| `dark` | Dark palette | Object with every palette field. |

| Palette field | Editor label | Accepted value |
| --- | --- | --- |
| `window` | Window frame | Six-digit hex color. |
| `canvas` | Page background | Six-digit hex color. |
| `surface` | Cards and dialogs | Six-digit hex color. |
| `surfaceMuted` | Subtle card background | Six-digit hex color. |
| `text` | Main text | Six-digit hex color. |
| `muted` | Secondary text | Six-digit hex color. |
| `border` | Borders | Six-digit hex color. |
| `accent` | Links and focus outlines | Six-digit hex color. |
| `accentFill` | Primary button background | Six-digit hex color. |
| `accentText` | Primary button text | Six-digit hex color. |
| `heroStart` | Overview gradient start | Six-digit hex color. |
| `heroEnd` | Overview gradient end | Six-digit hex color. |
| `heroText` | Overview banner text | Six-digit hex color. |

## Adjust animation

Under **Animation**, choose **Natural** for standard timing, **Snappy** for shorter transitions, or **Off** for instant changes. Your device's reduced motion preference takes priority.
