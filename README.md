# Pinned Tabs Sync

Chromium extension that syncs your pinned tabs, and their order, across your devices.

It stores one entry per pinned site in `chrome.storage.sync`, so it rides on your browser's own sync. Nothing is sent anywhere else.

## Requirements

Chrome sync must be on, signed in to the same Google account on every device. Plain Chromium has no sync unless you add a sign-in setup, so the extension would only work locally there.

## Install

1. Download the latest zip from [Releases](https://github.com/FarzadHayat/pinned-sync/releases) and unzip it.
2. Open `chrome://extensions` and turn on Developer mode.
3. Click "Load unpacked" and pick the unzipped folder.
4. Repeat on each device.

## How it works

- Pinning a tab adds its site. Unpinning or closing it removes the site on your other devices (they unpin, they never close tabs).
- Sites are tracked by origin, so browsing inside a pinned tab never changes it. Pages on `www.google.com` are tracked per app (`/maps`, `/finance`, ...).
- Two pins on the same site count as one.
- Pinned tabs are recognized after a browser restart, even when the site redirects (for example to a login page on another domain), so they are not opened twice.
- Incognito is not used.

## Limits

- `chrome.storage.sync` allows about 8KB per entry and 100KB total, which fits dozens of pins.
- If two devices change the same site at the same moment, the last write wins.
- A device offline for over 30 days can bring back a pin you removed.

## Privacy

Only the site address (and first path segment on `www.google.com`) of each pinned tab, plus their order, is saved to your own browser sync storage. No server, analytics, or third party is involved.

## License

MIT
