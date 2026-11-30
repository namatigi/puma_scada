# Moviclone

A Rust + web re-implementation of a Movicon.NExT-style SCADA/HMI: one typed
project model in small TOML files, a validating build step, and a single runtime
process that runs the Modbus drivers, historian, alarm engine, operator HMI and a
browser-based designer (studio). Operators and engineers coming from Movicon NExT
find the same layout and vocabulary; everything is drawn and named by us.
Background and design: [docs/movicon-next-architecture.html](docs/movicon-next-architecture.html).

![Manifold in the HMI](docs/screenshots/integration-hmi-manifold.png)

## Run the demo

```powershell
.\scripts\run-demo.ps1
```

This builds the release binaries, checks `demo/oxoafrica` with `movi build`, and
runs it with the Modbus simulator and the studio API:

- HMI: http://127.0.0.1:8080/hmi/ (Manifold, FM_01…FM_04 panels, trend screens, alarms)
- Studio: http://127.0.0.1:8080/studio/ (edit, Ctrl+S, the running HMI reloads)

Both ask you to sign in (one sign-in covers both). On the first visit there are
no users yet: open the HMI or the studio on the machine the runtime runs on and
create the administrator there (see *Users and sign-in*).

Options: `-Listen 0.0.0.0:8080` for tablets on the LAN, `-HmiGuest` (watch the
HMI without signing in, e.g. a wall display), `-NoBuild`, `-Fresh` (empty
history and alarm journal). What the demo changes compared with the
imported project, and why its alarms fire, is in [demo/README.md](demo/README.md).

By hand (bash):

```bash
. scripts/env.sh
cargo run --release -p moviclone-rt -- demo/oxoafrica --simulate --studio --web web --data demo/data
```

`moviclone-rt <project> [--listen 127.0.0.1:8080] [--simulate] [--studio] [--web web] [--data <dir>] [--allow-errors]`

| Option | Meaning |
|---|---|
| `--simulate` | start the Modbus simulator on a free local port and point every modbus-tcp driver at it (project files unchanged) |
| `--studio` | mount `/api/studio/…`; saves are applied to the running project (see *Hot reload*) |
| `--hmi-guest` | anyone who reaches the HMI may watch it without signing in; writes and alarm actions still need an operator |
| `--data` | historian database and alarm journal/state (default `<project>/data`) |
| `--allow-errors` | start, and apply studio saves, even when `movi build` would report errors |
| `--features mssql` (build) | forward history and data-logger rows to SQL Server (secrets via `MOVICLONE_SECRET_<NAME>`) |

`RUST_LOG` sets the log level (default `info,tokio_modbus=warn`). Ctrl+C stops
cleanly: WebSocket sessions close, the historian commits its last batch, the alarm
engine saves its state, drivers disconnect.

## Status

| Phase | Scope | Status |
|---|---|---|
| 1 | Importer (`.UFProject`, tags, drivers, screens, data config) and typed model, `movi build` validation and Modbus poll plan | done |
| 2 | Runtime core: Modbus TCP driver, simulator, tag store, HTTP/WebSocket gateway | done |
| 3 | Operator HMI (`web/hmi`) and shared renderer/symbol library (`web/shared`) | done |
| 4 | Historian (redb store-and-forward, trends, history tables, optional SQL Server forwarding) and ISA-18.2 alarm engine | done |
| 5 | Studio (`web/studio` + `crates/studio`), integration in one runtime with hot reload, demo, end-to-end tests | done |

## Architecture

```text
                      browser: /hmi/  /studio/  (plain ES modules, no build step, works offline)
                                   │  REST + one WebSocket (docs/PROTOCOL.md)
┌──────────────────────── moviclone-rt (one process) ─────────────────────────────┐
│ RouterSwitch ─► gateway (bundle, values, write, diagnostics, /ws, static files) │
│                  ├─ /api/studio/…   studio: validated, atomic TOML saves ──┐    │
│                  └─ /api/history…, /api/alarms… ─► RouterSwitch ─► services│    │
│                                                                             │    │
│ core:      TagStore ◄── Modbus TCP drivers ◄──► devices or simulator        │    │
│ services:  historian (redb, data/historian)  alarm engine (data/alarms)     │    │
│ reload:    studio save ─► reload project ─► smallest restart ◄─────────────┘    │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### Crates

| Crate | Purpose |
|---|---|
| `crates/model` | serde types for the project folder, load/save; the JSON bundle is `Project` |
| `crates/check` | cross-file validation (`E…` errors, `W…` warnings, `N…` notes) and the Modbus poll planner |
| `crates/import-movicon` | reads `.UFProject`, `Server.UFUAServer`, driver settings and the screen file family |
| `crates/movi` | the CLI: `import`, `build [--plan]`, `bundle` |
| `crates/tagdb` | in-memory tag store: value/quality/timestamp per tag, change bus, write routing |
| `crates/driver-modbus` | Modbus TCP client: planned block reads, typed decode, writes (FC5/6/15/16/22), per-station back-off |
| `crates/sim` | Modbus TCP simulator modelling a loading manifold (flow, density, temperature, totals, pressure) |
| `crates/gateway` | axum HTTP + WebSocket server: bundle, values, writes, diagnostics, batched live values, static files |
| `crates/historian` | store-and-forward journal on redb, downsampled trend queries, history tables, data loggers, SQL Server forwarder (`mssql` feature) |
| `crates/alarms` | ISA-18.2 alarm engine: conditions, delay, deadband, ack, shelving, notes, journal, persisted state, alarm emails (SMTP over rustls) |
| `crates/studio` | studio backend: read/write project files with validation and atomic writes |
| `crates/automation` | events (edge-triggered commands), schedulers (time of day), recipes (value sets in `data/recipes`), printable reports (`data/reports`); `/api/recipes…`, `/api/reports…` |
| `crates/opcua` | OPC UA server (IEC 62541) on the pure-Rust `async-opcua` stack: tags as variables, read, subscribe, write, HMI users |
| `crates/auth` | users, roles and sign-in sessions for the HMI and the studio (`users.toml`, Argon2id, `/api/auth/…`), and the audit trail (`data/audit`, `/api/audit`) |
| `crates/rt` | the `moviclone-rt` binary/library: wires everything together, hot reload, end-to-end tests |

### Web

| Folder | Purpose |
|---|---|
| `web/shared` | renderer (SVG screens, rotation, quality/stale states, flow animation), symbol library drawn in code, WebSocket client, trend, history table, alarm list, theme |
| `web/hmi` | operator runtime: auto-hiding top bar with alarm banner, floating panels for small screens, screen navigator, alarm page, recipes & reports page, touch/zoom, `?mock` offline mode |
| `web/studio` | designer in the Movicon NExT layout: Project Explorer, tabbed documents, screen editor (snap, guides, align, undo/redo), property grid, ToolBox, Symbol Library, tags/alarms grids, Problems, Ctrl+K palette, live values on the canvas; see *Studio canvas* |

### Hot reload (studio saves)

Every studio save bumps a reload counter. The runtime waits until saves pause for
400 ms, re-reads the project from disk, checks it, and applies the smallest
restart that is correct:

| What changed | What happens |
|---|---|
| screens, project settings | served project swapped; drivers, historian, alarms keep running |
| alarms, automation, historians, data loggers, databases | historian, alarm engine and automation restart on the same tag store; their journals, recipe sets and reports are kept; drivers keep running |
| tags or drivers | new tag store, drivers (and simulator) start, the gateway switches over, the old drivers stop; historian and alarm engine restart |

Clients always get `{"type":"reload"}` and refetch `/api/bundle`; after a tag or
driver change their WebSocket is also closed and they reconnect. A project that
does not load, or has check errors without `--allow-errors`, is not applied: the
runtime keeps the previous version and logs why (the studio shows the same
diagnostics). Details: `crates/rt/src/reload.rs`.

## Project layout

```text
project.toml          name, site (depot, shown in the HMI top bar), main screen, sampling, report names, origin
tags.toml             [[tag]] name, type, access, address, historian
alarms.toml           [[alarm]] name, tag, when, limit, deadband, delay_s, severity, message
automation.toml       [[event]] [[recipe]] [[report]] [[schedule]], each with its [[….command]] list
texts.toml            languages, default, [text.<Id>] one entry per language
data.toml             [[database]] [[historian]] [[logger]]
drivers/<name>.toml   one driver instance (modbus-tcp: host, stations)
screens/<name>.toml   one screen: size, background, [[element]] …
```

Passwords can't be stored in these files: `password` only accepts a
`secret://name` reference (resolved from `MOVICLONE_SECRET_<NAME>`), and anything
else fails to load.

## Studio canvas

Besides selecting, moving, resizing and rotating (with snap, smart guides,
align and undo/redo), the screen canvas lets you:

| Do | How |
|---|---|
| **Test the screen** | F9, *Test* under the canvas, or Design › Test the Screen. The screen runs against the live runtime: values update, entry fields and buttons write (as the signed-in user), buttons that open screens open them, also in Test mode. Editing is off; Esc stops. |
| **Draw a pipeline** | P, or *Pipe*. Click to add bends (Shift: 45° steps), double-click or Enter to finish, Backspace removes the last bend, Esc cancels. |
| **Shape a pipeline** | Select it: drag a bend to move it, drag a **+** between bends to add one, double-click a bend to remove it, or right-click › Add a Bend Here. |
| **Edit text in place** | Double-click a text or button (or F2), type, Enter. |
| **Bind tags from the canvas** | Right-click a display, pipe, symbol or trend › Bind a Tag… (or Add a Pen… on a trend); or drag a tag from the Tag Browser onto it. |
| **Add things where you click** | Right-click on empty canvas › Paste Here, Add a Text / Display / Button Here, Draw a Pipeline. |
| **See live values** | Hover an object: its tags, live values, quality and age, and what clicking it does. |
| **Pan and zoom** | Space+drag or the middle mouse button pans; Ctrl+wheel zooms at the pointer. |

## Screen objects

The ToolBox has, besides texts, displays, buttons, pipelines, symbols, trends,
history tables and alarm windows:

| Group | Objects |
|---|---|
| Basic shapes | rectangle (rounded corners), ellipse, line, polygon, each with an optional text; image (a URL, a path the runtime serves, or a picture of up to 300 KB stored in the screen) |
| Controls | slider (drag or arrow keys write a number), switch (toggles a bool), combo box (choosing an entry writes its value) |
| Gauges | gauge (dial, needle, coloured bands), bar graph (up, down, left or right, colour by band), chart (current values of several tags as bars) |
| Advanced | clock (digital with a format such as `dd/MM/yyyy HH:mm:ss`, or analog), alarm banner (newest active alarm of an area; click opens the alarm page), embedded screen (another screen drawn inside, live) |

Controls write through the same path as displays and buttons, so they need a
writable tag and an operator (`W106` warns about read-only tags).

## Object animations, styles and access levels

Every object has a **Style** (background, border, font family, size, bold,
italic, text colour, alignment) and can be animated from an **expression**: a
tag name or a formula such as `FM_01_MassFlow > 1 and not FM_01_Alarm`
(`and or not`, `== != < <= > >=`, `+ - * / %`, `abs min max round floor ceil
clamp`; the same grammar in the browser and in the project check). In the
Properties panel, or in the screen file:

```toml
[element.animation]
visible = "Tank1_InService"                 # shown only while true
blink = "Tank1_Level > 95"                  # blinks while true
enable = "FM_01_Mode == 'manual'"           # clickable only while true
colors = { value = "Tank1_Level", target = "fill", steps = [{ at = 0.0, color = "#2e7d32" }, { at = 90.0, color = "#c62828" }] }
bar = { value = "Tank1_Level", min = 0.0, max = 100.0, direction = "up" }
move = { value = "Crane_Pos", min = 0.0, max = 100.0, dx = 400.0, dy = 0.0 }
rotate = { value = "Fan_Speed", min = 0.0, max = 1500.0, from = 0.0, to = 360.0 }
scale = { value = "Level", min = 0.0, max = 100.0, from = 0.5, to = 1.0 }
opacity = { value = "Level", min = 0.0, max = 100.0, from = 0.2, to = 1.0 }
text = { value = "Pump_Run", map = { true = "Running", false = "Stopped" } }
```

`access = "engineer"` on an object lets only engineers (and administrators)
click it or type into it; `viewer` opens it to everyone signed in (navigation
buttons). The server still requires an operator for every write. Tags used in
expressions are subscribed, shown in *Where used* and follow tag renames.

## Texts in several languages

`texts.toml` (Project Explorer › *Texts*) holds the project's texts per
language. Write a text, button caption, switch or list text, or alarm message
as `@Id` and it is shown in the operator's language; the HMI's top bar gets a
language picker when there are two or more languages (remembered per browser),
and the studio canvas previews any language.

```toml
languages = ["en", "sw", "fr"]
default = "en"

[text.Start]
en = "Start"
sw = "Anza"
fr = "Démarrer"
```

## Operations

| | |
|---|---|
| **Audit trail** | Every write (HMI, OPC UA, events and schedules), alarm acknowledgement, note and shelving, recipe set saved, applied, captured or deleted, report, studio save, sign-in (also refused ones), sign-out, password change and user change is recorded in `data/audit/<yyyy-mm>.jsonl` with who, when and the result. Engineers read it in the HMI (*Recipes & reports* › *Audit trail*, `#!audit`) or at `GET /api/audit`. |
| **Alarm notes** | *Note…* on an alarm (or a `comment` with an acknowledgement) adds the operator's note to the alarm journal. |
| **Alarm emails** | `[email]` in `project.toml` (below) mails activated (and, if asked, cleared) alarms of a severity and area to people; events within 5 s are batched per recipient. Sent and failed mails are in the audit trail. |
| **Engineering units and scaling** | A tag's `unit` is shown by displays that have none of their own. `scale = { raw_min = 0.0, raw_max = 27648.0, eng_min = 0.0, eng_max = 150.0 }` turns raw device values into engineering values (writes go back raw); OPC UA serves scaled tags as Double. Tags List columns *Unit* and *Scale*. |
| **Statistics** | `GET /api/history/stats?tags=A,B&from=…&to=…`: minimum, maximum, average, count and last value of every recorded sample. |
| **Schedulers** | Project Explorer › *Schedulers* (see *Automation*). |

```toml
[email]
server = "smtp.example.com"
port = 587                       # starttls; security = "tls" for 465, "none" for a trusted relay
from = "SCADA Kurasini <scada@example.com>"
username = "scada@example.com"
password = "secret://smtp"       # from the environment variable MOVICLONE_SECRET_SMTP

[[email.notify]]
to = ["shift-lead@example.com"]
severity = "high"                # high and critical
area = "Manifold"                # optional
cleared = true                   # also when they clear
```

## Desktop app (Windows, macOS)

[`desktop/`](desktop/README.md) packages the studio, the HMI and the runtime
as one installable program (Tauri): a launcher with recent projects, Open,
New and Import Movicon.NExT, the studio in the app's window, the HMI in a
second window, the simulator on or off from the Runtime menu, and the HMI
served to tablets on the network if wanted. Installers
(`.msi`, setup `.exe`, universal `.dmg`) come from the *Desktop installers*
GitHub Actions workflow when a `v*` tag is pushed.

## Depot projects (only the meters on site)

A depot's SCADA is built from the OXOAFRICA project with only the flow meters
the depot has: the desktop app's first-start setup asks for the depot name and
the meters, or from the command line:

```powershell
.\target\release\movi.exe site --list
.\target\release\movi.exe site --depot "Kurasini Depot" --meters gasoline,gasoil -o D:\Projects\Kurasini
```

[`demo/site-template.toml`](demo/site-template.toml) says what belongs to each
meter (HFO FM_01, Gasoil FM_02, JET A-1 FM_03, Gasoline FM_04): its tags,
panel and trend screens, alarms, historian, logger, Modbus station and its line
on Manifold. The chosen meters keep their place in the existing layout; the
others are left out, and the remaining *Trend & Log* buttons move down. Meters
keep their numbers, so the Modbus unit ids still match the devices. The depot
name goes into `project.toml` (`site`) and leads the HMI's top bar; it can be
changed in the studio (Project Settings › Site / depot).

## Automation (events, schedulers, recipes, reports)

`automation.toml` holds what runs on the runtime by itself and what operators
use from the HMI's **Recipes & reports** page (top bar, document icon;
`#!recipes`, `#!reports`). The studio edits it under *Events*, *Recipes*,
*Reports* and *Schedulers* in the Project Explorer.

| Item | What it does |
|---|---|
| `[[event]]` | runs its commands when a tag *changes*, *becomes-true/false*, *rises-above*, *falls-below* or *equals* a `limit` (on the edge, once) |
| `[[schedule]]` | runs its commands at `at = "HH:MM"` (the runtime computer's local time) on `days` (empty: every day) |
| `[[recipe]]` | a group of writable tags (`[[recipe.field]]`); operators save named value sets, apply one (writes every field), or capture the current values |
| `[[report]]` | a printable page with each tag's value and unit and, with `history_hours`, its minimum, average and maximum from the historian |

Commands are the ones buttons use: `write-tag`, `report`, and `recipe` (`op =
"show" | "apply" | "save-current"`, `set = "…"`). On the server, `open-screen`
and `show` do nothing (check warning W080). Value sets are kept in
`data/recipes/<recipe>.json`, generated reports in `data/reports/` (the newest
200 per report). The demo has one report per meter, an event that prints it
when that meter's loading ends (mass flow falls below 1), a 06:00 scheduler
that prints all of them, and a *Batch targets* recipe. A depot project built
for fewer meters keeps only their parts.

## OPC UA server

The runtime can serve the project's tags over OPC UA (IEC 62541, the OPC
Foundation's open standard), so other SCADA, MES, historians or a test client
such as UaExpert can browse, read, subscribe to and write them. Turn it on in
the studio (*Project Settings* › *OPC UA server*) or in `project.toml`:

```toml
[opcua]
listen = "0.0.0.0:4840"     # every network card; "127.0.0.1:4840" for this computer only
# host = "scada-pc"         # the name clients use in endpoint URLs (default: this computer's name)
# anonymous = true          # browse and read without signing in (never write)
# allow_unencrypted = true  # also offer security None (anonymous only, never passwords)
# trust_all_clients = true  # skip the client certificate check below
```

| | |
|---|---|
| Address space | `Objects/<project>/Tags/<tag>`, node ids `ns=<urn:moviclone:project:<name>>;s=<tag>`, with the tag's OPC UA data type, description, value, status (Good, Uncertain, BadNoCommunication; bad samples carry no value) and source time |
| Services | browse, read, subscriptions (monitored items get every change), write; the core server objects (ServerStatus, namespaces, diagnostics for engineers) |
| Security | Basic256Sha256, Aes128-Sha256-RsaOaep and Aes256-Sha256-RsaPss, sign and encrypt; the unencrypted endpoint only with `allow_unencrypted` |
| Users | the HMI's users (*Users and sign-in*): viewers read and subscribe, operators and above also write; wrong passwords count towards the same lock-out |
| Writes | only tags with `access = "read-write"` or `"write"`; a write to a device tag answers once the device confirms it (or with its error), and is logged with the user |
| Certificates | the server's certificate is created on first start in `data/opcua/pki/own`. A client that connects for the first time is refused and its certificate lands in `data/opcua/pki/rejected`: move the file to `pki/trusted` to let that client in |

Changing `[opcua]` restarts only the services (historian, alarms, automation
and the OPC UA server). To try it from the command line:

```powershell
$env:MOVICLONE_OPCUA_USER = "operator1"; $env:MOVICLONE_OPCUA_PASSWORD = "…"
cargo run -p moviclone-opcua --example read -- opc.tcp://localhost:4840/ FM_01_MassFlow FM_01_Density
```

The demo project has no `[opcua]` table, so nothing listens until you add one.

## Users and sign-in

The HMI and the studio need a signed-in user; one sign-in covers both (a cookie
for the whole site). Each user has a role, and each role includes the ones above it:

| Role | HMI | Studio |
|---|---|---|
| `viewer` | watch screens, trends and alarms | open the project read-only |
| `operator` | also write values (entry fields, buttons) and acknowledge or shelve alarms | read-only |
| `engineer` | as operator | also save screens, tags, alarms and project settings |
| `admin` | as operator | also add and remove users, set roles and reset passwords (Tools › Manage Users, or Users in the Project Explorer) |

The server checks the role on every request and every WebSocket write; the
pages only grey out what the role cannot do. The alarm journal records the
signed-in user for every acknowledgement and shelving, and the log names the
user of every write and save.

With `--hmi-guest` (`-HmiGuest` in the demo script) anyone who reaches the HMI
may watch it without signing in, e.g. a wall display; the top bar then shows
*Sign in*, and writing or acknowledging asks for an operator.

Users live in `users.toml` in the runtime's **data folder** (`--data`, default
`<project>/data`), not in the project, so they never travel with the project and
a project save cannot change them. Passwords are stored only as Argon2id hashes.

- **First administrator**: while there are no users, the HMI and the studio
  offer to create one, but only to a browser on the machine the runtime runs on
  (loopback). From elsewhere they say to do that, or to use `movi users`.
- **Sessions**: an `HttpOnly`, `SameSite=Strict` cookie, ended after 8 hours
  without activity, by Sign Out, or when the runtime restarts. Activity is
  opening a page, writing, acknowledging and saving; watching an open HMI is
  not, so an unattended HMI signs itself out (or drops to watching, with
  `--hmi-guest`). When a session ends while someone is working, the page asks
  them to sign in again and keeps its state (the studio keeps unsaved edits).
- **Wrong passwords**: after 5 in a row a name is locked for 30 seconds.
- **Changes apply at once**: a new role, a removed user or a password reset takes
  effect on the user's next request; a reset password ends their other sessions.
- Every save is logged with the user who made it.

From the command line (for scripts, or a forgotten administrator password; works
while the runtime runs):

```powershell
.\target\release\movi.exe users list --data demo\data
.\target\release\movi.exe users add kim --role engineer --data demo\data
.\target\release\movi.exe users passwd admin --data demo\data
.\target\release\movi.exe users role kim viewer --data demo\data
.\target\release\movi.exe users remove kim --data demo\data
```

`add` and `passwd` ask for the password twice without echoing it
(`--password-stdin` reads one line from standard input instead).

## Other commands

```powershell
. .\scripts\env.ps1                 # puts cargo and MSYS2 binutils on PATH (this machine)
cargo build --release
.\target\release\movi.exe import "C:\path\to\Project.UFProject" -o out\project
.\target\release\movi.exe build out\project --plan
.\target\release\movi.exe bundle out\project -o bundle.json
```

`movi import` writes the project plus `IMPORT-REPORT.md` (every assumption,
problem and skipped item) and `secrets.example.toml` (secrets to provide).
`movi build` resolves every reference, prints diagnostics and the Modbus poll
plan, and exits non-zero on errors (`--deny-warnings` makes warnings fail too).

## Tests

```bash
. scripts/env.sh
cargo test --workspace                  # unit, integration and end-to-end tests
cargo clippy --workspace --all-targets
```

- `crates/rt/tests/e2e.rs` starts the whole runtime with the simulator on
  ephemeral ports and checks: bundle and static pages, WebSocket values with good
  quality, a coil write round trip, history points and history tables, an alarm
  activating and being acknowledged (WebSocket feed, REST, journal on disk), and
  studio saves of a screen, the alarms and the tags each triggering
  `{"type":"reload"}` with the right restart (and a broken save not being applied).
- Browser tests: `web/shared/tests.html` and `web/studio/tests.html` (serve `web/`
  and open them; the page title shows PASS/FAIL).
- `cargo test -p moviclone-import-movicon` imports the synthetic project in
  `crates/import-movicon/tests/fixtures/Mini`; set `MOVICON_PROJECT` to also
  import a real one.

## What the importer maps

| Movicon | Moviclone |
|---|---|
| `UFUATag` + `DynamicSettings` (`Station=…\|LinkType=…\|FC=…\|SA=…`) | `[[tag]]` with a typed `address`; FC codes from `ModbusTCP.FunctionCodes`, LinkType from `DriverCodeBase` |
| `ModbusTCP.drvSettings` channel + stations | `drivers/<channel>.toml` |
| historian / data-logger connection strings | `[[database]]` with `secret://` password, plus `[[historian]]` / `[[logger]]` |
| `Screen/*.xaml` + `.xaml.Settings` + `.svg` + `.controls` + `.references` + `.commands` | `screens/<name>.toml` (labels, displays, buttons, pipelines, symbol placeholders, click commands) |

Not imported yet: alarms, events, scheduler, recipes, users, logic, report
layouts (names only), symbol graphics (encrypted by Movicon; replaced by our own
symbol library through `web/shared/symbol-map.json`), trend controls.

## Known gaps

- **Security**: users sign in to the HMI and the studio (see *Users and
  sign-in*). Bind to `127.0.0.1` or a trusted network all the same. Access is per
  role, not per screen or tag (Movicon's per-object access levels are not
  imported). No TLS on the HTTP server, so passwords and
  session cookies cross the network in clear text unless a TLS reverse proxy
  sits in front; behind a proxy on the same machine every request looks local,
  so create the first administrator before exposing it. Pages from other sites cannot
  write, acknowledge or edit through an operator's browser: state-changing
  requests and WebSocket upgrades with a foreign `Origin` get 403, and `/api/`
  bodies must be `application/json`. Behind a reverse proxy with another host
  name, list it in `MOVICLONE_ALLOWED_ORIGINS` (comma-separated, e.g.
  `https://scada.example.com`).
- **OPC UA**: a server only (no OPC UA client driver yet). Tags only: no
  Alarms & Conditions, no historical access, no methods; certificates are
  trusted by moving files (no studio page for it yet).
- **Drivers**: Modbus TCP only. A device that rejects a merged block read is not
  split into single reads automatically.
- **Hot reload**: any tag change (even a description) restarts drivers and the
  simulator (the tag store is indexed by the tag list); simulator totals restart.
  Hand edits of the TOML files are not picked up until the next studio save or a
  restart (no file watcher).
- **History**: only a SQL Server forwarder (feature `mssql`, untested against a
  real server here); the SQL table layout is our own, not Movicon's.
- **Studio**: existing drivers are edited (connection, poll, timeout, stations)
  but not created, renamed or deleted there; historians, loggers and databases
  are read-only (no studio routes for them yet); undo of a rename spanning documents takes one step per
  document. Movicon's own animations, fonts and access levels are not imported
  (Moviclone's are set in the studio). Images larger than 300 KB need a URL.
- **HMI / imported screens**: the demo has no Base Oil (removed from the imported
  Manifold screen, see `demo/README.md`, change 3).
  Some imported displays are bound to other meters' tags as in the source project
  (e.g. the HFO display next to FM_04 shows `FM_01_Volume_Rate`, panel `FM_01`
  is titled "HFO"); `movicon:Symbol732` is a best-guess pipe.
- **Reports, events, schedulers, recipes**: Moviclone's own (`automation.toml`,
  see *Automation*); Movicon's report layouts, event and recipe objects are not
  imported. Reports are HTML pages (print or save as PDF from the browser).
  Scripts/logic are not implemented.
