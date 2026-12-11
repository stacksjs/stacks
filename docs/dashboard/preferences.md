---
title: Dashboard Preferences
description: Find out which dashboard settings follow an account and which stay in a browser.
---

# Dashboard preferences

Sign in to the same deployed dashboard from another browser to pick up the account's saved appearance and onboarding progress. A local dashboard without a sign-in uses a preference file scoped to the project on your machine.

| Preference | Where it is saved |
| --- | --- |
| Color mode, sidebar style and layout override, hidden sections, animation, app icon, desktop presence, and open at login | Account on a deployed dashboard. Project on a local dashboard. |
| Light and dark theme selection, window tint, and custom themes | Account on a deployed dashboard. Project on a local dashboard. |
| Onboarding completion or skip, and the tour version | Account on a deployed dashboard. Project on a local dashboard. |
| Collapsed or expanded sidebar state | Browser. |
| Theme editor changes before you choose **Save theme** | Current page session. |

Layout preferences are cached in the browser so the dashboard can apply them before the first paint. When a server save fails, the current browser keeps the change and retries. Another browser sees it after the save reaches the server. When the account changes, the dashboard replaces the local cache with the new viewer's preferences or clears it on sign-out.

Sidebar order uses a separate dashboard preference. Account data exports and account deletion include saved appearance, themes, and onboarding preferences. On deployed dashboards, changes require permission to reorder the sidebar.

See [dashboard themes](/dashboard/themes) for the appearance controls and [dashboard onboarding](/dashboard/onboarding) to revisit the tour.
