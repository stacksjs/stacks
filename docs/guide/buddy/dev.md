---
title: Development Server
description: "The buddy dev command starts development servers for your Stacks application with hot module replacement (HMR) and live reload capabilities."
---
# Development Server

The `buddy dev` command starts development servers for your Stacks application with hot module replacement (HMR) and live reload capabilities.

## Basic Usage

```bash
# Start the default development server
buddy dev

# Force the browser app when the project defaults to a native window
buddy dev --browser

# Open the marketing site
buddy dev --site

# Start with interactive mode to select which server to run
buddy dev -i
```

## Command Syntax

```bash
buddy dev [server] [options]
```

### Arguments

| Argument | Description |
|----------|-------------|
| `server` | Optional. Specify which target to start (`frontend`, `api`, `components`, `admin`, `dashboard`, `desktop`, `tray`, `system-tray`, `ios`, `android`, `mobile`, `native`, `docs`) |

### Options

| Option | Description |
|--------|-------------|
| `-f, --frontend` | Start the frontend development server |
| `-a, --api` | Start the API development server |
| `-c, --components` | Start the Components development server |
| `--admin` | Start the Admin Panel development server |
| `-d, --dashboard` | Alias for `--admin` (start the Admin Panel development server) |
| `-k, --desktop` | Start the desktop app development server |
| `-n, --native` | Start the app in a native Craft window |
| `-o, --docs` | Start the Documentation development server |
| `-t, --tray`, `-s, --system-tray` | Start the system tray development server |
| `--ios` | Start the iOS app in the Simulator with live reload |
| `--android` | Start the Android app on an emulator or device with live reload |
| `-m, --mobile` | Start the iOS and Android development sessions with live reload |
| `-i, --interactive` | Get prompted to select which server to start |
| `-l, --with-localhost` | Include the localhost URL in the output |
| `--browser` | Open the application in a browser instead of its configured native window |
| `--site` | Open the marketing site instead of the application |
| `-p, --project [project]` | Target a specific project |
| `--verbose` | Enable verbose output |
| `--detach` | Keep the dev servers running after this process or its shell exits. Without it a server stops when its parent goes away, so `nohup ./buddy dev --frontend &` stops at once (`stacks started with no parent to watch`); use `nohup ./buddy dev --frontend --detach &` |
| `--no-schedule` | Do not run scheduled tasks beside the dev servers |

## Platform Dev Targets

Every platform target Stacks builds also has a first-class development command:

| Target | Dev command | Production build |
|--------|-------------|------------------|
| Web (views, API, docs, dashboard) | `buddy dev` | `buddy build` / `buddy build:frontend` |
| Desktop (macOS, Windows, Linux) | `buddy dev:desktop` | `buddy build:desktop` |
| System tray (menu bar / taskbar) | `buddy dev:tray` | `buddy build:tray` |
| iOS (Simulator / Xcode) | `buddy dev:ios` | `buddy build:ios` |
| Android (Emulator / device) | `buddy dev:android` | `buddy build:android` |
| Mobile (iOS + Android) | `buddy dev:mobile` | `buddy build:mobile` |

## Available Dev Servers

### Frontend Server

Start the frontend/views development server:

```bash
buddy dev frontend
# or
buddy dev:frontend
# or
buddy dev:views
buddy dev:pages
```

### API Server

Start the API development server:

```bash
buddy dev api
# or
buddy dev:api
```

### Components Server

Start the STX components development server:

```bash
buddy dev components
# or
buddy dev:components
```

### Admin Panel Server

Start the Stacks Admin Panel development server:

```bash
buddy dev --admin
# or
buddy dev admin
buddy dev:admin
# aliases
buddy dev --dashboard
buddy dev:dashboard
```

### Desktop Server

Start the desktop application development server in a native Craft window:

```bash
buddy dev desktop
# or
buddy dev:desktop
```

Projects can set `devLaunch: 'native'` beside `appPath` in `config/app.ts` so a
plain `buddy dev` opens the application in Craft. `buddy dev --browser` keeps
the same development servers but opens the browser application instead.

### Documentation Server

Start the documentation development server:

```bash
buddy dev docs
# or
buddy dev:docs
```

### System Tray Server

Start the system tray application development server:

```bash
buddy dev:tray
# or
buddy dev:system-tray
buddy dev tray
```

### iOS Development (Simulator & Xcode)

Start the local Stacks dev server, build the Craft iOS shell against it, boot the iOS Simulator, and launch your app:

```bash
buddy dev:ios
buddy dev:ios --device "iPhone 16 Pro"
buddy dev:ios --xcode          # open the generated Xcode project instead
buddy dev:ios --no-server      # point at an already-running server
```

### Android Development (Emulator & Device)

Start the local Stacks dev server, build the Craft Android debug APK pointing at `http://10.0.2.2:<port>`, forward the port over `adb reverse`, and launch the app on a running emulator or USB device:

```bash
buddy dev:android
buddy dev:android --device emulator-5554
buddy dev:android --skip-build # install and relaunch the existing debug APK
```

### Mobile (iOS + Android)

Start both configured mobile targets alongside one shared local dev server:

```bash
buddy dev:mobile
buddy dev:mobile --ios
buddy dev:mobile --android
```

## Interactive Mode

Use interactive mode to be prompted for which server to start:

```bash
buddy dev -i
```

This presents a selection menu:

```
Which development server are you trying to start?
> All
  Frontend
  Backend
  Dashboard
  Desktop
  System Tray
  iOS
  Android
  Mobile (iOS + Android)
  Native App
  Components
  Documentation
```

## Production Servers

`buddy serve` is not a dev alias: it boots the production HTTP server, and it is
the same entry the deploy target runs as a service. Only two serve commands exist:

```bash
buddy serve      # start the production HTTP server (STX views + /api proxy)
buddy serve:api  # start the production API server
```

## Examples

### Start Frontend with Verbose Output

```bash
buddy dev frontend --verbose
```

### Start API Server for Specific Project

```bash
buddy dev:api -p my-project
```

### Start Multiple Servers

To run multiple development servers, open separate terminal windows:

```bash
# Terminal 1
buddy dev:frontend

# Terminal 2
buddy dev:api

# Terminal 3
buddy dev:docs
```

## Hot Module Replacement

STX live-updates templates and styles in the browser while the frontend server keeps running.
When a source change needs a server restart, Buddy starts the replacement before switching
traffic on the existing port. The old process keeps serving if the replacement fails to start.
After a compatible frontend worker swap, open STX pages refresh in place and keep local
state such as edited fields, focus, and scroll position.

This works for `buddy dev`, `buddy dev frontend`, and `buddy dev api`, including on Windows.
With combined `buddy dev`, a shared source change switches both servers together once both
replacements are ready.

## Pretty URLs

Stacks provides pretty HTTPS development URLs out of the box. Set the hostname
with `APP_URL` in `.env`:

```bash
APP_URL=my-project.localhost
```

`buddy dev` uses rpx and tlsx to serve:

- `<https://your-project.localhost>` instead of `<http://localhost:3000>`

Run `buddy setup:ssl` once to authorize the shared rpx daemon on ports 80 and
443 and trust its tlsx-generated local CA. This is the only interactive setup
step. A `*.localhost` name resolves to loopback automatically, so it does not
need an `/etc/hosts` entry. Other development domains can require rpx-managed
DNS or hosts-file setup.

If that one-time setup has not run, `buddy dev` detects the missing system
authorization immediately and serves `<http://localhost:3000>` for the current
session. It never waits for a hidden sudo prompt. Use
`STACKS_DEV_LOCALHOST=1 buddy dev` to request that fallback explicitly.

## Troubleshooting

### Port Already in Use

If you see an error about port being in use:

```bash
# Check which process is using the port
buddy ports

# Or use a different port in your configuration
```

### SSL Certificate Issues

Pretty URLs use a locally trusted development certificate. If your browser
shows a warning, rerun the setup:

```bash
buddy setup:ssl
```

### Server Won't Start

1. Ensure all dependencies are installed: `buddy install`
2. Check for syntax errors in your configuration files
3. Run with verbose mode: `buddy dev --verbose`

## Related Commands

- [buddy build](/guide/buddy/build) - Build for production
- [buddy test](/guide/buddy/test) - Run tests
- [buddy lint](/guide/buddy/lint) - Lint your code
