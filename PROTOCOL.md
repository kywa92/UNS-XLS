# UNS-XLS protocols and file formats

Every place where two parts of UNS-XLS, or UNS-XLS and something outside it, exchange data. Written from the code as it stood, and kept up with it since (last); where this file and the code disagree, the code is right and this file needs correcting. `test/docs.test.ts` fails when the display link's version, messages or timings change without this file changing with them.

For how the parts fit together, see [ARCHITECTURE.md](ARCHITECTURE.md).

## What is specified here

| Interface | Between | Defined in | Version | State |
|---|---|---|---|---|
| Display link | the unit (host process) and each display (window, browser tab, tablet) | `src/core/display-protocol.ts`, `src/host/ws.ts`, `src/host/display-server.ts`, `src/host/unit-host.ts` | 2 | in use, tested |
| Gauges beside the unit | the host and a display that shows them, over the display link | `src/core/display-protocol.ts`, `src/host/gauges.ts`, `src/host/mfd/frame-codec.ts` | the display link's | in use, tested (section 2.9) |
| The built-in simulator's page | the host and the page, over the display link | `src/core/world/control.ts` | the display link's | in use, tested (section 2.8) |
| Simulator link contract | a simulator link and the unit, inside the host process | `src/core/sim/types.ts`, `src/core/sim/feed.ts`, `src/core/sim/panel.ts` | none yet | in use, tested; no link has met a real simulator |
| What is used of each simulator's interface | a simulator link and X-Plane, MSFS or FSUIPC | `src/host/simlink/` | the simulators' own | written from their documentation; not yet tried on a simulator. This includes the one thing that is written, the heading bug |
| GPS data line | the unit and a map gauge, inside the host process | `src/core/bus/gps-data.ts`, `src/core/bus/line.ts`, `src/core/cdu/gps-output.ts` | none yet | in use by the map display and the map data page, tested |
| Sensor wires | a traffic computer and a weather receiver, and a map gauge, inside the host process | `src/core/bus/sensors.ts`, `src/core/sensors/` | none yet | in use, tested. The built-in simulator feeds them, and X-Plane and MSFS do through a traffic computer and a weather receiver of the host's (section 2.7); not yet tried on a simulator |
| Flight recording file | the recorder and the replay | `src/core/sim/recording.ts` | 1 | in use, tested |
| Aircraft profile file | a file the user writes and the link manager | `src/core/sim/profile.ts`, `src/host/profiles.ts` | 1 | in use, tested; no profile has been tried with an aircraft in a simulator |
| Settings file and log file | the desktop application and the disk | `src/host/settings.ts`, `src/host/log.ts` | none | in use |
| Stored flight plans file | the unit's stored flight plans and the disk | `src/core/fpl/plans-file.ts`, `src/host/flight-plan-file.ts` | 2 | in use, tested |
| Flight plan files of X-Plane and MSFS | the unit and the two simulators, by way of a file the user moves | `src/core/fpl/formats/`, `src/core/fpl/transfer.ts` | X-Plane's `.fms` 3 and 1100; MSFS's `.pln` in both forms | built from the makers' documentation, tested against itself; no file of the unit has been loaded in a simulator, and none saved by a simulator has been read |
| The bridge to FSUIPC | the link to FSUIPC and a small program on the simulator PC, over TCP | `bridge/fsuipc-bridge.cs`, `src/host/simlink/fsuipc-bridge.ts` | 1 | in use; tested under Wine against a stand-in for FSUIPC, not yet on Windows (section 9) |
| Skin files | a bezel picture and the display | `skins/uns-xls/skin.json` with `src/renderer/skin.ts`, `skins/map-display/skin.json` with `src/renderer/gauge/skin.ts` | none | in use |
| The map display's memory | the map display and the disk | `src/host/mfd/unit-store.ts` | 1 | in use, tested (section 4) |
| The map display's data card | an importer and the map display's look-up | `src/host/mfd/navdb/database.ts` | 3 | in use, tested (section 6.3) |
| Terrain pack, and the file of borders | `tools/terrain.mjs`, and the map display and the built-in simulator | `src/host/terrain/pack.ts`, `src/core/terrain/lines.ts` | 1 and 1 | in use, tested (sections 6.4 and 6.5) |
| Navigation database file | an importer and the unit's look-up | `src/host/navdb/database.ts` | 2 | in use, tested |
| ARINC 424 file | a file the user has and the importer | `src/core/navdb/arinc424.ts`, `arinc424-routes.ts`, `src/host/navdb/import-arinc424.ts` | ARINC 424-18, as the FAA writes it | reads the FAA's file; tested on hand-made lines, and on the FAA's file where the development computer has it, where what was read is also held against the FAA's second listing of the same airways and procedures |

What is planned and does not exist yet is in section 10.

## 1. Display link

The unit runs in the host process. A display shows the unit's screen and reports key presses; it holds no state of the unit. Any number of displays may be attached, and all show the same screen. The map display above the unit runs in the host as well, and reaches a display that shows it over the same link (section 2.9).

### 1.1 Transport

- One HTTP server on one port serves the display's web files and accepts display connections.
- A display connection is a WebSocket (RFC 6455) at the path `/ws`. No subprotocol, no extensions.
- Every message is one text frame holding one JSON object, in UTF-8. Binary frames are refused.
- The port: the no-install runner uses 5173 (`--port=` changes it). The desktop application lets the system choose one, or uses the `port` setting; it becomes 5174 when displays on other devices are switched on.
- The link is not encrypted.

### 1.2 Who may connect

Checked before the WebSocket is opened, by `checkDisplayAccess` in `src/host/display-server.ts`. A refusal is a plain HTTP answer with the status and reason below.

| Rule | Refused with |
|---|---|
| The path must be `/ws` | 404 `Not found` |
| The Host header must name this computer and this port. This stops DNS rebinding | 403 `Host not allowed` |
| An Origin header, if present, must be `http://` plus exactly the Host header. This stops other web pages in the user's browser | 403 `Origin not allowed` |
| A client that is not on the loopback interface needs displays on other devices to be switched on | 403 `Network displays are off` |
| ... and the pairing token as `?token=` in the address | 403 `Pairing token missing or wrong` |
| The request must be a well-formed WebSocket handshake, version 13 | 400 `Not a WebSocket request` |
| At most 32 displays are attached at once | 503 `Too many displays` |

A client on the loopback interface never needs the token. By default the server listens on 127.0.0.1 only, so nothing else can reach it.

The display's files are served to whoever can reach the port and passes the Host check; the token protects the link, not the files. File requests: GET and HEAD only (405 otherwise); 404 for anything missing or unreadable; 403 or 404 for a path that leads outside the folder, also by way of a link; 400 for a path that cannot be decoded; `Cache-Control: no-store`.

### 1.3 A session

```text
display                                   unit
   |--- WebSocket handshake at /ws -------->|   access rules of 1.2
   |<-- 101 Switching Protocols ------------|
   |--- hello {protocol: 2, gauges} ------->|   within 5 seconds, or the unit closes with 1008
   |<-- welcome {protocol, name, version, --|
   |             gauges}                    |
   |<-- screen {seq, screen} ---------------|   at once, then on every change
   |<-- frame, lamps -----------------------|   the same, of each gauge that the hello named
   |--- key down / hold / up, char -------->|
   |<-- screen ... -------------------------|   and again every 2 s when nothing changes
   |--- (close, or simply gone) ----------->|   the unit lets go of that display's keys
```

- Until `hello`, everything else a display sends is ignored. A second `hello` is ignored.
- A `hello` with another protocol number is answered with `refused` and a close with code 1002. That connection stays refused whatever it sends next.
- A message that is not valid JSON, or not one of the messages below, is ignored. It is not an error.
- A display reconnects by itself: 0.4 seconds after the link is lost, then at doubling intervals up to 5 seconds.

Close codes the unit sends: 1000 normal, 1001 the unit is stopping, 1002 protocol error or unsupported protocol version, 1003 binary message, 1007 text that is not UTF-8, 1008 no hello in time or too many fragments, 1009 message too large, 1011 a fault while handling the display's message.

### 1.4 Messages from a display

| Message | Fields | Meaning |
|---|---|---|
| `hello` | `protocol`: number; `gauges` (may be left out): a list of gauges, of which there is one, `mapdisplay` | "I speak this version, and I show these gauges beside the unit." Must come first. A display that names no gauge is sent nothing of any. A list with a name that is no gauge's makes the whole message one that cannot be read |
| `key` | `action`: `down`, `hold` or `up`; `key`: a key name | A key of the unit. See 1.6 for `hold` |
| `char` | `char`: one character | A character typed directly, for what has no key of its own on the bezel (plus and minus from a PC keyboard). The unit accepts `A` to `Z` (lower case is raised), `0` to `9`, `#`, `*`, space, `+` and `-`, and ignores anything else |
| `release` | none | "I am holding no key any more" (the window lost focus). The same happens when a display disconnects |
| `sim` | `action`: `watch`, `unwatch`, `choose`, `record`, `steer`, `test-bug`, `profile` or `read-profiles`; with `choose` a `choice`, with `record` and `steer` an `on` (boolean), with `profile` an `id` (text or null) | The simulator connection page (2.4) and the steering panel (2.5). `watch`: tell me about the connection, now and when it changes. `choose`: use another connection. `record`: start or stop recording the flight. Those two are carried out only for a display on the unit's own computer; from any other they are dropped without an answer. `steer`: move the aircraft's heading bug (`on` true), or let go of it (2.5). Any display that the unit serves may ask, as any may press the unit's keys; where the link cannot set the bug, nothing happens. `test-bug`: try the heading bug (move it five degrees, see whether the simulator shows it there, put it back; 2.5). `profile`: use the aircraft profile with this `id` (2.6), or with null the one the aircraft itself calls for; an `id` is the short name of a built-in profile or `file:` and a file's name, never a path, and one that names no profile is taken as null. `read-profiles`: read the profile files again. These three are for any display too: they set the heading bug in one of the ways that files on the unit's own computer allow, and no more |
| `plans` | `action`: `watch`, `unwatch`, `import` or `export`; with the last two an `id` and what is listed below | The flight plan files page (1.11). `watch`: tell me which flight plans the unit has, now and when that changes. `import`: read this file into the unit. `export`: write this plan as a file. Any display that the unit serves may ask: a file can do no more to the unit than its keys can |
| `line` | `action`: `watch` or `unwatch` | The map data page. `watch`: send me what goes over the GPS data line (section 8), at once what was said last, and from then on each message |
| `control` | `gauge`; `control`: the name of a button or knob; `action`: `down`, `hold`, `up`, or `turn` with `steps` (a whole number of detents, clockwise when positive, never nought, at most 12) | A control of a gauge beside the unit (2.9). A button follows every rule of a key (1.6) |
| `world` | `action`: `watch`, `unwatch`, or `command` with a `command` | The built-in simulator's page (2.8). `watch`: tell me about it, now and four times a second. `command`: do this. Any display that the unit serves may ask: the aircraft it moves is the program's own |

```json
{"type":"hello","protocol":2}
{"type":"key","action":"down","key":"K"}
{"type":"key","action":"hold","key":"ON"}
{"type":"key","action":"up","key":"K"}
{"type":"char","char":"-"}
{"type":"release"}
{"type":"sim","action":"watch"}
{"type":"sim","action":"choose","choice":{"link":"xplane-udp","host":"192.168.1.20","port":49000,"recording":null}}
{"type":"sim","action":"record","on":true}
{"type":"sim","action":"steer","on":true}
{"type":"sim","action":"test-bug"}
{"type":"sim","action":"profile","id":"msfs-slot-1"}
{"type":"sim","action":"profile","id":"file:a320.json"}
{"type":"sim","action":"profile","id":null}
{"type":"sim","action":"read-profiles"}
{"type":"plans","action":"watch"}
{"type":"plans","action":"import","id":7,"name":"KSEAKLAX.fms","text":"I\n1100 Version\n...","target":"stored"}
{"type":"plans","action":"export","id":8,"plan":6,"format":"pln-2024","cruiseFt":35000}
{"type":"hello","protocol":2,"gauges":["mapdisplay"]}
{"type":"control","gauge":"mapdisplay","control":"KEY4","action":"down"}
{"type":"control","gauge":"mapdisplay","control":"OUTER","action":"turn","steps":-2}
{"type":"world","action":"command","command":{"do":"place","at":"KSNA 20R","on":"runway"}}
```

Key names (`src/core/cdu/keys.ts`), 67 in all: the letters `A` to `Z`; the digits `0` to `9`; `HASH`, `STAR`, `SP`, `PLUSMINUS`; the page selectors `NAV`, `VNAV`, `AFIS`, `FPL`, `TERR`, `PLAN`, `HDG`, `TUNE`, `HOLD`, `MSG`, `DTO`; the controls `ON`, `BRT`, `PRV`, `NXT`, `BACK`, `ENTER`; and the line select keys `L1` to `L5` and `R1` to `R5`.

### 1.5 Messages from the unit

| Message | Fields | Meaning |
|---|---|---|
| `welcome` | `protocol`: number; `name`, `version`: text; `gauges`: the panels of the gauges the host runs beside the unit (2.9), an empty list where there is none | The display is attached |
| `screen` | `seq`: number; `screen`: the screen model | Everything the display needs to draw one frame. Always the whole screen, never a difference |
| `refused` | `reason`: text | The display will not be served; a close follows |
| `sim` | `state`: the connection's state (2.4) | Only to a display that sent `sim` `watch`: at once, then when something in it changed, at most every half second |
| `plans` | `state`: the unit's flight plans in a line each (1.11); or `result`: the answer to an `import` or an `export` | `state` only to a display that sent `plans` `watch`: at once, then whenever it differs from what that display was told last. `result` only to the display that asked |
| `line` | `data`: a message of the GPS data line (section 8), or `null` while the line is quiet | Only to a display that sent `line` `watch`: at once, then once a second, and once with `null` when the unit is switched off. A display that has fallen behind misses messages: each says everything again |
| `frame` | a gauge's picture (2.9) | Only to a display that named the gauge in its hello: at once, then on every change, and the same one again every two seconds when there is none |
| `lamps` | `gauge`; `lamps`: each lamp's name with true or false (2.9) | The same: with the first picture, and whenever one changes |
| `world` | `state`: the built-in simulator (2.8), or `null` while the unit is fed from something else, or from nothing | Only to a display that sent `world` `watch`: at once, then four times a second, and at once after each of its commands |

```json
{"type":"welcome","protocol":2,"name":"UNS-XLS","version":"0.1.0"}
{"type":"screen","seq":41,"screen":{"power":"on","brightness":0.75,"rows":[{"spans":[{"col":5,"text":"INITIALIZATION","color":"white"}]}],"markers":{"left":[false,false,false,false,false],"right":[false,true,true,true,false]},"scratchpad":{"text":"KSNA","message":null},"msgLamp":"on","animated":false}}
{"type":"refused","reason":"protocol 1 is not supported"}
```

(The example's `rows` is cut short; a real one always has ten.)

The screen model (`src/core/cdu/screen.ts`):

| Field | Type | Meaning |
|---|---|---|
| `power` | `off` or `on` | `off`: draw a dark glass. It is `on` during the self test and while switching off as well, so wait for a page, not for power |
| `brightness` | number from 0 to 1 | one of 0.3, 0.5, 0.75, 1 |
| `rows` | exactly 10 rows | line 1 first. Each row has `spans` |
| span `col` | 0 to 23 | column of the span's first character |
| span `text` | text | never reaches past column 23 |
| span `color` | `white`, `green`, `cyan`, `magenta`, `yellow`, `red`, `blue`, `amber`, `dim` | the skin maps the names to colours |
| span `inverse` | optional true | the cursor: a filled box with the text knocked out |
| span `flash` | optional true | blinks at about 2 Hz (a refused entry). The blink phase is the display's own |
| `markers` | `left` and `right`, five booleans each | the carets beside line select keys 1 to 5 |
| `scratchpad` | `text`, and `message` or null | the entry buffer; a notice, when present, is shown in its place |
| `msgLamp` | `off`, `on` or `flash` | the MSG annunciator |
| `animated` | boolean | something on the screen blinks, so keep redrawing |

`seq` goes up by one each time the screen changes. The same screen with the same `seq` is sent again as a sign of life (1.6).

### 1.6 Timing rules

Both sides rely on these. The first four are constants in `src/core/display-protocol.ts`.

| Name | Value | Rule |
|---|---|---|
| `KEEP_ALIVE_MS` | 2000 | When nothing has changed, the unit sends the current screen again this often |
| `LINK_STALE_MS` | 6000 | A display that has received nothing for this long treats the link as lost: it stops showing the last screen, shows `NO LINK TO UNIT`, and reconnects. A display must never show an old screen as current |
| `KEY_HOLD_REFRESH_MS` | 100 | While a key is down, its display sends `hold` for it this often |
| `KEY_HOLD_TIMEOUT_MS` | 1500 | A key with no `hold` for this long is released by the unit |
| hello | 5000 | A connection that has not said hello is closed |
| ping | 20000 | The server pings each display; one silent for 65 seconds is dropped |

**Long presses.** Two keys do something when held: ON for 3 seconds switches the unit off, BACK for 0.8 seconds clears the entry buffer. Such an action takes effect only when a `hold` for that key arrives after the hold time has passed. The display has to say, at that moment, that the key is still down. A display that has gone silent therefore cannot complete a long press, however long the key had been down. A `hold` that arrives late completes it late.

**`hold` is never a press.** A `hold` for a key that the unit does not consider down (never pressed, already released, released by the timeout) is ignored. A second `down` without an `up` counts as a `hold`.

**The same key on two displays.** The unit sees the key go down with the first `down` and up when the last display holding it lets go.

**The buttons of a gauge** follow all of this: `down`, `hold` every 100 ms and `up`, a button that is not confirmed for 1.5 seconds is let go, a `hold` is never a press, and a display that is lost or sends `release` holds nothing.

**Slow displays.** A display with more than 256 KB waiting to be sent to it gets no screens until it has caught up, and then only the latest. One with more than 1 MB waiting is cut off.

### 1.7 What is not in the protocol

State that belongs to one display and is never sent: whether that display has captured its PC keyboard, which key looks pressed, the blink phase, and the outline of the hotspots. Two displays must not both start typing because one of them was clicked.

### 1.8 Limits on what a display may send

A display, or a program pretending to be one, is not trusted to behave. Each of these has a test with a client that misbehaves (`test/ws.test.ts`, `test/unit-host.test.ts`, `test/display-server.test.ts`).

- A message is at most 65,536 bytes, in at most 1,024 fragments. A display that sends more is cut off, so the flight plan files page measures a file before it sends it.
- A flight plan file is at most 60,000 characters (`PLAN_FILE_LIMIT`). The largest plan the unit can hold makes a smaller file than that in every format, which has a test.
- Frames from a client must be masked; reserved bits and unknown opcodes close the connection.
- A knob is turned by at most 12 detents in one message, and a control the gauge does not have is nobody's.
- A command to the built-in simulator is one of those in section 2.8 with its values in their bounds, or it is dropped.
- Once either side has started to close a connection, nothing more from it is read, kept or acted on.
- A socket whose client has gone is closed, with or without a closing handshake.

### 1.9 Versions

| Version | Change |
|---|---|
| 1 | The first protocol: `hello`, `key` with `down` and `up`, `char`, `release`; `welcome`, `screen`, `refused` |
| 2 | `key` gains `hold`, and a long press needs it (1.6). A version 1 display could no longer complete a long press, so it is refused |
| 2, as before | The `sim` messages were added without a new number: a display that does not know them never sends one, and a unit that does not know them ignores them like any message it cannot read |
| 2, as before | The `plans` messages were added the same way, and for the same reason |
| 2, as before | The `steer` action of the `sim` messages, and `steering` in the state that a watching display is sent, were added the same way |
| 2, as before | The `line` messages were added the same way |
| 2, as before | `gauges` in `hello` and `welcome`, and the `control`, `frame`, `lamps` and `world` messages were added the same way: a display that names no gauge is sent nothing of any |

The rule: raise `PROTOCOL_VERSION` whenever a display and a unit of different versions would misunderstand each other, and add a row here. An addition that an older peer can safely ignore (a new field in the screen model that old displays do not draw, the keep-alive) does not need a new number. A display is always served by the unit it talks to, so the two only differ when a page stayed open across an update; it then shows `DISPLAY REFUSED` until it is reloaded.

### 1.10 Writing another display

Open a WebSocket to `/ws` on the unit's port (with `?token=` from another device), send `hello`, wait for `welcome`, draw each `screen`. Send `down` and `up` for keys, and `hold` every 100 ms for any key that stays down. Treat six seconds without a message as a lost link. `src/renderer/link.ts` is the reference, in about 200 lines, and `tools/check-lan.mjs` is a second, minimal client.

### 1.11 The flight plan files page

`plans.html`, served beside the display, reads flight plan files of X-Plane and MSFS into the unit and writes the unit's plans as such files (section 7). It is a display like any other and uses the display link. The page knows nothing of the formats: it sends the text of a file and gets text back. The types are in `src/core/fpl/files-panel.ts`.

What a display sends with `import` and `export`:

| Field | Values |
|---|---|
| `id` | a whole number from 0 to 1,000,000,000, the page's own. It comes back with the answer, so that a page which asked twice knows which answer is which |
| `name` (`import`) | the file's name, for the answer's wording and the log and nothing else. Up to 120 printable ASCII characters; anything else is replaced by `a file` and the file is read all the same |
| `text` (`import`) | the file, as text, at most 60,000 characters |
| `target` (`import`) | `stored`: a stored flight plan of the lowest number that is free. `active`: the active flight plan, in the place of what it holds |
| `plan` (`export`) | 1 to 56, or `active` |
| `format` (`export`) | `fms` (X-Plane, version 1100), `pln-2024` (MSFS, the form of the flight bag of MSFS 2024) or `pln-2020` (MSFS, the older form) |
| `cruiseFt` (`export`) | a whole number of feet from 0 to 60,000, or null. It goes into a `.pln`, which has a place for it. The unit does not keep it |

A message that is not exactly this is dropped without an answer, like any message the unit cannot read.

The `state` (`PlansPanelState`): `active`, the active plan as `origin`, `destination` and `waypoints` (a count), or null while it has no waypoint; `stored`, a list of the same with a `number`, in the order of the numbers; `nextFree`, the number an imported plan would get, or null when all 56 are in use; and `powered`, false while the unit is off or testing itself, when it has no active plan to read a file into.

The `result`: `kind` (`import` or `export`), the `id`, and `ok`. An import that succeeded has `plan` (the number, or `active`), `origin`, `destination`, `waypoints`, `fileKind` (what the file was, in words) and `notes`. An export that succeeded has `name` (what the file should be called, such as `KDALKHPN.fms`), `text` (the file) and `notes`. One that did not has a `reason`. `notes` and `reason` are sentences for the user and are shown as they are.

The unit works the state out when something about it has changed and otherwise twice a second, and sends it only when it differs from what that display was told last. A display that is behind in reading is told once it has caught up, the newest list only.

## 2. Simulator link contract

Not a wire protocol: an interface inside the host process. Every source of the aircraft's state implements `SimLink` and delivers the same samples, so that nothing above it knows whether the other end is X-Plane, MSFS, the built-in flight model or a recorded flight. This section follows `src/core/sim/types.ts`. Sections 2.1 to 2.3 say what each link uses of its simulator; 2.4 is the connection page.

A `SimLink` itself has no method that changes anything in a simulator. Setting the heading bug is a separate interface, `HeadingBugTarget`, which the built-in flight has and, the links to X-Plane and MSFS: section 2.5 says what the unit asks of a link that has it, and 2.1 to 2.3 what each link then sends. The heading bug is the one thing any link writes. How it is set and read in an aircraft is an aircraft profile's to say (2.6).

**What a link delivers**

| Stream | How often | Contents |
|---|---|---|
| status | when it changes | `state` (`disconnected`, `connecting`, `live`, `stale`), a few words of `detail`, the `simulator`'s name and its `address` when known |
| ownship sample | 10 to 20 times a second | the aircraft at one moment (below) |
| slow state | about once a second, and when a value changes | autopilot (engaged, heading mode, heading bug, and the bank limit that the simulator gives for its own autopilot), radios (COM 1 and 2, NAV 1 and 2, ADF, transponder), aircraft (title, ICAO type) |
| traffic | about once a second for each aircraft, from a link whose `capabilities` say `traffic` | where the other aircraft are at this moment (`OtherAircraft`, below): all of them, or some. Nothing is said of one that is not in it. An empty list, about once a second: there are none |
| rain | as it comes, from a link whose `capabilities` say `rain` | places with their latitude and longitude, and for each a `ratio` from 0 (nothing falls) to 1 (the most the simulator knows) |

**The ownship sample.** Units are the ones the unit shows. A value marked "or null" may be missing; a link sends its first sample only when it knows all the others.

**Another aircraft**: `id`, the same for one aircraft for as long as the simulator has it; `lat`, `lon`; `altitudeFt` above the sea, or null for one that does not say how high it is; `onGround`, true only where the simulator says so; and `threat`, what the simulator's own TCAS makes of it while that is at work in the user's aircraft (`other`, `proximate`, `ta`, `ra`), or null. How it moves is not in it, because not every simulator says it, or says it right: the unit works that out from one report to the next (section 2.7). Traffic and rain are passed on only while the link is live, and neither makes a link live: they say nothing of the user's own aircraft.

**Every sample is checked by the unit, whichever link sent it** (`checkOwnshipSample` and `checkSlowState` in `src/core/sim/types.ts`, the same checks a recording gets). What a sample cannot do without has to be a possible value, or the sample is refused: `lat`, `lon`, `altitudeFt`, both headings, `trackTrue`, `groundSpeedKt`, `paused`. Any other value that is of the wrong kind or cannot be right is left out (it becomes null) and the rest of the sample is used. A `simTime` that is no date between 1900 and 2200 is left out too, and the unit then keeps its own clock. The ranges are wide (altitude up to 100,000,000 ft, speeds from -1000 to 20,000 kt): they keep out the impossible, not the unusual. The host notes the first refusal for each link in the log.

| Field | Unit |
|---|---|
| `simTime` | UTC in the simulated world, milliseconds since 1970, or null |
| `lat`, `lon` | degrees; north and east positive |
| `altitudeFt` | feet above mean sea level, true altitude |
| `heightFt` | feet above the ground, or null |
| `headingTrue`, `headingMag` | degrees. Their difference is the simulator's own magnetic variation, which the unit uses instead of a model of its own |
| `trackTrue` | degrees true over the ground |
| `groundSpeedKt` | knots |
| `tasKt`, `iasKt`, `mach` | or null |
| `verticalSpeedFpm` | feet per minute, or null |
| `bankDeg`, `pitchDeg` | degrees, right wing down and nose up positive, or null |
| `windFromTrue`, `windKt` | where the wind blows from, degrees true, and knots, or null |
| `onGround` | boolean, or null |
| `paused` | boolean |

**Old data is never shown as current.** The unit keeps the latest of each stream in a `SimFeed` (`src/core/sim/feed.ts`). An ownship sample counts only while the link says it is live and the sample is less than 3 seconds old (`OWNSHIP_MAX_AGE_MS`). A link that goes on calling itself live without sending anything is treated as stale, the same way a display treats a silent unit.

**Text from a simulator is outside text.** An aircraft title or a simulator name comes from a network or a file, and is cleaned before it is drawn (`screenSafe` in `src/core/cdu/format.ts`).

**A link's life.** `connect()` starts the link and returns once it is running, which is before it is live. From then on the link keeps itself connected: a link that loses its simulator reports `stale` (never `connecting`: to the unit, "lost" and "not yet found" are different things), keeps trying, and reports `live` again with the first sample. `disconnect()` stops it and lets go of every socket, file and timer. A link sends a sample only while it says it is live, and a link that is disconnected sends nothing: a sample does not bring it back, only `connect()` does. The link is disconnected from the moment `disconnect()` is called, not from when its tidying up is done, and `connect()` may be called again before that. What a link writes to the log is one line of plain text, whatever the simulator or a recording put into it.

**Flight times are counted, not subtracted.** TAKEOFF and LAND are readings of the unit's clock. The ten seconds that make a takeoff or a landing, and FLIGHT TIME, are counted in the steps the clock makes from one sample to the next (`src/core/sim/flight-times.ts`): a pause adds nothing, time acceleration adds in full, a small step back is taken off again, and a clock that is set (more than 5 seconds back, or further forward than 512 times the time that passed on the host) adds nothing. The times are forgotten when the unit is attached to another link.

**What the leg being flown takes from a sample.** Each sample that counts goes to the leg tracker (`src/core/guidance/tracker.ts`) with the unit's time: the position, `groundSpeedKt` and `onGround`. `onGround` false is an aircraft that flies, and only one that flies changes legs by itself; where a link gives null, the aircraft is taken to fly from 50 knots of ground speed. `headingTrue` less `headingMag` is the variation by which the NAVIGATION pages show the leg's directions. `paused` is not looked at: what the unit shows during a pause, at another speed of time and after the aircraft is moved is on the bench checklist (section 12), and decides what the steering will have to guard against. Nothing is sent back: the links are still read-only.

**What the steering takes from a sample.** The position, `trackTrue` and `groundSpeedKt`; `headingTrue` and `headingMag`, whose difference turns the heading it wants into a magnetic one; `tasKt`, `windFromTrue` and `windKt`, with which it works out the heading that gives a track; `bankDeg`, by which it knows whether the aircraft flies straight; `onGround`; and `paused`: in a pause it gives no command and learns nothing. Each of `tasKt`, the wind and `bankDeg` may be null, and the unit then makes do: a wind that is not reported is taken from the aircraft's motion, an airspeed that is not reported from the ground speed and the wind, and without a bank a turn is seen by the heading changing. From the slow state it takes `autopilot.headingBugMag`, which is where the simulator has the bug (2.5), and `autopilot.engaged` and `headingMode`: only while both are true is anything learned of where the aircraft settles beside its bug, and of how it turns, from the pilot's turns as from the unit's. An aircraft that says neither (null) shows how it turns while the unit steers it: a turn that was not flown to the unit's bug is like no turn of an autopilot, and teaches nothing. `autopilot.bankLimitDeg`, the most bank that the simulator says its own autopilot uses, is written into recordings, and the unit does not go by it.

None of the three links below has met a real simulator. Each is tested against a stand-in built by hand (`test/support/fake-xplane.ts`, `fake-xplane-web.ts`, `fake-simconnect.ts`).

### 2.1 X-Plane 12 over UDP (`xplane-udp.ts`, `xplane-packets.ts`, `xplane-beacon.ts`)

For X-Plane on another computer. All numbers are little-endian. The link sends requests to X-Plane's UDP port (49000 unless the beacon or the user says otherwise) from a port of its own, and X-Plane answers to that port.

| Packet | Direction | Layout | Use |
|---|---|---|---|
| `BECN` | X-Plane to multicast group 239.255.1.1, port 49707, about once a second | `BECN\0`, beacon version (two bytes), application (int32; 1 is X-Plane), version number (int32), role (uint32; 1 is master), port (uint16), computer name ending in a zero | Finding X-Plane with no address given. The sender's address is the simulator's. Only application 1 with role 1 counts |
| `RPOS` request | to X-Plane | `RPOS\0`, then the rate a second as text and a zero: `20` | Ask for the position stream; `0` stops it |
| `RPOS` answer | from X-Plane, 69 bytes | `RPOS` and one byte; longitude, latitude, elevation in metres (three doubles); height above ground in metres, pitch, true heading, roll, velocity east, up and south in metres a second, three rotation rates (ten floats) | Position, attitude and, from the velocity, track and ground speed |
| `RREF` request | to X-Plane, 413 bytes | `RREF\0`, rate a second (int32), an index of the link's choosing (int32), the dataref's name padded with zeros to 400 bytes | Ask for one dataref; rate 0 stops it |
| `RREF` answer | from X-Plane | `RREF` and one byte, then pairs of index (int32) and value (float32) | Every value arrives as a float, whatever the dataref's type |

- The link asks for RPOS 20 times a second and for 32 datarefs of the user's own aircraft once or twice a second (the list, with every name checked against Laminar's published dataref list, is `XPLANE_VALUES` in `xplane-values.ts`).
- **The bank limit of X-Plane's own autopilot** is one of six (`sim/cockpit2/autopilot/bank_angles_values`, in degrees, since X-Plane 12), and `sim/cockpit2/autopilot/bank_angle_mode` says which, from 1 to 6. For any other choice (0 is "automatic") the link gives no limit. An aircraft with an autopilot of its own may turn otherwise.
- UDP acknowledges nothing and X-Plane forgets every request when it restarts. So the requests are sent again every two seconds until data flows, and every five seconds while it does.
- Three seconds without an RPOS packet is a lost simulator. If the simulator was given by name, the name is then looked up again, in case its address has changed.
- Packets are taken only from the simulator's address and are checked for length before they are read.
- A beacon is a claim anyone on the network can make. While the link looks for X-Plane by its beacon, the X-Plane being asked keeps its turn for at least 4 seconds and for as long as it answers; others that announce themselves wait (16 at most) and are tried in the order they came; and the requests go out at their own pace whatever is announced. A live link takes no notice of beacons. The list of X-Planes found holds 16, and a newcomer takes the place of the one longest on it. None of this is a defence against a sender that makes up X-Planes without end: the answer to that is to give the address.
- The beacon group is joined on every network the computer is on, and again every 10 seconds on networks that have come up since.
- A UDP port that cannot be opened is reported (`this computer would not open a network port`) and the link stays disconnected.
- **The date.** X-Plane gives the time of day (`zulu_time_sec`), from 12.4.1 the day of the year (`zulu_date_days`), and never a year. The link takes the date once, when the first time of day arrives (X-Plane's day in the host's year, or the host's date when X-Plane gives no day), and counts on from there: a day more each time the time of day starts again near midnight, and a year more when those days pass a year's end. X-Plane's own day is followed once it has differed from the counted day for 3 seconds (a date picked in the simulator), always in the year being counted in. A time of day outside 0 to 86,400 seconds is not taken. Between two readings, a second apart, the link runs the time on at `sim_speed`. When a pause begins or ends, or that speed changes, the clock goes on from that moment, and not from the last reading. The Web API link does the same.
- **Setting the heading bug.** One packet, `DREF`, 509 bytes: `DREF\0`, the value as a float32, and the dataref's name padded with zeros to 500 bytes. The dataref is the one the aircraft's profile writes to, `sim/cockpit2/autopilot/heading_dial_deg_mag_pilot` unless it says otherwise; the value is the heading in degrees magnetic, from 0 up to 360. It is sent only to the X-Plane that is answering and only while the link is live, and a command given at any other time is dropped. X-Plane answers nothing, and UDP can lose a packet, so each write is sent a second time 40 ms later (unless a newer write has been made by then): a dataref set twice to one value is set once. Whether the bug took it shows where it is read back, twice a second.
- **A profile's datarefs.** The heading bug, the heading mode and the servos are three of the 32, and a profile can name other datarefs for them, or none. They are asked for under numbers of their own for each profile (a hundred further on with each change), and the profile before is told to stop: an answer still on its way for it is then not taken for one about the new profile. A dataref of the profile that has had no answer three seconds after it was asked for is named in `bugFault` (`X-Plane does not answer for ...`).
- **Which aircraft it is.** The type is four datarefs, a character each, read anew after every loss of the link. The link gives no type until all four have been answered for, never a piece of one, and it does not call X-Plane found (`live`) before that, or before 2.5 seconds have gone by since the first position packet. So the first thing the unit hears of an aircraft, after the link was away as at the start, names it.
- **The other aircraft.** X-Plane's table of 64 slots for traffic displays, `sim/cockpit2/tcas`: slot 0 is the user's own aircraft, the others are X-Plane's AI aircraft or those of a traffic plugin. Over UDP every element of it is an `RREF` of its own, and it is not known how many X-Plane serves, so it is read in steps, each value once a second: how many aircraft there are (`tcas_num_acf`) and the user's own transponder mode; of the first slots, two more than are counted, the aircraft's number (`modeS_id`), and of eight more at a time while some are missing; and of the slots that have a number, 24 at the most, latitude, longitude, elevation, transponder mode (`ssr_mode`) and `weight_on_wheels`. Where none of all the slots has a number, the first ones are taken to be in use, as many as are counted less the user's own. No more than 16 requests go out in a tenth of a second, each is made again every ten seconds, and one that is no longer wanted is ended. The numbers of these requests begin at 1,000,000. An aircraft whose transponder is off or in standby is left out, one in mode A has no altitude, one in the ground mode stands on the ground; where every transponder reads 0, nothing is made of it. X-Plane's own judgement (`threat`, since 12.4.1) is asked for and used while the user's transponder is in TA or TA/RA.

  *When an aircraft is told of.* X-Plane sends each value once a second, and at which moment of it is its own affair. So an aircraft is passed on when its latitude, longitude and elevation have all come anew, at that moment; those that come together are one report. A report made by a clock of the link's own would now and then hold a place twice and now and then leave one out, and an aircraft that flies along evenly would seem to stop and to leap. When the number in a slot changes, what had come of a place is not taken for the new aircraft's.

  *Requests that are lost, and requests that are left over.* What an aircraft cannot be placed without is asked for again after three seconds without an answer, and everything after ten seconds in any case. Where none has a number, all slots are looked at again every half a minute, and at once when there are more aircraft or fewer. After a silence of X-Plane's the link does not know whether it has quit, and forgotten every request, or was loading scenery and goes on with all of them. So it keeps count of them, and when X-Plane is back each is made again or ended.

  *With the link.* On `disconnect()` X-Plane is told to end everything it may still be serving: first what was asked for of the user's own aircraft, then the rain, then the others, 40 packets at a time and 40 ms apart, because X-Plane reads its port once a frame and has room for some 150 of them.
- **The rain.** The request is `RADR\0`, the number of places wanted for each frame as text, and a zero: `50`. `0` ends it. X-Plane then sends, of its own accord, `RADR`, one byte, and for each place six floats: longitude, latitude, base and top of the clouds in metres, the share of cloud, and the share of rain, of which the link takes the first two and the last. (X-Plane 11 sent something else, which is not read.) Which places come, in what order and how far out, is not documented. The request is made again only after ten seconds without an answer, because making it again might begin the walk over the country anew, and at once after a silence of X-Plane's. Sixty seconds after the first of it, one line in the log says what came.
- The link never sends `CMND` (run a command). The code to build one does not exist, and a test fails if it appears: the program cannot press a button of the aircraft.

### 2.2 X-Plane 12 through its Web API (`xplane-web.ts`)

For X-Plane on the same computer: its web server (port 8086) listens on the local machine only.

| Step | Request | Notes |
|---|---|---|
| 1 | `GET /api/capabilities` | Which API versions there are; the newest of v3, v2, v1 is used. A 404 means an X-Plane with version 1 only. A 403 means incoming traffic is disabled in X-Plane's Network settings |
| 2 | `GET /api/v3/datarefs?filter[name]=...&fields=id,name,value_type` | Names to ids. Ids hold for one run of X-Plane, so they are looked up again after every reconnect. Before a flight is loaded there are no datarefs: the link tries again later. If the whole list is refused because of one name, the names are asked for one at a time. The aircraft's type and the six bank limits, which UDP gives a piece at a time, are one dataref each here: bytes as base64, and an array of numbers |
| 3 | WebSocket at `/api/v3`, one message: `{"req_id":1,"type":"dataref_subscribe_values","params":{"datarefs":[{"id":...},...]}}` | X-Plane then sends `dataref_update_values` ten times a second: every value in the first, afterwards only those that changed |

- A paused simulator may send nothing, because nothing changes. After one second without an update the link asks `GET /api/capabilities`; while X-Plane answers, the last values are delivered again every second, well inside the 3 seconds after which the unit calls a sample old. Three seconds with neither an update nor an answer is a lost simulator.
- Every attempt has a number, and giving an attempt up moves the number on at once: an answer that arrives for a connection that has been given up is dropped, and requests still on their way are cut off. After `disconnect()` the link asks X-Plane nothing more.
- A WebSocket that is not answered within 4 seconds of being opened is given up. Node's WebSocket cannot cut a connection off, so one that was given up stays until X-Plane lets go of it: the link opens no new one while 4 are in that state (one given up before it was answered counts for 30 seconds) and says `X-Plane is not closing earlier connections; waiting for it`.
- **Setting the heading bug.** One message over the WebSocket that is open: `{"req_id":n,"type":"dataref_set_values","params":{"datarefs":[{"id":...,"value":123.4}]}}`, with the id of the dataref that the aircraft's profile writes to and the heading in hundredths of a degree, from 0 up to 360. Only while the link is live; a command given at any other time is dropped. X-Plane answers each with a `result`. A refusal (`dataref_is_readonly`, say) is kept in `bugFault` (`X-Plane refused the heading bug: ...`), written to the log when it is new, and does not end the connection; the next write that is taken clears it.
- **A profile's datarefs.** They are looked up with the rest. A profile that is given while a connection is open is taken up on that connection: its names are looked up one at a time, and one more `dataref_subscribe_values` asks for those that are not being sent yet. Nothing is taken down for it, and the link stays live. Until the names are found the link still has the profile before and no other: it says that it cannot set the bug (`headingBug: 'none'`), drops a command, and gives `null` for the bug and the autopilot, so that nothing is written or shown under the new profile's name by the old one's datarefs. X-Plane sends a value again only when it has changed, so the link keeps the last number of every dataref it is sent, and a profile that begins to read one takes its value from there. The aircraft's name (`sim/aircraft/view/acf_descrip`) is read too, for the choice of profile. A dataref of the profile that X-Plane does not have is named in `bugFault` (`X-Plane has no dataref named ...`, or `X-Plane has not said whether it has a dataref named ...` when the look-up went unanswered), and if it is the one the heading is written to, the link says that it cannot set the bug (`headingBug: 'none'`). It is looked for again every five seconds for as long as the connection and the profile last: an aircraft's plugin may make its datarefs a moment after the aircraft is there.
- **The order of what the link passes on.** An update from X-Plane holds the aircraft's motion and the heading bug together. The slow state goes out first and the sample after it: the unit steers by the sample, and is to know where the bug stands, which the pilot may just have turned, before it does.
- **The other aircraft.** The table of 2.1, as whole arrays: nine datarefs, looked up after the first subscription stands and asked for in a second one. An X-Plane that has not all of them gives the rest; one that refuses gives everything else. They come with the other updates, ten times a second, and are passed on once a second, with an update that has new places in it: an aircraft is then where it is said to be at this moment. While nobody moves, or in a pause, there are no new places, and after two seconds they are said to be where they were.
- **The rain.** X-Plane gives it over UDP only. While the link is live it has a UDP port of its own for it, which on one computer is open to that computer alone, and asks X-Plane at port 49000 as in 2.1. Where X-Plane takes no network data, or listens on another port, there is no rain and nothing else changes.
- Besides those, the link sends nothing over the WebSocket but its subscriptions, and makes no request other than `GET`: it sends no command.

### 2.3 MSFS 2024 and 2020 through SimConnect (`msfs.ts`)

Through the `node-simconnect` package (version 4.2.1), which speaks SimConnect's wire protocol itself. The package is an optional dependency and is loaded when the link is first used; where it is missing the link reports `node-simconnect is not installed` and the rest of the program is unaffected. The link uses these calls of the package and no others: `open`, `addToDataDefinition`, `requestDataOnSimObject`, `requestDataOnSimObjectType`, `subscribeToSystemEvent`, `close`, and for the heading bug `mapClientEventToSimEvent`, `transmitClientEvent`, `transmitClientEventEx` and `setDataOnSimObject` (with the package's `RawBuffer` for the one number that is written).

**The package is never given the network** (`msfs-wire.ts`). Given bytes that are not SimConnect, the package throws from inside its own socket code, where nothing can catch it, and the whole program stops; left to find MSFS itself, it reads `SimConnect.cfg` from the folder the program was started in and from the home folder, and a damaged one does the same. Both were found by running the link through the real package. So the link connects to the simulator itself, opens a port on 127.0.0.1 that takes one connection and then closes, and has the package connect there. Between the two connections every packet is checked:

| Direction | Passed on | Anything else |
|---|---|---|
| Simulator to package | a packet that gives its length as 12 to 65,536 bytes and is of kind 1 (exception, at least 24 bytes), 2 (answer to the opening, 308), 3 (goodbye, 12), 4 (event, 24), 8 (data, 40) or 9 (data of an object near, 40) | Another kind of a possible length is passed over, and the first three such kinds are named in the log. An impossible length, or one of the six kinds cut short, is not SimConnect: the connection is ended, the link says `what answers at <address> is not MSFS` and tries again |
| Package to simulator | calls 0x01 (open), 0x0C (add to a data definition), 0x0E (request data on an object), 0x0F (request data on the objects near: aeroplanes and helicopters only, within 200 km) and 0x17 (subscribe to a system event), each 16 to 4096 bytes long | Any other call ends the connection before a byte of it is sent on. Four more calls pass, each read first (the table below): 0x04 (give an event a number), 0x05 (send an event), 0x44 (send an event with more values) and 0x10 (write a value). This is what makes the heading bug the one thing the link can change, whatever the code above it does |

| What | How |
|---|---|
| Where MSFS is | On the simulator's own computer (Windows): the pipe `\\.\pipe\Microsoft Flight Simulator\SimConnect`; if that cannot be opened, whatever the reason, the port MSFS has written to the registry (`SimConnect_Port_IPv4` under `HKCU\Software\Microsoft\Microsoft Games\Flight Simulator`, read with `reg query` by its full path, at most once in 15 seconds) on 127.0.0.1. `SimConnect.cfg` files are not read. From another computer the user gives the address and the port they put into `SimConnect.xml` on the simulator PC. A name is looked up for an IPv4 address, one lookup at a time for each name: a lookup cannot be called off, so a second attempt waits for the first one's |
| Data definition 1, every visual frame | position, altitude, height, true and magnetic heading, velocity east and north (for the track), ground speed, airspeeds, Mach, vertical speed, bank, pitch, wind, on-ground. Thinned out to 20 samples a second |
| Data definition 2, every second | COM 1 and 2, NAV 1 and 2, ADF 1, transponder code, `AUTOPILOT MAX BANK` (the bank limit of MSFS's own autopilot, for recordings only), `TITLE`, `ATC MODEL` |
| Data definition 3, every second | `ZULU TIME`, day, month and year, `SIMULATION RATE`. The link runs the time on in between; a pause that begins or ends has it go on from that moment |
| System event `Pause` | the paused flag |
| Data definition 4, asked for once a second of every helicopter and then of every aeroplane within 80 km | latitude, longitude, altitude, on-ground, `IS USER SIM`. One packet for each object, with its number, which one it is and of how many |
| Data definition 10 and up, every second | the heading bug and the autopilot, by the variables the aircraft's profile names: `AUTOPILOT MASTER`, `AUTOPILOT HEADING LOCK` and `AUTOPILOT HEADING LOCK DIR` unless it says otherwise. One definition for each profile that is taken up on a connection, the next number each time; the request of the profile before is ended (period `NEVER`) |
| Client event 10 and up | the event the heading is sent by, where the profile names one: `HEADING_BUG_SET` unless it says otherwise. The next number for each profile |
| Data definition 1,000,000 and up | where the profile has the heading written to a variable: that one variable, as an 8-byte number. Never requested, only written through |

- Every variable is asked for by name with an explicit unit (`degrees`, `feet`, `knots`, `feet per minute`, `MHz`), because several are in radians or feet a second otherwise.
- MSFS answers a variable it does not know with an exception that names the request, and leaves that variable out of the data. The link remembers which request was which, drops that variable from what it expects, and the rest stays lined up.
- At its menus MSFS reports the aircraft at latitude and longitude zero; the link takes that as "no flight loaded" and waits.
- **The other aircraft.** They are passed on when the last aeroplane has come, or with the next question if it never does: what came until then is all there is. The user's own aircraft is among them and is left out, by what it says of itself; so is any other within 0.02 miles and 60 feet of it, because MSFS is reported to give some of the other people in a multiplayer flight with the user's own position. Others of them are not given at all. A request that MSFS refuses is not made again on that connection. MSFS says whether it rains only for the user's own aircraft, so this link tells of no rain.
- **Prepar3D** opens a pipe of the same name for older programs. The link knows it by what it calls itself in the answer to the opening, lets go of it before anything is asked, and says `this is Prepar3D and not MSFS: it is reached through FSUIPC`.
- MSFS closing, the connection dropping, or three seconds without a frame is a lost simulator. MSFS says goodbye and closes its end in the same moment; whichever of the two is noticed first, the link says `MSFS has closed`.
- An attempt to reach the simulator is given up after 10 seconds (the name, the pipe and the port together) and ended there and then, so that attempts do not pile up behind each other. A connection that is taken but not answered as SimConnect answers is given up after 5 seconds (the package's own limit, which a longer time in the link cannot stretch). Switching the link off ends whatever attempt is under way at once: no connection is made afterwards, and no timer of the link is left running.
- Well-formed packets are passed on by the wire however many there are, so the link itself bounds what a sender can make of them. The once-a-second data is read at most every 200 ms. A refusal of a variable is taken, and written to the log, once; of other exceptions the first five are written. When the aircraft goes (the simulator back at its menus) the link is not live again for one second, so that an aircraft that is there and gone with every frame does not make the link come and go as fast.
- A listener may switch a link off, and on again, in the middle of what the link is delivering. What the link still has in hand then belongs to the connection that is over: it is not delivered, and does not make the new connection live (`base.ts`, for every link).
- What the link says while it has no simulator: `MSFS is not running on this computer` (no pipe and no port), `MSFS is not answering on this computer` or `MSFS is not answering at <address>`, `cannot find <name> on the network`, `what answers at <address> is not MSFS`, `MSFS is running, but no flight is loaded yet`, `MSFS has closed`, `the connection to MSFS was closed`, `the connection to MSFS failed`, `no data from MSFS for <n> s`. Once for each time it is connected, the log has how the simulator was reached (`the SimConnect pipe`, `port <n> on this computer`, or the address).
- **Setting the heading bug.** As the aircraft's profile says. An event: `transmitClientEvent` for the user's aircraft with the heading as its value, group 1 (the highest priority) and flag 16 (the group is a priority), so that it goes to the aircraft's own handling of it first; whole degrees from 0 to 359, or 16384ths of a circle for an event that counts so (`AP_HEADING_BUG_SET_EX1`); with a slot number, `transmitClientEventEx` with the heading and the slot. Or a variable: `setDataOnSimObject` with one 8-byte number, the heading in hundredths of a degree. Only while the link is live; a command given at any other time is dropped. MSFS answers an event or a variable that it does not know with an exception that names the request: the link then says that it cannot set the bug (`headingBug: 'none'`) and why (`bugFault`: `MSFS does not know the event ...`). A variable that is only read is left out, and named in the same place.
- **What the wire lets through of these** (`WriteGuard` in `msfs-wire.ts`). The link names, for each connection, the events it may send and the variables it may write: what the profile in use sets the bug by, and nothing else. A call to give an event a number passes if the name is one of those. A call to send an event passes if the event has such a number, it is for the user's aircraft (object 0), group 1 and flag 16, its value is at most 16384, its second value at most 8, and there is no third. A call to write passes if it is one 8-byte number from 0 to 360, for the user's aircraft, through a data definition that holds one variable, and that variable is one of those named. The guard follows what each definition holds for this, up to 256 definitions. The guard follows up to 256 event numbers as well, and a number is given to an event once on a connection (MSFS keeps the first event a number was given to). When another profile applies, the link names anew (`Wire.allow`). What the link wrote a moment before is then still on its way to the wire, so each packet is held against what was named when it was written: against the names in force, and if those do not have it, against those named since, in their order. The first that has it is in force from then on, and nothing named before it passes any more. A change that no packet has needed is in force after five seconds (`WRITES_IN_FLIGHT_MS`), and no more than 256 changes wait. Anything that does not pass ends the connection, as any other call does.
- **A profile is set up once on a connection.** Its definition, its event number or its write definition are kept by what the profile says of the bug, and used again when the profile comes round: MSFS is only asked to send the values again. So going back and forth between profiles costs the connection nothing, and the guard's 256 are reached only by that many different profiles. A set-up with a name that MSFS did not know is not kept: the next time MSFS is asked anew, and says so anew.
- The link makes no other call that changes anything in the simulator: no mode, no switch, no other variable. The description of the package it is compiled against has those three calls and no more, and the wire stops anything else on its way.
- The simulator's end of all this has only ever been a stand-in (`test/support/fake-simconnect-server.ts`), written from the package's source. That MSFS speaks the same way is taken on trust until the bench session.

### 2.3a Prepar3D and MSFS through FSUIPC (`fsuipc.ts`)

FSUIPC is an add-on by Pete and John Dowson through which other programs read and set values: version 5 or 6 inside Prepar3D v4 and v5, version 7 beside MSFS 2020 and 2024. It keeps the state of the simulator in one table of 65,536 bytes, the same in all of them, and a value is known by its place there. It answers only programs on its own computer, through calls of Windows; the bridge of section 9 makes those.

| What | How |
|---|---|
| Where FSUIPC is | On this computer, if no address is given: the link starts the bridge, by Windows' own PowerShell, and ends it. Only on Windows; elsewhere the link says so. With an address: a bridge that somebody has started there, on port 18507 unless another is given |
| Asked many times a second (`FAST`) | who is there (3304, 3124); loading (3364) and paused (0264); latitude, longitude, altitude, pitch, bank, true heading (0560 to 0583); the ground below (0020); magnetic variation, ground speed, true and indicated airspeed, vertical speed (02A0 to 02CB); Mach (11C6); the velocity along the earth's axes (3190, 3198); the GPS's magnetic track (6040); on the ground (0366); the wind (0E90, 3488); date and time (0238 to 0243); how fast it runs (0C1A); the autopilot's master switch, heading mode and heading bug (07BC to 07CD). One question for all of it, at most 20 a second, and never a second question before the first is answered |
| Asked once a second (`SLOW`) | COM 1 and 2 (034E, 3118, and in hertz 05C4), NAV 1 and 2, ADF 1, transponder (0350 to 0357), the most bank of the simulator's autopilot (2E04), the aircraft's type and name (3500, 3D00) |
| Asked once a second (`TRAFFIC`) | the other aircraft, 96 at most on the ground (E000) and 96 in the air (F000): number, latitude, longitude, altitude |

- **Who is there.** 330A has to hold `FADE`, and 3308 says which simulator: 12 Prepar3D v4 and v5, 13 MSFS 2020, 14 MSFS 2024, and 8 to 10 the forerunners of Prepar3D v4. A number that is not known is no reason not to go on. FSUIPC 7 stays when MSFS closes, with the last values in its table: it then has 0 for the simulator or for its release (3124), and the link waits.
- **The track over the ground** is not in the table. FSUIPC has the velocity along the earth's axes, never checked by its author by his own word, and of which no document says which way is positive. So the link holds it against the way that the aircraft's position really goes (`fsuipc-track.ts`): an axis that this simulator counts the other way is turned round, within two seconds of flight, and what comes of the two together has to go with the position to within five degrees. Where it does not, or where that velocity does not agree with the ground speed, the GPS's track is taken if it goes with the position, and else the way of the position itself.
- **The clock.** FSUIPC gives whole seconds. In between, the link counts on by the simulator's rate, and never past the next second.
- **A pause** is 0264 not being zero (FSUIPC 7 has a bit there for each kind). An aircraft that has more than 5 knots and has not moved by a hair for a second is in a pause as well: some dialogs stop the simulator without a word.
- **Setting the heading bug.** As the aircraft's profile says: 07CC, in 65,536ths of a circle, or the simulator's control `HEADING_BUG_SET` (66042) with whole degrees through 3110. The simulator takes whole degrees either way. What is set at 07CC is the next part above the whole degree, which is that degree whether FSUIPC rounds or cuts off. The bug and the autopilot come with every answer, so the unit hears of the pilot's hand within a twentieth of a second.
- **Nothing else is set.** `mayWrite` in `fsuipc-bridge.ts` holds every write to the heading bug before it is sent, and the bridge does the same at its end.
- **Losing it.** A second or two without an answer is nothing; after three seconds the simulator is lost, and is asked again once a second. What the link says while there is no aircraft: `FSUIPC is not running on the simulator's computer`, `a simulator is running, but FSUIPC does not answer in it`, `the simulator runs as administrator and UNS-XLS does not: start both in the same way`, `FSUIPC does not take the question: start the simulator and UNS-XLS both as administrator, or neither of them`, `the simulator is busy and does not answer`, `FSUIPC is running, and waits for the simulator`, `<simulator> is loading`, `<simulator> is running, but no flight is loaded yet`, `FSUIPC gives no values: start the simulator and UNS-XLS both as administrator, or neither of them` (where the bridge was started by hand, these name `the bridge` in the place of `UNS-XLS`); of the bridge `starting the bridge to FSUIPC`, `the bridge to FSUIPC could not be started: <the beginning of why>`, `the bridge to FSUIPC is not answering at <address>`, `the bridge to FSUIPC was closed`, `the connection to the bridge failed`, `what answers at <address> is not the bridge to FSUIPC`, `cannot find <name> on the network`.
- **With the automatic choice** the link leaves an FSUIPC alone that is connected to MSFS, because the link of 2.3 looks for MSFS at the same time; if that one cannot work, because `node-simconnect` is not installed, it does not. While nothing is found, the page says `looking for a simulator`, and behind that what the first link has to say that has come near one (`near` in its status): what a simulator waits for, or what keeps it from being used. Prepar3D in turn opens a pipe of MSFS's name for older programs: the link of 2.3 tells it by its name and lets go of it.
- Once for each time it is connected, the log has which FSUIPC and which simulator were found, the table as it came, and what was read of it.

### 2.4 Choosing the connection, and the connection page

A choice (`SimChoice` in `src/core/sim/panel.ts`) is what the settings file keeps and what the connection page sends:

| Field | Values |
|---|---|
| `link` | `off`, `auto` (look for X-Plane, MSFS and Prepar3D on this computer and for X-Plane on the network; use the first found), `xplane-web`, `xplane-udp`, `msfs`, `fsuipc`, `internal` (the built-in simulator, section 2.8), `replay` |
| `host` | a host name or an IPv4 address, or null. No scheme, no port, no path |
| `port` | 1 to 65535, or null for the usual one |
| `recording` | for `replay`: the file name of a recording in the recordings folder, never a path; or null |

A choice that does not hold up (from the settings file or from a display) is no choice, and means `off`.

The state the unit sends to a watching display (`SimPanelState`): the `choice` in force; the `link` in use (kind and name) and its `status`; the latest `ownship` sample and `slow` state, or null unless the link is live; `rate` (samples a second and the longest wait between two, over the last five seconds); `around`, what the simulator tells of the world round the aircraft (`traffic`: how many other aircraft are `known`, how many of them are `near` enough and in the air for the map display to show, and the miles to the nearest of those, whatever the display's traffic switch is set to; `rain`: the age of the radar picture in seconds, and the share of it that is `seen`; each null where the simulator does not tell of it, and all of it null for the built-in simulator, whose own page has it); `found` (X-Planes that have announced themselves); `recordings` (file names, newest first); `recording` (the one being made, with its size); `canRecord`; `canChoose`, which is true only for a display on the unit's own computer; `steering` (2.5); `profiles` (2.6); and `bugFault`, a few plain words on why the link cannot set or read the heading bug as the profile says, or null.

### 2.5 Steering: the heading bug

The unit steers by setting the aircraft's heading bug, and by nothing else. This is what passes between the unit and a link for it, and what a watching display is told. How the heading is worked out is in the plan and in `src/core/guidance/`; how each link sets the bug is in 2.1 to 2.3a.

**What a link has to have.** A method `setHeadingBug(magneticDegrees)` (`HeadingBugTarget` in `src/core/sim/types.ts`), and a `capabilities.headingBug` of `fractional` or `whole-degrees`. A link with the method that says `none` is believed: it is not steered through, and it is asked again at the moment of every command. `capabilities.headingBugShown` is false for an aircraft that does not say where its bug is (left out: it does). What a link can do with the bug may change while it is attached: with another aircraft profile, or when the link finds that the simulator does not know what the profile writes to. So the host looks at the capabilities with every report of the link's state and every slow state, and tells the unit when they have changed (`Cdu.simBug`). A change is another way to the bug: the unit stops steering until the pilot says so again. The built-in flight, both links to X-Plane and the link to MSFS have the method; the automatic link passes a command on to the link it is using; a replayed recording has none.

**What the unit asks.** A heading in degrees magnetic, from 0 up to but not including 360: in tenths of a degree for a `fractional` bug, in whole degrees for a `whole-degrees` one. Only when the bug has to move, and at most five times a second. The first command after the unit begins goes straight to its place; after that the bug is turned no faster than 90 degrees a second. For a turn of all but a half circle the bug is kept 120 degrees ahead of the aircraft, so a command is not always the heading the unit wants in the end. A link takes a command only while it is live, and drops any other: a command is never kept for a simulator that comes back. A fault in what the link does with a command is logged and stops nothing.

**What the unit needs back.** The simulator's own word of where the bug is, as `autopilot.headingBugMag` of the slow state: at least once a second, and sooner when it changes. That is how the unit knows the pilot's hand. From a second and a half after it began, a bug that is shown where the unit did not put it has the unit give no more commands, and after a second of it the unit lets go. "Where the unit put it" is within 0.75 degrees (`BUG_TOLERANCE_DEG`, for every bug: an aircraft may keep whole degrees of a bug that its simulator takes in tenths) of the newest command; or, for three seconds after the newest command was given (`BUG_TRANSIT_MS`, while it can still be on its way), of an older command of the last three seconds, of the last one from before that (where the bug rested, and still stands until the first of the newer commands arrives), of the one before the newest, or anywhere between two commands that followed each other. So a link may be late, may round, and may show a bug on its way for three seconds; it may not show a bug somewhere else for a second, and after those three seconds an older place of the unit's is somewhere else too. **Which of the two reasons the unit gives:** `bug-moved` if the aircraft has been seen to follow (the simulator has shown the bug on a command that was somewhere else than the bug had been shown before), or if the bug is shown where it did not stand when the newest command was given; `bug-not-taken` if the aircraft has never been seen to follow and the bug stands where it stood.

**No command before the simulator has spoken.** After a link comes, or comes back, the unit gives no command until a slow state has arrived through it (`SimFeed.heardSinceLive`): while the link was away another aircraft may have been loaded, and the slow state is where the simulator says which aircraft this is. A link therefore sends a slow state as soon as it is live and knows the aircraft, and none that it has made up. Another aircraft, as the slow state names it, is not steered until the pilot says so, also when the same profile goes for it; and so is the aircraft of a link that has gone over to another connection (the link that looks for any simulator: its kind or its label changes).

**Whose doing it was.** The unit notes whether the simulator has shown the bug where the unit put it at least once since it began. If it has, a bug that is then seen elsewhere is the pilot's hand (`bug-moved`). If it never has, the aircraft does not take what the unit sets (`bug-not-taken`). A slow state that gives null for the bug, from a link that says the bug is shown, counts as a bug shown elsewhere, and is never the pilot's doing. For a link that says the bug is not shown, null is as it should be: the unit steers without this watch, and the steering panel says so.

**When the unit lets go by itself,** `STRG DISENGAGED` is listed on SYSTEM MESSAGES and the lamp flashes. It never begins by itself: it is off after the unit starts, after the unit was switched off, whenever a link is attached, and whenever the way to the bug or the aircraft's profile changes. A unit that is not switched on, or is in its self test, is not to be had for steering or for a test of the bug, whoever asks.

**The test of the bug** (`sim` `test-bug`; `src/core/guidance/probe.ts`). With the unit not steering, a link that is live and a simulator that is not paused: one command for five degrees to the right of where the simulator shows the bug, on a step the bug can stand on. When a slow state shows the bug within the tolerance above of that, it has been seen there, and what is shown afterwards changes nothing. Once a second has gone by since the first command (`PROBE_SHOW_MS`: the bug stays away long enough for the pilot to see it move in the cockpit, which the unit cannot), the test is `taken`, and one more command puts the bug back. After three seconds without the bug having been seen there it is `not-taken`, and the same command is given all the same, in case the first arrives late. Where the simulator does not say where the bug is, the test is `not-shown` and no command is given. A test that is under way when `steer` comes with `on` true, when another aircraft profile is taken up, or when the connection is let go is given up: the command that puts the bug back is given at once, before the profile or the link changes, and the test is `idle` again. One that is under way when the simulator is lost is given up with no command, since none would arrive. A test asked for while one runs, or before the simulator has shown the bug back from the last one (three seconds at the most), is not begun: it would start from the last test's five degrees. A unit that is switched off ends a test with the bug put back as it goes dark. Both commands go through the link as any other, and a recording holds them.

**What a watching display is told** (`steering` of the connection's state, `SteeringPanelState` in `src/core/sim/panel.ts`):

| Field | Values |
|---|---|
| `unitOn` | false while the unit is switched off or in its self test: it then steers nothing and tries no bug |
| `bug` | `fractional`, `whole-degrees`, or `none`: the unit cannot steer through this link |
| `bugShown` | false for an aircraft whose bug the simulator does not show |
| `state` | `off`: the unit does not move the bug. `armed`: asked to, and waiting for a heading to give. `active`: it moves the bug |
| `fault` | why the unit works out no heading, or null while it does: `no-nav` (nothing is heard of the aircraft), `no-leg` (and no heading that was typed either), `not-flying`, `no-airspeed` (which a typed heading does not need), `cross-track` (more than 125 NM from the leg). While it is not null, SYSTEM MESSAGES has `STRG INVALID` |
| `disengaged` | after the unit let go by itself, until it is told to steer again or to stop: `bug-moved` (the bug was moved by hand) or `bug-not-taken` (the simulator never showed the bug where the unit put it); else null |
| `mode` | `track`: along the leg. `join`: turning towards the waypoint of a leg flown direct. `heading`: the heading that the pilot has typed on HEADING VECTOR, in the place of the leg. Null with no heading |
| `headingMag`, `trackMag` | the heading the unit wants and the track it wants it for, degrees magnetic, or null. Given whenever there is a heading, also while `state` is `off`. In the mode `heading` the first is as it was typed, and the second what the wind makes of it |
| `held` | false where the wind is too strong for the aircraft to hold the track |
| `bugMag` | where the unit last put the bug, or null while it moves none |
| `crossTrackNm` | nautical miles to the right of the leg (to its left if negative), or null |
| `besideNm` | how far beside the leg the aircraft is to fly, counted in the same way. 0: on the leg, and while a heading is flown |
| `windFromTrue`, `windKt`, `tasKt` | the wind and the airspeed the unit reckons with, or null |
| `turnBankDeg`, `turnsFrom` | the bank it reckons the aircraft's autopilot to turn with at this speed, and where the figures come from: `usual`, `profile` (the aircraft's profile gives them) or `aircraft` (it has shown them in a turn) |
| `turns` | the four figures that it reckons the aircraft's turns with: `bankLimitDeg`, `turnRateLimit` (0 for none), `rollRateDegPerSec` and `bankPerDegree`, as in a profile (2.6) |
| `trimDeg` | how many degrees to the right of its bug the aircraft has been seen to settle; the bug is put that much to the left |
| `test` | the last test of the bug: `state` (`idle`, `running`, `taken`, `not-taken`, `not-shown`), `fromMag` and `toMag` (where the bug was and where the unit put it), `shownMag` (where the simulator showed it when the test ended) and `tookMs`, each null where it does not apply |

### 2.6 Aircraft profiles

How the heading bug of an aircraft is set and read back, what says that its autopilot flies and that the heading bug steers, and how it turns: `src/core/sim/profile.ts`. A profile is for one simulator, or for any that is reached through FSUIPC. Eight are part of the program; the user's own are files.

| Built-in profile (`id`) | Sets the bug by | Steps |
|---|---|---|
| `stock-xplane` | the dataref `sim/cockpit2/autopilot/heading_dial_deg_mag_pilot` | fractional |
| `xplane-copilot` | the dataref `sim/cockpit2/autopilot/heading_dial_deg_mag_copilot`, read back there too | fractional |
| `stock-msfs` | the event `HEADING_BUG_SET` with one value | whole degrees |
| `msfs-slot-1` | the event `HEADING_BUG_SET` with the heading and slot 1 | whole degrees |
| `msfs-fine` | the event `AP_HEADING_BUG_SET_EX1` with one value, in 16384ths of a circle | fractional |
| `msfs-direct` | the variable `AUTOPILOT HEADING LOCK DIR`, in degrees, written directly | fractional |
| `stock-fsuipc` | the heading bug's place in FSUIPC's table, offset 07CC | whole degrees |
| `fsuipc-control` | the simulator's control 66042 (`HEADING_BUG_SET`), sent through FSUIPC | whole degrees |

The three stock ones are used for every aircraft that no other profile claims. For X-Plane they read the bug where it is written, the servos from `sim/cockpit2/autopilot/servos_on` and the heading mode from `sim/cockpit2/autopilot/heading_status` (2 is heading mode); for MSFS the bug from `AUTOPILOT HEADING LOCK DIR`, and `AUTOPILOT MASTER` and `AUTOPILOT HEADING LOCK`; through FSUIPC the same three at 07CC, 07BC and 07C8. The other five name no aircraft: they are picked by hand.

**A profile file** is JSON, one object, in the profiles folder (section 4). What it leaves out is its simulator's stock profile.

```json
{ "format": "uns-xls-aircraft-profile", "version": 1,
  "name": "My Airbus", "simulator": "msfs",
  "aircraft": { "title": ["A320"], "type": ["A20N"] },
  "headingBug": { "set": { "event": "A32NX.FCU_HDG_SET", "unit": "degrees" },
                  "read": { "variable": "L:A32NX_FCU_AFS_DISPLAY_HDG_TRK_VALUE", "units": "number" },
                  "steps": "whole-degrees" },
  "autopilot": { "engaged": null, "headingMode": { "variable": "L:MY_LATERAL_MODE", "on": [10, 11] } },
  "turns": { "bankLimitDeg": 25, "turnRateLimit": 0, "rollRateDegPerSec": 5, "bankPerDegree": 1.5 },
  "notes": "anything" }
```

| Key | Values |
|---|---|
| `format`, `version` | `uns-xls-aircraft-profile` and 1. Anything else is not read |
| `name` | 1 to 60 characters that can be shown |
| `simulator` | `xplane`, `msfs`, or `fsuipc` for an aircraft that is reached through FSUIPC, in whatever simulator |
| `aircraft` | optional: `title`, up to 8 pieces of text of 2 to 80 characters, and `type`, up to 16 type designators of 2 to 8 letters and digits. See "which profile is used" below |
| `headingBug.set` | X-Plane: the name of a dataref (3 to 200 characters: letters, digits, `_`, `.`, `/`, `-`, `[`, `]`). MSFS: `{ "event", "unit", "index" }`, where `event` is a name of letters, digits, `_` and `.` or `#` and a number, `unit` is `degrees` (whole degrees, the default) or `ex1` (16384ths of a circle), and `index` is 0 to 8 or left out; or `{ "variable", "units" }`, a name of letters, digits, `_`, space, `:` and `.`, and a unit (default `degrees`). FSUIPC: `{ "control": 66042 }`, the simulator's own control for the bug, sent with the heading in whole degrees. Left out: offset 07CC |
| `headingBug.read` | a dataref, or `{ "variable", "units" }` (default unit `number`); null for an aircraft that does not show its bug. Left out: where the bug is written for X-Plane and for an MSFS variable, the stock variable for an MSFS event. Through FSUIPC only null can be said, for an aircraft that leaves the simulator's own bug where it is |
| `headingBug.steps` | `fractional` or `whole-degrees`. Left out: fractional, but whole degrees for an MSFS event in `degrees`, which cannot be fractional, and through FSUIPC |
| `autopilot.engaged` | a dataref, or `{ "variable", "units" }`, that is not zero while the autopilot flies the aircraft; or null. Through FSUIPC only null, here and in the next |
| `autopilot.headingMode` | X-Plane: `{ "dataref", "on" }` with one to eight whole numbers, the values it has while the heading bug steers. MSFS: `{ "variable", "units", "on" }`, where `on` may be left out and the variable then counts as on when it is not zero. Or null |
| `turns` | optional, each of the four optional: `bankLimitDeg` 5 to 45, `turnRateLimit` 0.5 to 8 or 0 for none, `rollRateDegPerSec` 1 to 30, `bankPerDegree` 0.2 to 5 |
| `notes` | optional text of up to 2000 characters, which the program does not read |

**How a file is read** (`src/host/profiles.ts`, `checkProfile`). Only plain files whose names end in `.json` are looked at, in the order of their names, 200 at the most, and none longer than 16 KiB. A file's name has to be letters, digits, dots, hyphens and underscores; it becomes the profile's `id` as `file:<name>`. Everything is checked: a key that this version does not know, a name that cannot be one, a number out of range, an event and a variable at once. A file that does not hold up is left out, with one sentence that names the place (`"headingBug.set.event" has to be the name of an event, ...`); the first 20 such are told to a watching display. The names in a profile go to the simulator as they are, which is why they have to look like names and nothing else: no profile can carry calculator code or a path.

**Which profile is used** (`selectProfile`; the link manager, `src/host/simlink/manager.ts`). The one picked by hand, if it is for the simulator of the link in use. Otherwise the best fit for the aircraft that the simulator says is loaded: a profile fits if its `aircraft` asks for something and all of it holds, where a `title` holds if the aircraft's name has one of its pieces in it (letter case aside) and a `type` holds if the aircraft's type is one of those listed; a profile that asks for a name comes before one that asks only for a type, a file before a built-in one, a longer piece of a name before a shorter. Otherwise the stock profile. A choice by hand is dropped when the simulator names another aircraft, when another connection is chosen, and when it names no profile for the simulator in use; it is not kept between runs. MSFS and X-Plane's Web API give the aircraft's name and type; X-Plane over UDP gives the type alone.

**What a change of profile does.** The link is told (`ProfiledLink.useProfile`), and takes the profile up on the connection that is open: it stays live. The unit is told (`Cdu.simAircraft`): it stops steering until the pilot says so again, forgets what it had learned of the aircraft's turns and of where it settles beside its bug, forgets the last test of the bug, and reckons its turns with the profile's `turns`, or with the usual figures where the profile has none.

**What a watching display is told** (`profiles` of the connection's state, `ProfilePanelState`): `inUse` (the `id` and `name` of the profile, `by`: `hand`, `aircraft` or `stock`, `how` it sets the bug in a few words, and `readBack`), or null for a link that profiles do not apply to; `byHand`, the id picked by hand or null; `choices`, the profiles for the simulator in use (`id`, `name`, and `file` or null); `problems`, the files that could not be used (`file`, `reason`: at most 300 characters, with what cannot be shown replaced, because a reason may quote the file); and `hasFolder`. `read-profiles` is carried out once a second at the most, whoever asks and however often; what was asked for in between is one more reading when the second is over.

### 2.7 The sensors of a map gauge

What a traffic computer and a weather receiver give to a map gauge, as in an aircraft: the gauge works none of it out itself. An interface inside the host process, `Sensors` in `src/core/bus/sensors.ts`, with `traffic` and `weather`, each null while there is none. The gauge reads them when it draws. The built-in simulator has both. For any other link the host has both and feeds them with what the link delivers (`Surroundings` in `src/core/sensors/surroundings.ts`): the first is wired to the gauge while the link's `capabilities` say `traffic`, the second while they say `rain`. So X-Plane has both, MSFS and a recording that holds other aircraft have the first.

**The traffic computer** (`TrafficSensor`): `read()` gives `mode` (`off`, `standby`, `test`, `ta-only`, `ta-ra` or `failed`), `headingTrue` (which way the nose points, from which the bearings are counted), and the `targets`. `select()` is the switch on the display: `off`, `standby`, `test` or `on`.

| Field of a target | Meaning |
|---|---|
| `id` | the same for one aircraft as long as it is followed |
| `distanceNm`, `bearingRelative` | how far, and in which direction clockwise from the nose. The bearing is null where the direction is not known |
| `relativeAltitudeFt` | how far above one's own aircraft, below if negative. Null for one that does not say |
| `trend` | `up` or `down` from 500 feet a minute on, otherwise `level` |
| `threat` | `other`, `proximate` (within 6 miles and 1,200 feet), `ta` or `ra` |

One traffic computer (`src/core/sensors/traffic-computer.ts`) judges the aircraft of every simulator, by the thresholds of TCAS II version 7.1 (`threat.ts`), and hears those within 40 miles and 9,900 feet. An advisory stands for six seconds after its cause is gone. While the user's aircraft is less than 1,700 feet above the ground, another one less than 380 feet above that ground is taken to stand on it, and is not shown. The simulator's own word for an aircraft (`threat` in section 2) takes the place of the computer's. `failed` is the mode while the simulator is not there, or has said nothing of others for ten seconds.

How the others move is worked out by `Tracks` (`tracks.ts`): speed, track and climb from one report to the next. **One reading is not believed**: a place that is said twice reads as a halt and one that is left out as a leap, and either would be a collision course for an aircraft that flies along in front of the user's. How an aircraft moves is known when two readings one after the other agree, which takes three reports; a new reading is taken by six tenths if the aircraft can have changed its speed so far (60 knots in a second), and otherwise waits for the next to bear it out. Until its motion is known an aircraft is a threat only by how near it is, and one's own speed is not held against it. Between two reports each goes on as it went; the place in a report is always taken as it is; one that is missing from the reports is followed for three and a half seconds more; and one that would have had to fly faster than 2,500 knots is another one.

Movement goes by the time that is flown (`FlightClock`, `flight-clock.ts`). That is the clock of the simulated world, so nothing moves in a pause and everything moves faster under time acceleration. But only what goes forward beyond where the clock has been is counted, and only as much as can have passed (by the measure of the flight times, section 2). So a simulator that is slower than it says, and is put back a little by every reading, counts for what it has really flown; and a clock that is set to the evening or back to the morning moves nobody. Where the simulator's clock is held (it has not moved in three seconds without a pause), or there is none, the clock in the room takes its place.

**The weather receiver** (`WeatherSensor`): `read()` gives `now`, the time in the simulated world from which every age is counted; `radar`, the ground radars' last picture or null; and `strikes`, the lightning of the last three minutes as places with their times, or null where nothing hears lightning: then there is no Stormscope, and its page and its overlay are not offered. A picture has `issuedAt`, its south-west corner, the width of a cell in degrees, `rows` and `columns`, and for each cell a level from 0 to 4: nothing, and echoes from 15, 30, 40 and 50 dBZ on; or 255 where no radar sees.

From X-Plane's rain the picture is put together by `RadarMosaic` (`radar-mosaic.ts`): cells of two minutes of arc, six degrees north and south of the aircraft and eight east and west. Every place goes into its cell; of several within twenty seconds of the first the greatest ratio counts, the next one after that takes the place of them all, and what is older than fifteen minutes is not believed. Places more than a degree outside the picture are not taken. A cell that nothing was said of takes the level of the nearest within two cells. The ratio becomes a level at 0.1, 0.6, 0.75 and 0.88: **nobody documents what X-Plane's ratio means in dBZ, so this scale is the project's own** (`LEAST_RATIO`; the upper three are where the radar that Laminar has published for its Baron changes colour). The first picture is made ten seconds after the first word of rain, the next ones every ten seconds while new country comes in and otherwise every minute. X-Plane does not say where its lightning strikes, so `strikes` is null.

### 2.8 The built-in simulator's page

`simulator.html`, served beside the display. It is a display like any other: it says hello, sends `world` `watch`, and asks for things with `world` `command`. The types and the check of a command are in `src/core/world/control.ts`.

| Command (`do`) | With | What it does |
|---|---|---|
| `pause` | `on`: boolean | stops the world, or lets it go on |
| `rate` | `rate`: 1, 2, 4 or 8 | how many times as fast as the clock the world goes |
| `place` | `at`: an identifier (`SLI`, `KSNA`), an airport and one of its runways with a blank between them (`KSNA 20R`), or nothing: where the active flight plan begins; `on`: `runway` or `air` | puts the aircraft there. On a runway it stands; without a runway's name it is the longest, from the end that is into the wind. In the air it flies towards the plan's next waypoint, if the plan has this one. Letters are raised and blanks taken together; at most six and four characters |
| `takeoff` | nothing | the aircraft rolls, lifts off, and follows its heading bug from 400 feet above the runway on |
| `aircraft` | `kind`: `piston`, `turboprop` or `jet` | another aircraft, with that kind's speed |
| `altitude` | `feet`: -1,000 to 60,000 | climbs or descends there, no higher than its kind goes. Told to fly lower than an airport it is over, it lands |
| `speed` | `knots`: 0 to 1,000, true airspeed | no slower than it can fly, no faster than it can go |
| `heading` | `magnetic`: 0 to 360 | moves the heading bug, as the pilot's hand would |
| `heading-mode` | `on`: boolean | whether the aircraft follows the bug |
| `wind` | `fromTrue`: 0 to 360; `knots`: 0 to 200 | |
| `weather` | `kind`: `clear`, `scattered`, `line` or `rain` | another weather, made round the aircraft at once |
| `traffic` | `density`: `none`, `light`, `normal` or `heavy` | 0, 6, 14 or 32 other aircraft |
| `intruder` | `from`: `ahead`, `left`, `right`, `behind` or `climbing` | sends an aircraft that will meet this one in 75 seconds, if nobody turns |

What cannot be done is not done, and `refused` in the state says why, until a command is carried out.

The `state` (`WorldState`): `paused`; `rate`; `time` (UTC in the world); `aircraft` (`kind`; `phase`, one of `parked`, `takeoff`, `flying`, `rollout`; `lat`, `lon`; `near`, the place in words; `altitudeFt`; `heightFt` above the ground; `headingMag`, `trackMag`; `groundSpeedKt`, `tasKt`; `verticalSpeedFpm`); `told` (what it was told to fly: `altitudeFt`, `tasKt`, the bug as `bugMag`, `headingMode`); `wind`; `weather` (`kind`, how many `storms`, the `nearest`, and the age of the radar's picture, `pictureAgeS`); `traffic` (`density`, `count`, the `nearest`, and the `alert`: `ta`, `ra` or null); `terrain`, the highest ground at the aircraft and whether that is water, or null where none is loaded; and `refused`.

The link that runs it says of itself: kind `internal`, label `SIMULATOR`, simulator `built-in simulator`.

### 2.9 Gauges beside the unit

The host runs a rack of gauges beside the unit; today there is one, the map display (`mapdisplay`). A gauge hands over a finished picture, not a model of text, and has buttons, knobs and lamps of its own.

**Its panel**, in `welcome`: `gauge`, `name` (`map display`), `display` (`width`, `height`, `palette`), `controls` (each an `id`, a `kind` of `button` or `knob`, and a `label`), and `lamps`, their names. The map display has 320 by 234 pixels; the buttons `POWER`, `MAP`, `WX`, `TRFC`, `TERR`, `AUX`, `KEY1` to `KEY5`, `JOY_UP`, `JOY_DOWN`, `JOY_LEFT`, `JOY_RIGHT`; the knobs `BRT`, `OUTER`, `INNER`; and the lamps `MAP`, `WX`, `TRFC`, `TERR`, `AUX`, `MODE`, `RNG_UP`, `RNG_DOWN`, `VIEW`, `OVLY`, `FAULT`.

**Its picture**, a `frame`:

| Field | Meaning |
|---|---|
| `gauge`, `seq` | which gauge, and a number that goes up by one with each picture that differs from the one before |
| `width`, `height` | in pixels |
| `palette` | the colours as `#rrggbb`; a pixel is the number of one of them. The first is the unlit screen |
| `brightness` | 0 (dark) to 1 |
| `bits` | 1, 2, 4 or 8: how many bits a pixel takes, the least that holds the palette |
| `data` | the pixels, packed row by row from the top, each row beginning on a byte and the first pixel in the highest bits; deflated (raw, without a header), and written as base64 |

A picture of the map with the land under it is about 15,000 characters, one without it about 7,000, and the other pages 2,000 to 5,000 (measured). A picture that comes while the display is unpacking the one before must not overtake it.

**Lamps** are the bezel's own: `{"type":"lamps","gauge":"mapdisplay","lamps":{"MAP":true,"WX":false}}`, always all of them.

A gauge is drawn only while at least one display shows it. It has its time and its wires all along.

## 3. Flight recording file

Everything a simulator link delivered, with the time each item arrived, so that a flight can be played back into the unit exactly as it happened: for tests, for bug reports, and for developing without a simulator. Defined in `src/core/sim/recording.ts`; format name `uns-xls-flight`, version 1.

Text, one JSON value per line:

| Line | Contents |
|---|---|
| first | the header: `format`, `version`, the `kind` and `label` of the link it came from, when recording `started` (ISO 8601), the `app` version that wrote it, and `ownship`: the order of the values in an ownship line |
| `{"t":1250,"o":[...]}` | an ownship sample, values in the header's order |
| `{"t":1300,"s":{...}}` | a slow state |
| `{"t":0,"l":{...}}` | a link status |
| `{"t":1300,"a":[[id,lat,lon,altitudeFt,onGround,threat],...]}` | the other aircraft, as the link told of them: about once a second all of them, or some of them several times a second. The fields of section 2, positions to five decimals, the altitude in whole feet or null, 1 for one on the ground and 0 for any other. No more than 250 on a line, those in the air first, and no more are read from one |
| `{"t":1300,"g":{...}}` | what the unit steered by at that moment, written with each slow state: `state`, `fault`, `disengaged`, `mode`, `headingMag`, `trackMag`, `bugMag`, `crossTrackNm`, `besideNm`, and only where it is not 0), `windFromTrue`, `windKt`, `tasKt`, `turnBankDeg`, `turnsFrom`, `trimDeg`, as in 2.5, rounded. Since the fifth part also `on` (whether the unit was switched on and past its self test), `bug` (`fractional`, `whole-degrees` or `none`), `turns` (the bank limit, the limit on the rate of turn, the roll rate and the bank for each degree, as an array in that order), and `test`, the last test of the bug, once there was one |
| `{"t":1320,"w":{...}}` | the leg being flown, or null: `from` (null for a leg flown direct), `to`, `start` and `end` as `[latitude, longitude]`, `joining` (still turning towards the waypoint of a direct leg), `change` (`AUTO` or `MAN`), `alert`, `next`, and `way`: what is flown, `track` (straight from `start` to `end`), `course` (straight too, on a course that leads to `to` and does not begin at `from`: `start` is where the course is abeam that waypoint; or a course that the pilot has typed, with `from` null), `arc`, `hold` (a pattern at `to`), `procedure-turn` (the turn on the way to `to`), `heading` (a heading that the pilot has typed is flown, and the leg waits) or `beside` (a line beside the leg, `besideNm` of the `g` line from it). A line without it is from before there was anything but tracks, and a word that a reader does not know is read as `track`. At the start, and whenever one of these changes |
| `{"t":1320,"p":{...}}` | the aircraft profile in use, or null, in the same way: `id`, `name`, `simulator` (`xplane`, `msfs` or `fsuipc`: what it is for, and so what is flown), `by` (`hand`, `aircraft` or `stock`: why this one), `how` (how it sets the bug, in words), `readBack` (false for an aircraft that does not show its bug) and `fault` (what is wrong with it, or null) |
| `{"t":1310,"b":71.1}` | a heading the unit gave the link to set the bug to, degrees magnetic, as it was given; the two commands of a test of the bug included. A link that is not live in that moment drops the command: whether it arrived is in the slow states that follow |

The header is written once the link has found its simulator: the connection that looks for any simulator does not know its `kind` and `label` before that. What is recorded until then (a thousand lines at the most) follows it, with the times it had.

`t` is milliseconds since recording started, on a clock that does not jump. Ownship lines are arrays because there are 20 of them a second; three hours come to about 30 MB, and twenty other aircraft add 10 to 15. A version of UNS-XLS from before the `a` lines passes over them. Where it rained is not recorded: that would be many times as much as all the rest. New values are added at the end of the ownship order, so old files simply lack them.

A recording is read as untrusted input, a line at a time (`RecordingLines`):

- Every value is checked as a link's samples are (section 2). A line that does not hold up is left out and counted. With more than 1000 such lines the file is refused: it is damaged beyond use, or is something else.
- A well-formed line of a kind this version does not know (a `t` and some other key than `o`, `s`, `l`, `a`) is passed over and not counted, so that a later version can record more. The `g`, `b`, `w` and `p` lines are read in this way: a replay plays what a simulator delivered, and the unit that watches it works out its own steering. They are there for whoever studies a flight afterwards, and add 2 to 3 MB to an hour of flight, which takes 9 MB in all through X-Plane's Web API and 15 at 20 samples a second. `node tools/flight-report.mjs` does that: it reads them (`readUnitLine` in `src/core/sim/unit-lines.ts`) as strictly as the rest, and says what the flight shows.
- A line longer than 16,384 characters is not read. Empty lines mean nothing; more than 10,000 of them and the file is refused. A byte-order mark at the start, Windows line ends and a last line without a line end are accepted.
- Time never runs backwards: an event earlier than the one before it is played at that one's time.

The replay link reads the file a stretch at a time, about 10 seconds of recording ahead of what it plays and never more than about 20,000 events, each of the other aircraft in one counted as an event more, so that a flight of many hours is never in memory as a whole and a file of any size or content cannot stop the host. A file that cannot be opened is reported in words that hold no path (`the recording could not be read: the file is not there`); the path goes to the log only.

## 4. Files the host keeps

**Settings** (`settings.json` in the application's data folder; on macOS `~/Library/Application Support/uns-xls/`). One JSON object. Every value is checked when the file is read; a missing or damaged file gives the defaults. Written through a temporary file, readable by its owner only.

| Key | Values | Default |
|---|---|---|
| `window` | `x`, `y` (or null), `width`, `height` of the main window's content, or null | null |
| `alwaysOnTop` | boolean | false |
| `selfTestSeconds` | 1 to 30 | 3 |
| `networkDisplays` | boolean: accept displays on other devices | false |
| `port` | 1024 to 65535, or 0 for a free one | 0 |
| `pairingToken` | 8 to 64 letters, digits, `_` or `-`, or null. Created when network displays are first switched on | null |
| `simulator` | the choice of simulator connection (2.4): `link`, `host`, `port`, `recording` | `link` `off`, the rest null |
| `navDatabase` | the navigation database in use (6.1): the name of its file, lower-case letters, digits and hyphens ending in `.sqlite`, or null. Never a path | null |
| `show` | what the unit's windows show: `both` (the map display above the unit), `map` or `unit` | `both` |

`UNS_XLS_USER_DATA=<folder>` makes a run keep its settings and log somewhere else.

**Log** (`logs/uns-xls.log` in the same folder). One line per event: an ISO 8601 time, `INFO`, `WARN` or `ERROR`, the message. At 1 MB the file becomes `uns-xls.log.1` and a new one starts. The pairing token is never written to it.

**Stored flight plans** (`flight-plans.json` in the same folder; `data/user/flight-plans.json` for the no-install runner, or `flight-plans-<port>.json` there when it runs on another port than 5173, or the file named with `--plans=`). One JSON object, written whole each time a stored plan changes, through a temporary file that takes the place of the real one. The active flight plan is not in it.

```json
{ "format": "uns-xls-flight-plans", "version": 3,
  "plans": [ { "number": 6,
    "waypoints": [
      { "ident": "KDAL", "kind": "airport", "lat": 32.84717, "lon": -96.85183, "region": "USA", "icaoRegion": "K4" },
      { "ident": "WAIVE", "kind": "fix", "lat": 38.2, "lon": -97.4, "procedure": "approach", "role": "IAF" },
      { "ident": "RW35", "kind": "runway", "lat": 38.05, "lon": -97.27, "airport": "KEWK", "procedure": "approach", "role": "MAP" },
      { "ident": "CANB", "kind": "ndb", "lat": 38.1, "lon": -97.3, "procedure": "approach", "role": "HP", "missed": true,
        "hold": { "inbound": 356, "variation": 4, "turn": "L", "minutes": 1, "exit": "MANUAL" } } ],
    "procedures": { "approach": { "airport": "KEWK", "ident": "N35", "name": "NDB", "transition": "WAIVE", "runway": "RW35" } } } ] }
```

| Key | Values |
|---|---|
| `format` | `uns-xls-flight-plans`. Anything else is not read |
| `version` | 3, which is what is written. Version 1 had no procedures, and version 2 had nothing of how a waypoint is come to: both are still read. A file of any other version is not read at all: another version of the program wrote it |
| `plans` | a list, in the order of the numbers. A plan that is not there has no entry |
| `number` | 1 to 56, each once. Of two entries with one number the first is taken |
| `waypoints` | 1 to 50 waypoints, in the order they are flown. A stretch of an airway is here as its waypoints, like any others: the file does not say which airway they came from. The waypoints of a departure, an arrival or an approach are here too, each marked with which |
| `ident` | one to six capital letters and digits |
| `kind` | `airport`, `runway`, `marker`, `vor`, `ndb`, `fix`, or `pilot` for a waypoint of the pilot's own |
| `lat`, `lon` | degrees, north and east positive, within 90 and 180 |
| `region`, `name`, `airport`, `frequency`, `variation`, `elevation` | optional, as the waypoint page shows them: the region's name on the unit, the place's name, the airport of a runway, megahertz or kilohertz, degrees east positive, feet |
| `icaoRegion` | optional: the two capital letters or digits by which the navigation data tells apart places of one name (`K2`, `LF`). The unit shows it nowhere; a `.pln` file wants it (section 7.2). Written without a new version number: a file without it is read as before, and a reader that does not know it passes it over |
| `procedure` | optional, on a waypoint: `sid`, `star` or `approach`, for a waypoint that belongs to the plan's departure, arrival or approach |
| `role` | optional, on a waypoint of an approach: what it is to the approach. One of `IAF`, `ARC`, `PT`, `HP`, `FCF`, `FAF`, `MAP` |
| `missed` | optional, on a waypoint of an approach: `true` for one that lies beyond the missed-approach fence |
| `arc` | optional, on a waypoint of a procedure (since version 3, like the four below): the leg to it goes round an arc. `lat` and `lon` of the centre, `nm` its radius, `turn` `R` (clockwise) or `L`, and `dme` `true` for one that is flown by a DME distance |
| `course` | optional, on a waypoint of an approach: the course on which it is come to, in degrees true, where that is not the straight way from the waypoint before |
| `turn` | optional, on a waypoint of an approach: the side, `R` or `L`, by which the aircraft turns onto the way to it, where the navigation data says so |
| `procedureTurn` | optional, on a waypoint of an approach: the procedure turn that is flown there. `inbound` and `aside`, the course back and that of the leg to the side, true; `turn`, the way the aircraft turns back; `within`, how far from the waypoint it stays, in nautical miles; `variation`, by which the two courses are magnetic on the chart |
| `hold` | optional, on any waypoint: the holding pattern there. On a waypoint that belongs to no procedure it is the pilot's own, whatever `pilot` says. `inbound`, the inbound course, true; `variation`, by which it is shown, or null where it was given as a true one; `turn`, `R` or `L`; its leg as `minutes` (1 to 9.9) or as `nm` (1 to 50), one of the two; `exit`, `MANUAL` or `AUTO`; and `pilot` `true` where the pilot programmed it |
| `overfly` | optional: `true` for a waypoint that is flown over before the aircraft turns |
| `unnamed` | optional: `true` for a place of an approach that the navigation data gives no name. Its `ident` (`D070N`) is the unit's own, and a flight plan file for a simulator gives the place by its position |
| `procedures` | optional, on a plan: `sid`, `star` and `approach`, each the record of one procedure. A plan with none has no such key |
| `airport`, `ident`, `name`, `transition`, `runway` of a record | the airport's identifier; the procedure's name in the navigation data (`ELMAA5`, `N35`); what the unit calls it (the same for a departure or an arrival, the type for an approach: `NDB`, `RNAV Y`); the transition and the runway, each a name of up to six characters or `null` where the procedure has none |

A discontinuity is the active plan's alone, and the active plan is not in this file. A stored plan never has one, so the file has no key for it.

**How it is read.** A plan is all of its waypoints or it is nothing: one waypoint whose `ident`, `kind` or position cannot be right leaves the whole plan out, and the other plans are still read. An optional value that cannot be right is left out and the waypoint kept. A waypoint of kind `pilot` is one place in every plan: the plan with the lowest number says where, and a later plan that differs is brought into line. Plans that would hold more than 999 different pilot waypoints between them are left out. Everything left out is reported.

**How procedures are read.** A procedure is its record and its waypoints together, or it is forgotten, and the plan and its waypoints are kept either way. A record with a value that cannot be right is forgotten, and so is one with an `arc`, a `course`, a `turn`, a `procedureTurn` or a `hold` of its own that cannot be right: without it the plan would lead another way. (A `hold` with `pilot` `true` is something more, and is only left out.) So are waypoints marked for a procedure of which the plan has no record, and a record whose waypoints are not together in the plan, one after another. The waypoints of a forgotten procedure are kept as plain waypoints, without `procedure`, `role`, `missed`, and all that says how they are come to; a hold of the pilot's own stays. A `role` or `missed` on a waypoint that is not an approach's is left out. Each of these is reported, but for the last.

**A file that could not be read whole** (damaged, of another version, with a plan left out, or larger than 4 MB) is never written over before a copy has been kept beside it, as `flight-plans.unread-<YYYYMMDDTHHMMSS>.json`. A file larger than 4 MB is moved there instead of copied, without being read. If no copy can be kept, nothing is written for the rest of the run and the file stays as it was found.

**Navigation databases** (`navdb/` in the same folder; `data/navdb/` for `tools/navdb.mjs`). One file for each source and cycle that was imported, in the format of section 6.1. A file being written has `.part` after its name and is removed if the import does not finish.

**Recordings** (`recordings/` in the same folder; `dist/recordings/` for the no-install runner). One file per recorded flight, `flight-YYYYMMDD-HHMMSS.jsonl` by the UTC time recording started, in the format of section 3. A recording stops at 500 MB, when the connection is changed, and when the program quits.

**Aircraft profiles** (`profiles/` in the same folder; `data/user/profiles/` for the no-install runner). One JSON file for each profile of the user's own, in the format of section 2.6. Read when the program starts and when a display asks (`sim` `read-profiles`). The program never writes there. Two examples to copy from are in the project, in `profiles/examples/`.

**The map display's memory** (`mapdisplay.json` in the same folder; beside the stored flight plans for the no-install runner, `mapdisplay-<port>.json` on another port than 5173). What the map display keeps while it is off: a JSON object with `format` `uns-xls-unit-memory`, `version` 1, `unit` `mapdisplay` and `entries`, each a text by its key. The keys: `knob.power` (`1` for on) and `knob.brightness` (1 to 10); `map.setup`, the settings of the AUX pages as JSON text; `map.topography` (`1` for the page with the land); and for each page what is laid over it, `map.overlays`, `stormscope.overlays`, `nexrad.overlays`, `traffic.overlays` and `terrain.overlays` (the words `plan`, `storm` and `traffic` with blanks between them). Written whole a moment after a change, through a temporary file. A file that cannot be read is put aside as `mapdisplay.json.unreadable-<time>` before anything is written.

**The map display's data card** (`mfd/` in the same folder; `data/mfd/` for the no-install runner): the newest file of section 6.3 there.

**The ground** (`map/` in the same folder; `data/map/` for the no-install runner, and for the application while it is run from the project and has no folder of its own): `terrain-us.sqlite` and `terrain-world.sqlite` (section 6.4), and `lines.json` (section 6.5). Each may be missing.

## 5. Skin file

`skins/<name>/skin.json` says where everything is on a bezel picture, so that a different picture needs no code change. All positions are pixels in the picture, origin top left. This is the unit's:

| Key | Contents |
|---|---|
| `image`, `size` | the picture's file name and its width and height |
| `glass` | the display area: `rect` as x, y, width, height; corner `radius`; `color` |
| `text` | the 10 by 24 grid: `left` and `right` edges, the five line-select heights `lskY`, how each pair of lines sits about its key (`pairOffsetY`, `pairPitch`), `capHeight`, glyph and stroke ratios, and where the carets go |
| `scratchpad` | the strip below line 10: `rect`, text edges, `centerY`, `capHeight` |
| `lamps` | `msg`: `center` and `radius` |
| `colors` | the colour of each colour name in the screen model |
| `keys` | 67 entries of `id` (a key name) and `rect` |

A gauge's skin (`skins/map-display/skin.json`) has `gauge`; `image` and `size`; `screen`, the `rect` the picture goes into and its `color` when dark; `controls`, each an `id` of the panel with, for a button, its `rect` (and `round` for a round one), and for a knob its `center` and `radius`, the outer one of two on one shaft first; and `lamps`, each with a `rect` and a `color`: a bar that shows when it is lit, or, with `legend`, a label that the picture has lit and that is shaded with the color while it is not. A skin that leaves out a control or a lamp of the panel, or names one that the panel does not have, is said to be wrong when it is loaded.

## 6. Navigation data

### 6.1 The database file

One file of SQLite for one source and one cycle, written and read by `src/host/navdb/database.ts` through Node's own `node:sqlite`. Layout version 3 (version 1 had `meta` and `fix` only; version 2 had nothing of a runway's length). The file is a cache of files the user already has, so nothing upgrades it in place: a file whose `schema` is not this program's version is refused, and the data is imported again.

| Table | Columns |
|---|---|
| `meta` | `key` and `value`, both text. The keys: `schema` (the layout version); `source` (for example `FAA CIFP`); `cycle` (four digits); `coverage` (two letters: `WW` for the world, or the part covered, such as `US`); `effective` and `expires` (`YYYY-MM-DD`: the day the cycle comes into force and the day the next one replaces it); `imported` (ISO 8601); `file`, `fileBytes` and `fileChanged` (the name without its folder, the size and the time of last change of the file that was read) |
| `fix` | every identifier that can be typed. `ident`; `kind`, one of `airport`, `runway`, `marker`, `vor`, `ndb`, `fix`; `region` (ICAO, two characters, or empty); `area` (the source's own area code, or empty); `airport` (the airport a runway, marker, terminal waypoint or terminal navaid belongs to, or null); `lat` and `lon` (degrees, north and east positive); `cell` (the one-degree square the position lies in, `(floor(lat) + 90) * 360 + floor(lon) + 180`); `name`; `frequency` (MHz, or kHz for an NDB); `variation` (degrees, east positive: the magnetic variation, or for a VHF navaid its declination); `elevation` (feet); `class` (the source's own class for a navaid); `runway_length` (whole feet: for an airport the length of its longest runway, for a runway its own; null for everything else and where the source does not say); `runway_surface` (for an airport, what that runway is made of: `H` hard, `S` soft, `W` water; null where the source does not say or does not know). One more `kind` is `ils-dme`, the DME of a landing system: procedures measure from it, so it is here, and looking an identifier up passes it over |
| `airway_segment` | one stretch of an airway, from a fix to the next. `airway` (its name); `area`; `seq` (the source's number for the fix it leaves from); `from_ident`, `from_region`, `from_kind`, `from_fix` and the same four with `to_`; `route_type` (`O` ground-based, `R` RNAV); `level` (`H`, `L`, `B` or empty); `direction` (`F` only as listed, `B` only the other way, empty for either); `course` and `course_at_end` (magnetic degrees, leaving the first fix and arriving at the second); `distance` (NM); `min_altitude`, `min_altitude2`, `max_altitude` (feet; the two lowest are one for each direction where they differ) |
| `procedure` | `id`; `airport`; `region` (the airport's); `kind`, one of `sid`, `star`, `approach`; `ident` (for example `CHANL3`, `I20R`) |
| `leg` | one leg, as published. `procedure` (the row of `procedure`); `route_type` and `transition` (which part of the procedure: the source's one-character code, and the runway, enroute fix or approach transition it is for); `seq`; `path` (one of the 23 ARINC 424 path and termination codes); the fix as `fix_ident`, `fix_region`, `fix_kind`, `fix`; `description` (the source's four characters for what the fix is to the procedure); `turn` (`L`, `R`, `E` or null) and `turn_flown` (1 when the direction is part of the procedure); `rnp` (NM); the recommended navaid as `navaid_ident`, `navaid_region`, `navaid_kind`, `navaid`, or `navaid_localizer` when it is a localizer; `arc_radius` (NM); `theta` (degrees) and `rho` (NM) from that navaid; `course` (degrees) and `course_true` (1 when not magnetic); `distance` (NM) or `hold_minutes`; `altitude_description`, `altitude1`, `altitude2`, `transition_altitude` (feet); `speed_limit` (knots) and `speed_description`; `vertical_angle` (degrees, negative down); the centre fix as `center_ident`, `center_region`, `center_kind`, `center`; `multiple_code`, `gnss`, `qualifier1`, `qualifier2` as the source has them |
| `localizer` | `id`; `airport`; `region`; `ident`; `category`; `frequency` (MHz); `runway`; `lat`, `lon`; `bearing` (degrees) and `bearing_true`; `gs_lat`, `gs_lon`, `gs_angle` (degrees) for the glide slope; `declination`; `crossing_height` (feet) |

A stretch or a leg names each of its places twice. By identifier, region and kind (`airport`, `runway`, `vor`, `ndb`, `fix`, `localizer`), as the source does; and by the row of `fix` or `localizer` that the importer found for it. The row is null when the source names a place it does not hold: the stretch or the leg is kept, and whoever reads it gets the name without a position.

Indexes on `fix.ident`, on `fix.airport, kind` and on `fix.cell, kind`; on `airway_segment.airway, area, seq`; on `procedure.airport, kind, ident`; on `leg.procedure`; and on `localizer.airport, ident`. Rows of `leg` are in the order the legs are flown, and are read back in that order.

A database is written beside its target, as `<name>.part`, and moved over it when it is whole. It is opened read-only. What it says is checked before it is believed, whoever wrote it: a value in `meta` that does not have its form is replaced by a default or left out, and a row whose identifier, kind or position cannot be right is passed over. A database that can no longer be read finds nothing, and says so in the log once.

Looking an identifier up gives every row with that identifier: nearest first when the unit has a position, otherwise in the order written, and never more than 99. An airport comes with its runways and markers (the rows that name it in `airport` and have its `region`), in the order of their identifiers.

**The airports nearest to a position** (`NavSource.nearestAirports`, for the closest airports of the direct-to key) are the rows of kind `airport` with `runway_surface` `H` and a `runway_length` of at least the length asked for, nearest first, no more than asked for and none farther than asked for: the unit asks for nine, 999 nautical miles and 3,000 feet. They are found through `cell`: the squares that hold every place within a distance of the position are worked out (`cellsWithin` in `src/core/navdb/grid.ts`: the rows the distance reaches north and south, and in each row the columns it reaches east and west, in two runs where it crosses the date line and the whole row where a pole is within it), each run of squares is one query on the index of `cell`, and the rows found are put in order by their distance on a sphere. The search goes 60 miles out, then 180, then 540, then as far as asked, and stops as soon as it has as many airports as wanted within the distance it has looked through: no airport outside that distance can then be nearer than those. An airport whose row does not say both how long and how hard its runway is, is not given.

An airway is read as all the stretches of its name, a procedure as all the legs of one airport, kind and name. **A procedure is all of its legs or it is nothing:** if one row of it cannot be right, none of it is given, and the same holds for an airway and its stretches. The log says so once.

A file is named after its source and cycle in lower case, for example `faa-cifp-2613.sqlite`. The settings name the database in use by that name and nothing else, so that no file can point the program at a path.

### 6.2 ARINC 424 files

What the importer reads: the FAA's `FAACIFP18`, which is ARINC 424-18. Text, one record to a line of 132 characters, in fixed columns counted from 1. Column 1 is `S` for a standard record; the section is in column 5; the subsection is in column 6, or in column 13 for what belongs to an airport. Column 22 numbers the lines of one record, and only the first (`0` or `1`) is read.

| Record | Section | What is taken, and from which columns |
|---|---|---|
| VHF navaid | `D` | identifier 14-17, region 20-21, frequency 23-27 (hundredths of MHz), class 28-32, the VOR's position 33-51 (or the DME's, 56-74, where there is no VOR), declination 75-79, the DME's elevation 80-84, name 94-123. The DME of an ILS or MLS (class with `I`, `N` or `P` second) is read and left out of the database |
| NDB | `DB`, and `PN` under an airport | identifier 14-17, region 20-21, frequency 23-27 (tenths of kHz), class 28-32, position 33-51, variation 75-79, name 94-123 |
| Enroute waypoint | `EA` | identifier 14-18, region 20-21, type 27-29, position 33-51, variation 75-79, name 99-123 |
| Airport | `P`, `A` in 13 | identifier 7-10, region 11-12, IATA code 14-16, longest runway 28-30 (hundreds of feet), what that runway is made of 32 (`H` hard, `S` soft, `W` water, `U` not known), position 33-51, variation 52-56, elevation 57-61, name 94-123 |
| Terminal waypoint | `P`, `C` in 13 | its airport 7-10, and the rest as an enroute waypoint |
| Runway | `P`, `G` in 13 | its airport 7-10, identifier 14-18 (`RW02L`), length 23-27 (feet), bearing 28-31 (tenths of a degree magnetic, or whole degrees and `T`), threshold 33-51, threshold elevation 67-71, width 78-80 |
| Localizer | `P`, `I` in 13 | its airport 7-10, identifier 14-17, category 18, frequency 23-27, runway 28-32, position 33-51, bearing 52-55, glide slope position 56-74, glide slope angle 88-90 (hundredths of a degree), declination 91-95, crossing height 96-97 |
| A fix of an airway | `ER` | airway 14-18, sequence 26-29, the fix 30-34 with its region 35-36 and section 37-38, description 40-43 (`E` in 41: the airway stops here), route type 45, level 46, direction 47, course out 71-74, distance to the next fix 75-78, course in 79-82, lowest altitudes 84-88 and 89-93, highest 94-98. Two fixes in a row make a stretch, unless the first ends a run |
| A leg of a departure, an arrival or an approach | `P`, with `D`, `E` or `F` in 13 | airport 7-10, procedure 14-19, route type 20, transition 21-25, sequence 27-29, the fix 30-34 with region 35-36 and section 37-38, description 40-43, turn 44, RNP 45-47 (two digits and the power of ten to divide by), path and termination 48-49, turn must be flown 50, recommended navaid 51-54 with region 55-56 and section 79-80, arc radius 57-62 (thousandths of NM), theta 63-66, rho 67-70, course 71-74 (or whole degrees and `T`), distance 75-78 or `T` and minutes, altitude description 83, altitudes 85-89 and 90-94 (feet, or `FL` and three digits), transition altitude 95-99, speed limit 100-102, vertical angle 103-106 (hundredths of a degree), centre fix 107-111 with region 113-114 and section 115-116, multiple code 112, GNSS indicator 117, speed description 118, qualifiers 119 and 120 |

For airways and procedures the lines of one record are numbered in column 39, not 22. A place that another record names is given by identifier, region, and the two characters of its section: `D ` a VHF navaid, `DB` or `PN` an NDB, `EA` an enroute waypoint, `PC` a terminal waypoint, `PG` a runway, `PA` an airport, `PI` a localizer.

A position is `N33403238` and `W117520564`: degrees, minutes, seconds and hundredths of a second. A variation is `E0120`, tenths of a degree. Courses, distances, theta and rho are in tenths. The header is the lines that begin `HDR`: the first has the number of records in columns 29 to 35 and the cycle in 36 to 39, and the FAA's file gives the first day in force in words (`EFFECTIVE 24 DEC 2026`). Where a header gives no date, the cycle's own date is used (`src/core/navdb/airac.ts`).

Not read: holds filed on their own, minimum sector and grid altitudes, path points, airspace, and everything under heliports (`H`).

The file is read twice: first the places, then what joins them. A leg names its fix by identifier, and the fix may stand anywhere in the file, also after the leg, so every place has to be in before a leg can say which row it means. Of several places of one name, kind and region, a runway or a terminal waypoint is the procedure's own airport's, and otherwise the one nearest to that airport (for an airway, nearest to the fix before).

The file is the user's own and is read as somebody else's input all the same:

| What | Limit |
|---|---|
| The file | must begin with a header that names its cycle; no more than 1 GB; read a piece at a time, never whole |
| A line | more than 512 characters, anywhere in the file, and the import stops: the file is not ARINC 424 |
| A place that cannot be right | left out and counted by its kind (no usable identifier, position or frequency; a runway that is not `RW` and a number). The import goes on |
| A leg or an airway's fix that cannot be right | the whole procedure, or the whole airway, is left out, and counted. A leg that cannot be read (no known path and termination, a fix that is named with no kind of place, legs out of their order) would leave a procedure that leads somewhere else |
| A place that is named and not in the file | the leg or the stretch is taken, with the name and no row; counted |
| The same place filed twice | the same kind and identifier within about ten metres goes in once (the FAA files a locator both as an enroute and as a terminal NDB) |
| A file with nothing that could be read | refused |
| An import that fails or is stopped | leaves no file, and leaves a database already at the target as it was |

### 6.3 The map display's data card

The map display has a navigation database of its own, its data card. It is made from the same ARINC 424 file as the unit's (`tools/map-card.mjs make`, or by the desktop application when the user imports navigation data), and it is a separate file because the gauge needs what the unit's has not: airspace with its boundaries, radio frequencies, and what is known of an airport and its runways.

Its layout is version 3 of the project the gauge comes from, and grew out of version 2 of section 6.1. Beside `meta`, `fix`, `airway_segment`, `procedure`, `leg` and `localizer` it has `airport` (town and state, who may use it, whether it has a tower), `runway_end` (length, width, bearing, displaced threshold, surface, lighting), `frequency`, `airspace` (one closed shape with its limits and the box it lies in) and `airspace_point` (its boundary in order). The two version numbers are not comparable, and neither program opens the other's file.

What the FAA's file does not have (towns, surfaces, lights, frequencies) is added from the public OurAirports files, where they lie in a folder beside it. The card is named after its source and cycle, `faa-cifp-2613.sqlite`. The newest file of the folder is the one that is used. It is never committed.

### 6.4 Terrain packs

A terrain pack is the ground of a part of the earth in one file of SQLite, written and read by `src/host/terrain/pack.ts`. It is a cache: a file of another version is refused and made again with `tools/terrain.mjs build`.

| Table | Columns |
|---|---|
| `meta` | `key` and `value`: `format` (1), `name` (`United States`, `World`), `source` (whose data it is), `created` (ISO 8601), `coverage` (boxes of whole degrees, as JSON: what the pack knows) |
| `tile` | `level`, `south`, `west` (whole degrees, a multiple of the level's tile width), `cells` |

There are three levels: tiles of 1, 4 and 10 degrees with cells of 0.5, 2 and 5 nautical miles from north to south, and as many from east to west (120 along each side). A cell has the highest ground in it. A tile inside the coverage that is not in the table is nothing but sea.

`cells` is a block, deflated (raw): for each cell, row by row from the north-west corner, its height in steps of 20 feet, rounded up, as the difference from the cell to the west of it (the first of a row from the first of the row above); first the low bytes of all of them, then the high bytes; and then one bit for each cell, 1 for water. Water at height nought is the sea, higher up it is a lake.

Two packs are used together. Where both know a place the United States' is asked, and the world's everywhere else. Both are made from GMTED2010 of the US Geological Survey at 30 seconds of arc, the edition with the highest ground of each cell, with the coast and the lakes of Natural Earth at 1:10 million. All of that is in the public domain. The world's reaches from 84 degrees north to 56 degrees south; the United States' pack has 10 to 50 degrees north and 150 to 60 degrees west without the open Pacific, so not Alaska and Hawaii, which are the world pack's. Inside the first the two have the same numbers: the survey's two sets are one work.

### 6.5 The file of borders

`lines.json`: `format` (1), `source`, and `lines`, each with `kind` (`country` or `state`), `rank` (from which scale on it is worth drawing, 0 the most important, up to 11), and the line itself twice: `fine`, and `coarse` for ranges from 160 miles on. A line is latitude and longitude in turn, in ten-thousandths of a degree, the first place whole and each other as its difference from the one before. Made from Natural Earth's borders at 1:10 million, which are in the public domain. Coasts and lakes are not in it: they are where the terrain's water begins.

## 7. Flight plan files of X-Plane and MSFS

The unit reads a flight plan that another program wrote and writes its own plans for X-Plane and MSFS. The formats are their makers'. This section says what the unit does with them. Nothing here has been tried with a simulator.

A file is told by what is in it, never by its name: text that begins with `<` is read as a `.pln`, text whose first line is `I` or `A` as an `.fms`. Text with NUL characters in it is refused with a sentence of its own, because that is what a flight plan of FSX or Prepar3D looks like when it is read as the unit reads text. A file of more than 60,000 characters is refused unread. A byte order mark at the beginning is passed over. Reading never throws: a file is a plan with notes, or a sentence that says why it is none.

### 7.1 X-Plane: `.fms`

**Read:** version 1100 (X-Plane 11 and 12) and version 3 (X-Plane 10 and before). Lines may end in any of the three ways, and capitals are not required.

| In the file | What the unit makes of it |
|---|---|
| `ADEP`, `ADES` | the airports the plan begins and ends at. `DEP` and `DES`, for a plan that begins or ends at something else, add nothing to the waypoint's own line |
| `DEPRWY`, `DESRWY` | the runway of the departure, and of the arrival and the approach. `RW5L` is read as `RW05L` |
| `SID`, `SIDTRANS`, `STAR`, `STARTRANS` | the departure and the arrival by name, each with its transition |
| `APP`, `APPTRANS` | the approach by the name ARINC 424 gives it (`R27`, `I16L`, `R09-Y`, `VOR-A`), which is the name in the unit's data. A hyphen more or less makes no difference |
| `NUMENR` | has to be the number of waypoint lines that follow, or the file is refused as not whole |
| `CYCLE`, and any other word | not used. Other words are passed over and named once in a note |
| a waypoint's line | kind (1 airport, 2 NDB, 3 VOR, 11 fix, 28 a place by latitude and longitude; 13, of older files, is read as 28), name, how it is reached, altitude, latitude, longitude. A line of kind 0 is padding. Any other kind refuses the file |
| the third column | `ADEP`, `ADES`, `DEP`, `DES`, `DRCT`, `DIRECT` and `DCT` are no airway; anything else of up to eight letters and digits is the airway that leads to this waypoint |
| the altitude | the elevation of an airport, where it is not nought and lies between -2,000 and 30,000 feet. Not used for any other waypoint: the unit has no vertical plan yet |

**Written:** version 1100, lines ending in a line feed.

```text
I
1100 Version
CYCLE 2613
ADEP KSEA
DEPRWY RW16L
SID ELMAA5
SIDTRANS HQM
ADES KLAX
DESRWY RW25L
STAR MOOR3
STARTRANS AVE
APP R25L
APPTRANS FIM
NUMENR 3
1 KSEA ADEP 433.000000 47.450000 -122.316667
3 OED DRCT 0.000000 42.483333 -122.916667
1 KLAX ADES 126.000000 33.950000 -118.400000
```

`CYCLE` is the cycle of the unit's navigation data, or the year and month of the unit's date where the data names none. The waypoints of the departure, the arrival and the approach are not listed: X-Plane takes them from its own data by their names. Every other waypoint is listed with `DRCT`, because a plan of the unit does not remember which airway a waypoint came from. The altitude is the airport's elevation at the two ends and nought everywhere else.

### 7.2 MSFS: `.pln`

**Read:** both forms that MSFS has, in any mixture, since programs that write these files do not keep to one. Element names are matched without regard to capitals. A document type declaration is refused, and so is a document with more than 20,000 elements or one nested deeper than 32.

| In the file | What the unit makes of it |
|---|---|
| `ATCWaypoint` | a waypoint. Its name is `ICAOIdent`, or the `id` attribute where that is missing |
| `ATCWaypointType` | `Airport`, `VOR`, `NDB`, `Intersection`; `User` and anything else is a place of the pilot's own |
| `WorldPosition` | where it is, as `N47° 27' 0.00",W122° 19' 0.00",+000433.00`. Read leniently: with or without a space after the first comma, and with whatever stands for the degree sign. A waypoint may have none (the flight bag writes none for a place of the simulator's data), and is then found by name (7.3) |
| `ICAORegion` | tells apart places of one name when there is no position |
| `ATCAirway` | the airway that leads to this waypoint |
| `DepartureID`, `DestinationID` | in the form of the flight bag, the two airports, which that form does not list. In the older form they are not trusted, because it fills them in even for a plan that begins at no airport: there the ends are what the list begins and ends with |
| `DepartureDetails`, `ArrivalDetails`, `ApproachDetails` | the departure, the arrival and the approach, each with `RunwayNumberFP`, `RunwayDesignatorFP` and `TransitionFP`; the name in `DepartureFP` and `ArrivalFP`; the approach as `ApproachTypeFP` and `SuffixFP` |
| `DepartureFP`, `ArrivalFP`, `ApproachTypeFP` on a waypoint | the older form: this waypoint belongs to that procedure. The procedure is then put in from the unit's data and these waypoints give way to it. The older form names no transition, so the listed waypoints say which it is (7.3) |
| `CruisingAlt` | kept with the plan as it is read, and used for nothing yet |

The words for an approach (`ApproachTypeFP`), with the letter that begins its name in the unit's data: `RNAV` (R, H), `GPS` (P), `VOR` (V, S), `VORDME` (D), `NDB` (N), `NDBDME` (Q), `ILS` (I), `LOCALIZER` (L), `LOCALIZER_BACK_COURSE` (B), `LDA` (X), `SDF` (U). An approach to no runway (`VOR-A`) is told by its first three letters. A TACAN or FMS approach has no word, and is left out of a `.pln` with a note.

**Written:** either form, as the user chooses, with a declaration of UTF-8 and lines ending in carriage return and line feed.

- *The form of the flight bag of MSFS 2024* (`pln-2024`): `AppVersionMajor` 12, the two airports in `DepartureID` and `DestinationID`, the three `Details` elements, and between them only what is flown between the procedures. Every waypoint is written with its position and, where the unit's data has it, its `ICAORegion`.
- *The older form* (`pln-2020`): `AppVersionMajor` 11, every waypoint in the list with its position, the airports at the two ends among them. The waypoints of the departure, the arrival and the approach are listed too, each carrying its procedure's name and runway, without the runway itself and without what lies beyond the missed-approach point. Where a procedure has no waypoint to carry its name (a departure that is headings from the runway), the airport at that end carries it.

Two different places of the pilot's own that share a name are told apart by a number in the form of the flight bag, which knows a waypoint by its name alone. A plan that begins or ends at something that is no airport is written all the same, in either form, with a note that MSFS expects an airport there and may not load it.

### 7.3 From a file to a plan, and back

A plan of the unit is made of the unit's own navigation data. A file names things; the unit looks each of them up.

| What the file has | What goes into the plan |
|---|---|
| a waypoint with a position | the data's record of that name within one nautical mile of it (five for an airport); of several, the one of the kind the file names |
| an airport, navaid or fix that the data does not have there | kept as the file gives it: name, kind and position, and for an airport its elevation. It is a waypoint of the plan like any other, of which the unit knows nothing more. A note names it |
| a place given by position alone (kind 28, `User`), or one with a name the unit could not show | a waypoint of the pilot's own at that position. It keeps its name where the unit can type it (letters and digits, cut to six) and nothing else has that name; a name that is taken gets a number at its end (`MYPT1`); a place whose name does not begin with a letter is named `WPT001` and on. A note says which is which. A place the pilot already has under that name at that spot is used as it is |
| a waypoint without a position | the data's record of that name, of that kind and region. Of several places, those are taken that make the way through the whole plan shortest. A name the data does not have refuses the file |
| an airway with only its two ends listed | the waypoints of the airway between them, from the data. Where the data does not join the two by that airway, they are joined directly, with a note |
| a departure, an arrival, an approach | put in from the data by name, runway and transition, through the same functions as SELECT on the unit's pages, so a plan that was read is the plan the keys would have made |
| a procedure with no transition named | the procedure's only transition, or none where it has none. Where there is a choice, the waypoints the file lists with it decide: the choice whose own waypoints are exactly those, or failing that the one named for the waypoint at the open end |
| a procedure the data does not have, or that cannot be told | left out, with a note that names it and the key to choose one with. Waypoints that the file listed with it stay in the plan as ordinary waypoints |
| an approach to another runway than the arrival is for | the approach is left out, with a note |
| more waypoints than the plan can hold (50 stored, 100 active) | the file is refused |

It is all or nothing: the plan is built on a draft, and the unit is changed only when the whole plan stands. A plan that is read into a stored plan brings its places of the pilot's own with it for good; one read into the active plan brings them until the unit is switched off, as with any waypoint of the active plan.

Going out, a procedure is named only where a file can name it: the departure at the start of the plan, the approach at its end, the arrival in front of the approach or the airport. Anywhere else its waypoints are written as ordinary ones, with a note. A plan that begins at a runway is written from its airport, which the procedure's record names. The file's name is the two ends in letters and digits (`KSEAKLAX.fms`).

A plan that is written and read back by the unit is the same plan, with one exception that is meant: a waypoint that stands in the plan twice in a row, once plain and once as the first or last of a procedure, is in a file once, and comes back once, as the procedure's.

The active plan can have a discontinuity: a mark of the unit's own on the waypoint it follows, behind a waypoint that the pilot flies to and that the plan did not have. No format has a place for it. The waypoints on both sides are written one after another, with a note that names the waypoint in front of it, and a plan that is read back has none. A discontinuity that nothing follows is passed over without a note. The same goes for a holding pattern that the pilot has programmed: the waypoint is written, and a note says that the pattern is not. The patterns, arcs and turns of a procedure are the simulator's own to know, from the procedure's name.

## 8. The GPS data line

What the unit tells another gauge of the flight. It is made as the wire is in an aircraft: one message once a second, which says all of it each time, and nothing else. It runs inside the host process: `UnitHost.gpsLine` is a `Line<GpsData>` (`src/core/bus/line.ts`), with `last`, the message sent last or null while the line is quiet, and `onMessage(listener)`, which is told of each message and once with null when the line goes quiet. A display can listen too (`line` in 1.4 and 1.5).

**When it speaks.** Once a second while the unit is on. While it is switched off, and during its self test, the line is quiet. A receiver that has heard nothing for three seconds (`LINE_QUIET_MS`) takes it to be quiet, whatever the reason. A step of the host that comes late makes one message late, not those after it; a host that stood still says it once when it goes on. One message comes out of turn: when what `review` says has changed (the map gauge was switched to its PLAN view, the pilot has pressed STEP, or a waypoint was added to the plan), so that the map follows at once. The beat of the others stays as it is.

**The message** (`GpsData`):

| Field | Meaning |
|---|---|
| `position` | `lat` and `lon` in degrees, or null while the unit cannot vouch for a position: it has no simulator, or has lost it. The last position is then not sent, although the unit's own pages show it in yellow |
| `trackTrue`, `groundSpeedKt` | the track over the ground in degrees true, and the speed over it in knots. Null without a position |
| `variationEast` | magnetic variation where the aircraft is, in degrees, east positive. A true direction less this is magnetic. Null where the unit knows none |
| `leg` | the leg being flown, or null while there is none |
| `route` | the waypoints of the active flight plan in order, at most 100, those behind the aircraft too |
| `review` | the plan that the pilot steps through, or null while no map gauge shows a plan |

**The leg** (`GpsLeg`):

| Field | Meaning |
|---|---|
| `from` | the waypoint it comes from, or null for a leg flown direct from where the aircraft was, and for a course to a waypoint that the pilot has typed |
| `start` | where it begins. A map draws the leg from here, not from `from` |
| `to`, `toIndex` | the waypoint it leads to, and its place in `route`, counted from nought. A plan can pass a waypoint twice, so the place is what counts |
| `joining` | true while the aircraft still turns towards the waypoint of a leg flown direct: `start` is then where that turn is reckoned to end |
| `way` | how it goes from `start`, as pieces (below), where it is no straight line: an arc; a procedure turn with the way back; or, while the aircraft holds, the pattern, which begins and ends at the waypoint; or, for a course that the pilot has typed and that is flown away from its waypoint, the course to the waypoint and on beyond it, farther than the aircraft is. As the aircraft flies it, in the wind of the moment. Left out: straight |
| `desiredTrackTrue` | the direction of what is flown at this moment, abeam the aircraft: on an arc it goes round with the aircraft. Null without a position, and for a leg of no length |
| `crossTrackNm` | nautical miles to the right of it, to its left if negative |
| `bearingTrue`, `distanceNm` | the direction and the distance of the waypoint from the aircraft |

While the pilot has the aircraft fly a heading, or a line beside the leg, the line says of the leg what it always says: it is there, and the aircraft is so far beside it. What is flown in its place is not on the line.

**The plan under review**: `active`, true if it is the active flight plan, false for a stored one, which may still be in the making; `route`, its waypoints in the same form as above; and `centre`, which of them the map is to be drawn round, counted from nought, or null while the plan has none.

**What a map gauge says to the unit** is one word: `map` or `plan`, which of the two it shows (`MapMode`; `Cdu.setMapMode`). With `plan` the unit offers `STEP` on its flight plan page and sends `review`.

**A waypoint of the route**: `ident`, `kind` (`airport`, `runway`, `marker`, `vor`, `ndb`, `fix` or `pilot`), `position`, and `then`, what lies between it and the next one: `leg`; `gap`, a discontinuity, across which no line is drawn; `missed`, the missed approach begins, to which the unit does not fly on by itself; or `end`. Where there is one, `way`, how the leg to the next waypoint goes from here, and `hold`, the holding pattern at this waypoint, a ring that begins and ends here: both as pieces.

**A way in pieces** (`WayPiece`, `src/core/bus/way.ts`): a list, each piece beginning where the one before it ended, and the first at the beginning of the leg or at the waypoint. `to`, where the piece ends, and for a piece of a circle `arc`, with its `center` and `turn`, `R` for clockwise and `L` for the other way round. A piece without `arc` is a great circle. An arc of an approach is one piece, a pattern four, a procedure turn five; and where a leg is a course that does not begin at the waypoint, `way` in the route has two, over to the course at 45 degrees and along it. A pattern and a procedure turn can both begin and end at the waypoint that the leg leads to. They are told apart by the first piece: a pattern begins with an arc, the turn away from the waypoint, and a procedure turn with the straight way out. This one goes out, to the side, round to the left, back to the inbound course, and along it to the VOR:

```json
{"ident":"DRK","kind":"vor","position":{"lat":34.7,"lon":-112.48},"then":"leg",
 "way":[{"to":{"lat":34.762832,"lon":-112.546505}},{"to":{"lat":34.80762,"lon":-112.54269}},
        {"to":{"lat":34.809465,"lon":-112.574897},"arc":{"center":{"lat":34.808544,"lon":-112.558793},"turn":"L"}},
        {"to":{"lat":34.791105,"lon":-112.576475}},{"to":{"lat":34.7,"lon":-112.48}}]}
```

```json
{"position":{"lat":33.673996,"lon":-117.845024},"trackTrue":91.86,"groundSpeedKt":165.6,"variationEast":12,
 "leg":{"from":null,"start":{"lat":33.674103,"lon":-117.848166},"to":"TRM","toIndex":0,"joining":false,"desiredTrackTrue":91.41,"crossTrackNm":0.003,"bearingTrue":91.41,"distanceNm":84.251},
 "route":[{"ident":"TRM","kind":"vor","position":{"lat":33.628097,"lon":-116.160194},"then":"gap"},{"ident":"KSNA","kind":"airport","position":{"lat":33.675661,"lon":-117.868233},"then":"end"}],
 "review":null}
```

Positions have six decimals of a degree, directions and the variation two, miles three, knots one. The longest message without a `review`, with a hundred waypoints and straight legs, is under 12,000 characters; with a pattern at every one of them, which no pilot will make, it is 40,000.

**To the map display** the message goes in the words of that gauge's own line (`toMapDisplay` in `src/core/mfd/from-unit.ts`): directions also from magnetic north, no track below 2 knots, `mode` `direct` for a leg flown direct, `endsHere` on a waypoint from which no line leads on, the leg's own beginning as `from`, and `way` and `hold` as they are.

**What is not on it**: the heading, which a map gauge takes from the aircraft itself; and what an arc, a turn or a pattern is called, which a map need not know to draw it.

## 9. The bridge to FSUIPC

A small program on the simulator PC, `bridge/fsuipc-bridge.cs`, that makes the calls of Windows through which FSUIPC is asked, and passes questions and answers on over TCP. It knows nothing of what the values mean. The unit's end is `src/host/simlink/fsuipc-bridge.ts`.

**How it is started.** It is one source file in C# 5, and Windows compiles it on the spot: PowerShell's `Add-Type` reads it, and `[UnsXls.FsuipcBridge]::Run` is called. Nothing is installed; the compiler puts its files into the temporary folder for a moment.

| Started by | With | It then |
|---|---|---|
| the link, when no address is given | `--once --port=0` | listens on 127.0.0.1 at a port that is free, says `listening <port>` on its standard output, takes one connection, and ends by itself when that ends (or after 30 seconds if nobody comes). If it has not ended five seconds later, the link ends it |
| a person, by `bridge/fsuipc-bridge.cmd` | `--network` | listens on every network of the computer at port 18507, shows the address to type, and serves four connections at most until its window is closed |

It answers only addresses of a home network and of its own computer (10.x, 172.16 to 172.31, 192.168, 169.254, 127.x). A connection that says nothing for 30 seconds is ended, and so is one whose line is no question: whoever sends that is not UNS-XLS. It could be a web browser, on any computer of the network, with something that a page has it send. A connection's next question is taken up five milliseconds after the last at the earliest, for in Prepar3D it is the simulator that has to answer.

**The language.** Lines of plain characters that end with a line feed. The bridge begins with `UNS-XLS-FSUIPC 1`: its name and the version of this language. Then one answer to each question, in their order:

| Question | Answer |
|---|---|
| `read 7 0560:36 0366:2` | `data 7 <bytes>`: the bytes of all the stretches, one behind the other, in hexadecimal with capital letters. `7` is any number of up to nine digits, and comes back; an offset is hexadecimal, a size decimal. All values are of one moment |
| `write 8 07CC:5456` | `done 8` |
| either | `fail 7 <word>` |

| Word | Meaning |
|---|---|
| `no-fsuipc` | there is no window of FSUIPC's |
| `no-fsuipc-inside` | there is a window of the class that WideClient has, and also Prepar3D and FSX themselves, and it does not know the message |
| `refused` | Windows keeps the message from the simulator (error 5): it runs as administrator and the bridge does not |
| `timeout` | no answer in two seconds. From then on the simulator is not asked before it answers an empty message (a quarter of a second each time), and the next question goes into new memory under a new name |
| `failed` | FSUIPC answered that it did not take the question |
| `not-allowed` | the bridge does not set this |
| `bad-request` | a question that is asked wrongly: at most 4,096 characters, 128 stretches, and 32,512 bytes with what FSUIPC needs for each. `fail 0 bad-request` is the answer to a line that does not begin like a question at all (`read` or `write`, and a number that is not 0), and the last thing the bridge says |

**What may be set**: two bytes at 07CC, the heading bug; and eight bytes at 3110, a control and its value, if the control is 66042, the simulator's own for the heading bug, and the value is from 0 to 360. Both ends hold every write to this. The controls that add-on aircraft have for themselves (from 69632 up) are not let through: some of them turn a heading, and the others are every other switch in the cockpit. To use one, the bridge would have to be told which when it is started.

**How FSUIPC is asked.** By the protocol of its authors, in the form that every version from 4 to 7 knows (section 2 of the research note). One connection at a time asks. The bridge finds FSUIPC anew when its window has gone, and gives everything back that it has of Windows when its last connection ends.

What the unit does with a line that is longer than 65,536 characters, or that is no answer to what it asked, or with an answer that takes longer than twelve seconds (the bridge always has one sooner: that is a network that has gone without a word): it ends the connection, says so in the log, and connects again after three seconds. A version other than 1 is refused with a sentence that says so.

## 10. Planned, not built

- **A radar picture for MSFS**, which gives none. Pictures of the real world's radars, for the United States, are public and could stand in for it when MSFS flies with live weather (plan section 16). Nothing in UNS-XLS asks any server on the internet for anything today.
- **Writing anything but the heading bug to a simulator.** The links set the heading bug (2.1 to 2.3a, 2.5, 2.6), and nothing else. Altitude, vertical speed, speed and throttle, tuning a radio and selecting an autopilot mode are not built, and each would need its own packets, messages and calls, and its own rules in the MSFS wire.
