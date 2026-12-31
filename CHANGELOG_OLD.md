# Older changes

## 0.3.0 (2026-09-29)

- Fixed: saving a program card no longer hangs, and the settings page can no longer undo a change made on a card
- Changed: a change on a card applies at once without restarting the adapter; passwords are no longer kept in plain text
- Changed: device IDs follow the program and machine (My.JDownloader: its id) and never change; the name is a label
- Changed: the last finished and failed download moved into a `last` channel below each program and the summary
- Changed: the card shows the object ID in its details and has no pause switch; the `paused` datapoint stays
- Fixed: a JDownloader renamed in its own settings keeps its My.JDownloader connection

## 0.2.0 (2026-09-29)

- New: programs are set up as cards — a dialog with only the program's fields, and test, pause and on/off on every card
- New: for My.JDownloader you pick the JDownloader from a list of your account after logging in
- New: a second entry for the same program (same address, or same My.JDownloader device) is refused
- Changed: switching a JDownloader between local and My.JDownloader keeps its rooms and functions
- Fixed: a download that showed up again could show empty values until something about it changed

## 0.1.0 (2026-09-29)

- New: first release — JDownloader 2, qBittorrent, Transmission, Deluge, SABnzbd, NZBGet, aria2 and pyLoad in one instance, with one channel per download

## 0.0.1 (2026-09-29)

- Changed: placeholder on npm that reserves the package name — install the first release instead
