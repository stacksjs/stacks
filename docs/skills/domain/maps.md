---
title: "Maps skill"
description: "Use when geocoding an address, adding address typeahead, reverse geocoding a point, verifying a delivery address, or choosing a geocoding provider (MapsHQ, Nominatim, Photon). Covers @stacksjs/maps (the Geocoder facade and drivers), config/maps.ts, MAPS_DRIVER, and commerce delivery geocoding."
---
# Maps

`stacks-maps` · Native Stacks · model-invoked

Use when geocoding an address, adding address typeahead, reverse geocoding a point, verifying a delivery address, or choosing a geocoding provider (MapsHQ, Nominatim, Photon). Covers @stacksjs/maps (the Geocoder facade and drivers), config/maps.ts, MAPS_DRIVER, and commerce delivery geocoding.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Choosing the provider
- Commerce
- Testing
- Gotchas

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-maps
```

Source: [`stacks-maps/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/defaults/ai/skills/stacks-maps/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-maps/SKILL.md`. See [Using skills](/skills/using).
