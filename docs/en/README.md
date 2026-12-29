# ioBroker.dl-manager — user documentation

The adapter connects ioBroker to your download programs. Each program you add becomes a device, each of its
downloads a channel with its own datapoints. Everything the adapter shows comes from the program itself; the adapter
never downloads anything on its own and asks a program to delete files only when the switch _Also delete the files when
removing_ says so.

## Supported programs

| Program                        | Access                                                | What you need                                                                                                                                                                               |
| ------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JDownloader 2 (local)          | local API, port 3128                                  | In JDownloader: Settings → Advanced settings → `DeprecatedApiEnabled` on; if ioBroker runs on another computer or container, also `DeprecatedApiLocalhostOnly` off                          |
| JDownloader 2 (My.JDownloader) | the My.JDownloader cloud                              | your My.JDownloader e-mail and password — the JDownloader is picked from your account                                                                                                       |
| qBittorrent                    | Web UI, port 8080                                     | user and password of the Web UI, or an API key (qBittorrent 5.2 and newer)                                                                                                                  |
| Transmission                   | RPC, port 9091                                        | user and password if you set one; the ioBroker host must be allowed in `rpc-whitelist`                                                                                                      |
| Deluge                         | Web UI, port 8112                                     | the Web UI password                                                                                                                                                                         |
| SABnzbd                        | API, port 8080                                        | the API key (Config → General)                                                                                                                                                              |
| NZBGet                         | API, port 6789                                        | control user and password                                                                                                                                                                   |
| aria2                          | JSON-RPC, port 6800                                   | the RPC secret (`--rpc-secret`)                                                                                                                                                             |
| pyLoad                         | API, port 8000                                        | an API key (pyLoad 0.5.0b3.dev97 and newer) or user and password                                                                                                                            |
| rqbit                          | HTTP API, port 3030                                   | user and password only if rqbit runs with `RQBIT_HTTP_BASIC_AUTH_USERPASS`; rqbit answers only on 127.0.0.1 unless started with `--http-api-listen-addr 0.0.0.0:3030` (the Docker image is) |
| rTorrent                       | XML-RPC through a web server, port 8080, path `/RPC2` | the address of the web server in front of rTorrent (nginx, lighttpd, the ruTorrent image) and its HTTP login, if it asks for one                                                            |
| Tribler                        | REST API, port 20100                                  | the API key; a fixed port (`CORE_API_PORT`, or `api.http_port` in Tribler's `configuration.json`), and `api.http_host` 0.0.0.0 when ioBroker runs on another machine                        |
| Vuze                           | Web Remote plugin, port 9091                          | the plugin's user and password — as installed, the user `vuze` and the pairing access code                                                                                                  |
| µTorrent                       | Web UI, port 8080 (µTorrent Server)                   | user and password of the Web UI (Preferences → Advanced → Web UI); the ioBroker host on its list of allowed IPs, if there is one                                                            |
| Hadouken                       | JSON-RPC, port 7070, path `/api`                      | user and password of `http.auth.basic` in `hadouken.json` — admin and admin when none are set                                                                                               |
| Download Station               | DSM Web API, port 5000 (HTTPS 5001)                   | a DSM account with the right to use Download Station and without 2-step verification; only an account that manages Download Station reads and sets the upload limit                         |
| NZBVortex                      | Network API, HTTPS, port 4321                         | Preferences → Remote → Web interface on, and the API key; ioBroker's address on its IP whitelist, if that is on                                                                             |
| Freebox                        | Freebox OS API, HTTPS, `mafreebox.freebox.fr`         | nothing to type: saving the card asks the Freebox for access, and you confirm it on the Freebox's display — from the Freebox's own network                                                  |

**About the JDownloader local API:** it has no password. Anyone in the network who reaches the port can change
JDownloader's settings or shut it down. Use it only when JDownloader runs on the ioBroker host or in the same Docker
network; otherwise use My.JDownloader.

**About NZBVortex:** it speaks HTTPS with a self-signed certificate of its own, which the adapter accepts without
checking it. With SSL switched off in NZBVortex, switch HTTPS off on its card too.

**About the Freebox:** keep `mafreebox.freebox.fr` as host — the adapter checks the Freebox's certificate against Free's
own root certificates, and it holds for that name, not for the box's IP address. With HTTPS switched off, the Freebox
answers on port 80. The access the Freebox grants is stored encrypted like a password. If the app _ioBroker dl-manager_
lacks the right to the downloads, grant it in Freebox OS (Paramètres de la Freebox › Gestion des accès › Applications)
and switch its card off and on. If you removed the app on the Freebox, tick _Pair with the Freebox again_ in the card's
dialog and confirm on the display once more.

## Setup

1. Install the adapter and open the instance settings. The programs are cards of the device manager; they appear while
   the instance runs.
2. Press **+**, choose the program. Its dialog asks only for what this program needs: a name, the address and port
   (empty = the program's default) and its login. For JDownloader choose _Local network_ or _Through My.JDownloader_;
   with My.JDownloader you log in and pick your JDownloader from a list.
3. Apply. The program appears as a card and as a device under `dl-manager.0` at once — the instance does not restart.
   The name is only the label of the card and the device. The object ID is given by the adapter: the program and the
   machine it runs on (`qbittorrent-nas`, `transmission-192-168-1-20`; for `localhost` the name of the ioBroker host),
   for My.JDownloader the last four characters of the account's id for that JDownloader (`jdownloader-7f11`). A second
   program on the same machine gets its port, then a counter. The ID never changes afterwards — not on a new name, a new
   address or a switch between local and My.JDownloader — so rooms, functions and scripts keep working. The card's
   details show it.
4. The test button on the card asks the program once and shows its version or the reason it cannot be reached.

Every program can be added as often as you like. A second entry for the same program — the same address, or the same
JDownloader of a My.JDownloader account — is refused. The switch on a card turns a program off without deleting its
device; delete removes the device, never a file. The programs are stored in `programs.json` in the instance's data folder
(`iobroker-data/dl-manager.0/`, part of every ioBroker backup), not in the object tree; passwords and API keys are
encrypted with the installation's secret.

## What you find in the object tree

- `info.*` — how many programs are configured and reachable.
- `summary.*` — over all programs: whether any download is active, total speeds, a switch that pauses every program;
  `summary.last.*` the last finished and the last failed download (with time).
- `<program>-<piece>.*` — the program: reachable, reason, version, speeds, limits, free space, pause switch, an input
  to add a link, counts; `last.*` its own last finished / failed download.
- `<program>-<piece>.downloads.<download>.*` — one channel per download with status, progress, size, speed, time left,
  error and the actions the program offers (pause, remove, and for some programs recheck, force start or retry).

The status is the same list for every program: queued, downloading, waiting, paused, checking, post-processing, seeding,
completed, failed.

## Which downloads the object tree shows

Two settings decide which downloads get their own channel. The program keeps every download either way, and the totals
(`summary.*`, the program's own counters and `last.finished`) always count all of them.

- **Downloads in the object tree:** _All_ (the default), _Without completed_, or _Only unfinished (no completed, no
  seeding)_ — the last one also leaves out seeding torrents. Failed downloads always stay, they need you.
- **At most this many downloads per program in the object tree:** 100 by default, 0 = all. When a program has more, the
  running ones keep their channel first, then failed, paused and waiting, queued, seeding and completed ones — the
  newest first within each group. A download that loses its channel gets it back as soon as there is room again.

Every download creates up to 15 objects whose values can change with every poll. With 0 or more than 200 downloads per
program that quickly adds up to thousands, which puts a load on the ioBroker database and slows the object tree in the
admin down. The settings page shows a warning then, and the log warns once per program when more than 200 downloads
actually stand in the tree.

## A new link while a program is paused

**A new link resumes a paused program** (off by default) decides what a link does that you write to a program's `add`
while the program is paused. Off, the pause holds for every program and the link waits until you resume it; JDownloader,
which starts on its own for every new link, is paused again right away. On, adding the link resumes the program first,
so all its downloads continue.

## Removing a download

`remove` on a download takes it off its program's list. Whether the program also deletes what it loaded for the
download — a finished download's files, an aborted or failed one's data so far — the switch **Also delete the files when
removing** decides, off by default. It sits on the settings page for every program; while it is off there, the card of
each program that can delete files has the same switch for that program alone, and while it is on, every card follows
it. The datapoints of the download are not part of it — the settings under _Deleting datapoints_ decide them.

A download its program cannot remove the way the switch says has no `remove` — it gets it back as soon as removing works
again, for example once it has finished or the switch changed:

| Program                 | What it cannot do                                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| aria2, pyLoad, rTorrent | delete files — their cards have no switch                                                                                                                                                                                    |
| SABnzbd                 | delete the files of a finished download or of one it post-processes                                                                                                                                                          |
| NZBGet                  | delete the files of a finished download or of one it post-processes; keep the files of any other one, as soon as it has fetched its NZB                                                                                      |
| Download Station        | delete the files of a fully loaded download; keep what an unfinished one loaded; remove a download that failed only after it was fully loaded, for example while extracting — it is not known what happens to the files then |

While the program still processes a loaded download, the removal waits until it is done: at SABnzbd and NZBGet during
post-processing, at Download Station while it finishes, extracts or checks it. A fully loaded download that is paused
goes on at Download Station for this. Whether the files go too is decided by the switch as it stood at the press. The log names both, the waiting and the removal. If in the end the program cannot
remove the download the way the switch says — for example because post-processing failed at NZBGet and it would delete the
files — the download stays, and the log warns with the reason. After a restart of the adapter nothing waits any more;
press `remove` again then.

## Deleting datapoints

When the adapter no longer provides a datapoint — a download left the program's list or the tree settings leave it out,
a program's card was deleted — it deletes it. Two settings at the end of the settings page decide what happens to a
datapoint you record (history, sql, influxdb) or that another adapter such as telegram uses:

- **Delete datapoints** (on by default): on, such a datapoint is deleted like any other. Off, it stays with the channel
  and device above it, and the log names it.
- **Delete the history data too** (off by default, shown only while the first setting is on): the values of the
  datapoint stored in history, sql or influxdb are deleted first. When an instance does not delete them, for example
  because it is stopped, the datapoint stays and the log names it with the reason.

A device that moves to a new ID is no deletion: its datapoints move with their values and recordings. When the move cannot
be completed, the device stays as it is and the next start goes on with it.

## Updating from 0.2

The first start of 0.3 moves the programs out of the instance settings into the adapter's program store (the instance
restarts once), encrypts their passwords and gives every program its new object ID. Each device moves with its values,
rooms, functions and aliases; a recording keeps its history under the old ID. A My.JDownloader program moves as soon
as the account has named its JDownloader's id (the first successful connection). The last finished and failed
download move into the `last` channel: `lastFinished` → `last.finished`, `lastFinishedTime` → `last.finishedTime`,
`lastFailed` → `last.failed`, `lastFailedTime` → `last.failedTime` — below every program and below `summary`.

**Update old IDs in scripts and VIS** — for example `dl-manager.0.jdownloader-cloud` → `dl-manager.0.jdownloader-7f11`
and `dl-manager.0.summary.lastFinished` → `dl-manager.0.summary.last.finished`. Do not go back to 0.2: it would not
find its programs any more.

## More

- [Every datapoint, per program](datapoints.md)
- [Frequently asked questions](faq.md)

## Error reporting

Error reporting via Sentry is active by default; what it sends and how to switch it off is described in the [Sentry section of the main README](../../README.md#sentry--error-reporting).
