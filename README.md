# UNS-XLS

A flight management system (FMS) for flight simulators that runs as its own program, outside the simulator. It holds your flight plan, follows the aircraft along it, and steers by moving one thing: the aircraft's heading bug. So it can work with any aircraft that has a heading bug and an autopilot that follows it. A map display above the unit shows the flight plan with terrain, weather and traffic.

It runs as a desktop application or in a web browser, on the simulator PC or on another computer.

<p align="center"><img src="docs/screenshot.jpg" width="480" alt="The map display with a flight plan from Seattle to Portland over terrain, and below it the unit with its NAVIGATION page and keyboard"></p>

> [!WARNING]
> **For flight simulation only.** Never use UNS-XLS, or anything it shows, to navigate a real aircraft.

> [!NOTE]
> **Early version (0.1.0).** The connections to X-Plane, MSFS and Prepar3D are built and tested against stand-ins, but have **not yet been tried with a real simulator**. The built-in simulator works today and needs nothing else. Reports from real simulators are very welcome: please [open an issue](https://github.com/kywa92/UNS-XLS/issues).

## Contents

- [Features](#features)
- [Compatible simulators](#compatible-simulators)
- [Installation](#installation)
- [Try it without a simulator](#try-it-without-a-simulator)
- [Connect your simulator](#connect-your-simulator)
- [Navigation data and terrain](#navigation-data-and-terrain)
- [Documentation](#documentation)
- [Development](#development)
- [License](#license)

## Features

- **Flight plans:** up to 56 stored plans, with airways, departures, arrivals and approaches from navigation data that you load. Reads and writes the flight plan files of X-Plane (`.fms`) and MSFS (`.pln`).
- **Following the flight:** the current leg, distance, time and track, an alert before each waypoint, automatic leg changes, direct-to, and the closest airports.
- **Steering:** works out the heading that keeps the aircraft on its leg in the wind, and moves the heading bug to it when you tell it to.
- **Approaches and holds:** DME arcs, curved legs, procedure turns and holding patterns, up to the missed approach point.
- **ATC instructions:** fly a typed heading, intercept a leg, fly a course to a waypoint, or fly beside a leg.
- **Planning:** distance, time, fuel and weight for a leg or a whole plan.
- **Map display:** a moving map with land, airports, navaids, airways and airspace, a plan view, and pages for terrain, weather and traffic.
- **Built-in simulator:** an aircraft with terrain, storms and other traffic, for trying everything without a flight simulator.
- **Recording:** record a flight, play it back, and get a report on how well it was flown.

Not built yet: vertical navigation, radio tuning, fuel flow from the simulator, and the coded headings of departures, arrivals and missed approaches. The unit switches no autopilot on and selects no mode: you put the aircraft's autopilot into heading mode yourself.

## Compatible simulators

| Simulator | Versions | How it connects | What you need | Status |
|---|---|---|---|---|
| **X-Plane** | 12 (12.1.1 or later on the same computer) | X-Plane's Web API on the same computer, UDP over the network | Nothing to install in X-Plane | Built, not yet tried with the real simulator |
| **Microsoft Flight Simulator** | 2024 and 2020 | SimConnect | The `node-simconnect` package, which `npm install` fetches | Built, not yet tried with the real simulator |
| **Prepar3D** | v4 and v5 | FSUIPC, through the small bridge in [`bridge/`](bridge) | FSUIPC 5 or 6 (it doesn't have to be registered) | Built, not yet tried with the real simulator |
| **MSFS through FSUIPC** | 2024 and 2020 | FSUIPC, through the same bridge | FSUIPC 7 | Built, not yet tried with the real simulator |
| **Built-in simulator** | | Part of UNS-XLS | Nothing | Works |

What each one gives the unit:

| | X-Plane 12 | MSFS | Prepar3D |
|---|---|---|---|
| Position, heading, speeds, wind, radios, clock | Yes | Yes | Yes |
| Steering by the heading bug | Yes | Yes | Yes |
| Other aircraft on the map | Yes | Yes | Yes |
| Rain on the map | Yes | No | No |
| Flight plan files | `.fms` | `.pln` | No |

An aircraft with a custom autopilot panel may need an **aircraft profile**, a small JSON file that says where its heading bug is. Several are included, there are two examples in [`profiles/examples/`](profiles/examples), and the steering panel has a three-second test that shows whether the unit can move the bug of the aircraft you have loaded.

## Installation

You need [Node.js](https://nodejs.org/) **22.18 or later**. There is no installer yet. UNS-XLS is written for Windows, macOS and Linux, and has so far been run on macOS and, for its automated tests, on Linux.

Get the code:

```bash
git clone https://github.com/kywa92/UNS-XLS.git
```

```bash
cd UNS-XLS
```

Then choose one of the two ways to run it.

### Desktop application

The first time only (about 300 MB of disk space):

```bash
npm install
```

```bash
npx install-electron
```

Then, each time:

```bash
npm start
```

### In a web browser

This needs nothing except Node.js:

```bash
node tools/lite.mjs
```

Open <http://127.0.0.1:5173/>. The unit runs for as long as the command does; press Ctrl+C to stop it.

To connect to MSFS this way without the desktop application, fetch the one package it needs (about 2 MB):

```bash
npm install --omit=dev
```

## Try it without a simulator

Start the browser version with a few sample waypoints and the built-in simulator:

```bash
node tools/lite.mjs --demo-nav --sim=internal
```

Open the unit at <http://127.0.0.1:5173/> and, beside it, the simulator's own page at <http://127.0.0.1:5173/simulator.html>.

1. On the map display, press the key beside **OK** twice.
2. On the unit, type `KSNA` and press **ENTER** three times.
3. Press **FPL**, then the top left line select key, and type a route: `KSNA`, **ENTER** twice, then the same with `KCNO`, `KPSP` and `TRM`.
4. On the simulator's page, click **On the runway**, choose **Turboprop**, set the altitude to 9000 and click **Take off**.
5. On the unit, press **NAV**, then **ENTER** twice.
6. On the simulator's page, tick **The UNS-XLS steers**. The aircraft turns onto the leg and follows the route.

You can click the keys, or click the strip at the bottom of the unit's screen and type on your keyboard.

## Connect your simulator

Open the simulator connection page: **Simulator > Simulator Connection** in the desktop application, or <http://127.0.0.1:5173/connect.html> in the browser version. **Find a simulator** looks for one by itself.

- **X-Plane 12 on the same computer:** load a flight and choose *X-Plane 12 on this computer*. For rain on the map, also allow incoming connections in X-Plane's Settings, on the Network tab.
- **X-Plane 12 on another computer:** allow incoming connections in the same place, then choose *X-Plane 12 on another computer*. The unit finds it on your network.
- **MSFS 2024 or 2020:** start MSFS and choose *MSFS 2024 or 2020*. From another computer, MSFS first has to be told to accept network connections in its `SimConnect.xml`.
- **Prepar3D v4 or v5:** with FSUIPC installed, choose *Prepar3D or MSFS, through FSUIPC*. From another computer, copy the folder `bridge` to the simulator PC and start `fsuipc-bridge.cmd` there.

Then open the steering panel (**Simulator > Steering**, or <http://127.0.0.1:5173/steer.html>), try the heading bug, put the aircraft's autopilot into heading mode, and let the unit steer. The heading bug is the only thing UNS-XLS ever changes in a simulator, and it lets go as soon as you turn the bug yourself.

The [user manual](user-manual.html) has every step, and what each message means.

## Navigation data and terrain

No navigation data is included. The unit can load the FAA's free CIFP file, which covers the United States: airports, runways, navaids, waypoints, airways, departures, arrivals and approaches.

1. Download the current file from the [FAA's CIFP page](https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/cifp/download/) and unpack it.
2. In the desktop application, import it from the **Navigation Data** menu. For the browser version, use these commands, with the place of your own file:

```bash
node tools/navdb.mjs import path/to/FAACIFP18
```

```bash
node tools/map-card.mjs make path/to/FAACIFP18
```

The first prints the name of the database it made. Start the unit with it:

```bash
node tools/lite.mjs --nav=data/navdb/faa-cifp-2613.sqlite
```

Terrain for the map is optional and made once, from public domain data. This says what is there and how to fetch the rest:

```bash
node tools/terrain.mjs status
```

## Documentation

- **[user-manual.html](user-manual.html):** the user manual, with a picture of every page. GitHub shows its source; download it or open it from your copy of the project to read it.
- **[ARCHITECTURE.md](ARCHITECTURE.md):** how the program is built.
- **[PROTOCOL.md](PROTOCOL.md):** every message and file format.

## Development

The program is TypeScript, runs without a build step under Node, and has one optional runtime dependency.

```bash
npm install
```

```bash
npm run check
```

`npm run check` runs the type check, the import rules, the tests, and a check that the pictures in the user manual still match the unit. `npm run smoke` drives the real desktop application inside a container (it needs Docker or OrbStack), and `npm run verify` runs both there.

Issues and pull requests are welcome. The most useful thing right now is a report of what happens with a real simulator: its version, the aircraft, and what the connection page shows.

## License

[MIT](LICENSE), copyright (c) 2026 Kylan Walters.

The optional package [`node-simconnect`](https://github.com/EvenAR/node-simconnect) is not part of this repository and has its own license, LGPL-3.0-or-later. Terrain is made from GMTED2010 (U.S. Geological Survey), and coasts, lakes and borders come from Natural Earth; both are in the public domain.

UNS-XLS is an independent project. It is not affiliated with or endorsed by any avionics manufacturer or simulator developer. Product names belong to their owners.
