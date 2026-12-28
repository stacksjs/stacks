---
title: Dashboard Onboarding
description: Take the dashboard tour, add project-specific steps, and set up the first administrator.
---

# Dashboard onboarding

A new dashboard viewer sees a short tour. It opens on the first local visit or after the first sign-in on a deployed dashboard. Completing or skipping it saves that choice for the current viewer. A panel that [lists its own pages](/dashboard/client-panel) has no tour unless it lists `/onboarding`. To see it again, choose **Show onboarding** in **Settings → Appearance** or search for **Show onboarding** with **⌘K** on macOS or **Ctrl+K** on other platforms.

1. **Welcome** shows your app name and icon. A wide window also shows a live dashboard preview.
2. **Theme** lets you choose your color mode, light and dark themes, and sidebar style. Your changes apply immediately.
3. **Your app** lists enabled features and service setup. It shows install commands or setup guides where available.
4. **Devices** shows desktop and menu bar commands on a local dashboard. A deployed dashboard with a public URL shows a QR code you can scan on a phone. This step is omitted when neither option applies.
5. **Finish** shows keyboard shortcuts. Select **Open dashboard** to complete the tour.

Press **Enter** or **Space** to continue when focus is on the step heading, **Shift+Enter** to go back, or **Escape** to skip.

## Set up the first administrator

Run migrations on the deployed app, then generate a setup link from its terminal.

```bash
buddy migrate
buddy admin:setup
```

Buddy uses `DASHBOARD_URL`, then `deploy.domain` in `config/dashboard.ts`, or derives the dashboard subdomain from `APP_URL`. If you serve the dashboard at a different origin, pass `--url https://dashboard.example.com`. Open the printed link, create the administrator account, and enroll in multi-factor authentication when required. The link can be used once and expires after one hour. Keep it private and request another if it expires.

To grant the first administrator role to an existing active account, run `buddy admin:setup --email admin@example.com`. Setup is available until the first administrator exists.

## Add a step for your app

Override the dashboard's onboarding component in your project at `resources/components/Dashboard/DashboardOnboarding.stx`. Use the framework's `DashboardOnboarding.stx` as the starting point. In the override, import shared helpers from `@stacksjs/defaults` so they resolve from the project.

1. Add your descriptor to the component's step list before **Finish**. Give it a unique `id` and a `title`. Add a `when` callback if the step depends on an enabled feature. The step is included only when that callback returns true.
2. Add a template section guarded by the same ID, using the existing `step().id` and `onboarding-step` wrapper. Put your app's step content in that section. For example, guard a welcome checklist with `:if="step().id === 'checklist'"`.
3. Leave the shared heading, navigation controls and save behavior in place. Reopen onboarding and test the added step with both its visible and hidden states.

See [dashboard preferences](/dashboard/preferences) for how completion and appearance are saved.
