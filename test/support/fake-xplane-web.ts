/**
 * A stand-in for X-Plane's Web API (REST and WebSocket on one port), for the
 * link tests. Its behaviour: ids that hold for
 * one run only, no datarefs before a flight is loaded, a first update with
 * every value and later updates with only what changed, ten times a second
 * (faster here, to keep the tests short).
 *
 * What it cannot show is that the real X-Plane behaves as described. Only a
 * real X-Plane can.
 */

import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { WsConnection } from '../../src/host/ws.ts';
import { acceptWebSocket } from '../../src/host/ws.ts';

/** The aircraft of test/support/sim.ts as datarefs: metres, metres a second, X-Plane's own units for the radios. */
/** A number, bytes as base64, or an array of numbers. */
export type WebValue = number | string | readonly number[];

export const DEMO_WEB_DATAREFS: Readonly<Record<string, WebValue>> = {
  'sim/flightmodel/position/latitude': 33 + 56.5 / 60,
  'sim/flightmodel/position/longitude': -(117 + 12.3 / 60),
  'sim/flightmodel/position/elevation': 2590.8,
  'sim/flightmodel/position/y_agl': 2286,
  'sim/flightmodel/position/true_theta': 2.5,
  'sim/flightmodel/position/true_phi': -1.5,
  'sim/flightmodel/position/true_psi': 90,
  'sim/flightmodel/position/mag_psi': 78,
  'sim/flightmodel/position/groundspeed': 151.327 * 0.514444,
  'sim/cockpit2/gauges/indicators/ground_track_true_pilot': 97.595,
  'sim/flightmodel/position/vh_ind_fpm': 500,
  'sim/flightmodel/position/true_airspeed': 150 * 0.514444,
  'sim/flightmodel/position/indicated_airspeed': 132,
  'sim/flightmodel/misc/machno': 0.234,
  'sim/weather/aircraft/wind_now_direction_degt': 0,
  'sim/weather/aircraft/wind_now_speed_msc': 20 * 0.514444,
  'sim/flightmodel/failures/onground_any': 0,
  'sim/time/paused': 0,
  'sim/time/sim_speed': 1,
  'sim/time/zulu_time_sec': 20 * 3600 + 15 * 60 + 30,
  'sim/time/zulu_date_days': 44,
  'sim/cockpit2/autopilot/heading_dial_deg_mag_pilot': 77.5,
  'sim/cockpit2/autopilot/heading_status': 2,
  'sim/cockpit2/autopilot/servos_on': 1,
  'sim/cockpit2/autopilot/bank_angle_mode': 5,
  'sim/cockpit2/autopilot/bank_angles_values': [5, 10, 15, 20, 25, 30],
  'sim/cockpit2/radios/actuators/com1_frequency_hz_833': 121_500,
  'sim/cockpit2/radios/actuators/com2_frequency_hz_833': 132_555,
  'sim/cockpit2/radios/actuators/nav1_frequency_hz': 11_690,
  'sim/cockpit2/radios/actuators/nav2_frequency_hz': 11_450,
  'sim/cockpit2/radios/actuators/adf1_frequency_hz': 610,
  'sim/cockpit2/radios/actuators/transponder_code': 1200,
  'sim/version/xplane_internal_version': 120405,
  // Bytes, which the Web API sends as base64: "B738" and zeros.
  'sim/aircraft/view/acf_ICAO': Buffer.concat([Buffer.from('B738'), Buffer.alloc(36)]).toString('base64'),
  // What the aircraft's author calls it, the same way.
  'sim/aircraft/view/acf_descrip': Buffer.concat([Buffer.from('Boeing 737-800'), Buffer.alloc(246)]).toString('base64'),
  'sim/time/total_running_time_sec': 1000,
};

interface Client {
  connection: WsConnection;
  ids: number[];
  sent: Map<number, WebValue>;
}

export class FakeXPlaneWeb {
  datarefs: Record<string, WebValue> = { ...DEMO_WEB_DATAREFS };
  version = '12.4.5';
  /** What /api/capabilities lists; null makes that page a 404, as before X-Plane 12.1.4. */
  versions: string[] | null = ['v1', 'v2', 'v3'];
  flightLoaded = true;
  /** When true, one unknown name makes a lookup of several names fail as a whole. */
  strictLookup = false;
  /** Status for every REST request, to stand for a server in trouble; 200 is normal. */
  restStatus = 200;
  /** A stopped clock: no value changes, so no updates are sent (a pause with nothing moving). */
  frozen = false;
  /** Every REST answer is held back this long, as a busy simulator's would be. */
  restDelayMs = 0;
  /** Called when a request for the capabilities page arrives, before it is answered. */
  onCapabilities: (() => void) | null = null;
  /** Paths of the REST requests received. */
  readonly requests: string[] = [];
  /** Messages received over WebSockets, parsed. */
  readonly messages: unknown[] = [];
  /** Sent in answer to a subscription in place of success, when set. */
  refuseSubscription: string | null = null;
  /** A subscription that has one of these datarefs in it is refused with the words "not this one"; any other is taken. */
  readonly refuses = new Set<string>();
  /** Every dataref write received (`dataref_set_values`), oldest first, by name. */
  readonly writes: Array<{ name: string; value: number; request: number | undefined }> = [];
  /** Datarefs that cannot be written: X-Plane answers a write to one with a refusal. */
  readonly readOnly = new Set<string>();
  /** Called with every write that is taken, after the dataref has its new value. */
  onWrite: ((name: string, value: number) => void) | null = null;
  /** Called before each round of updates, so that a test can move its aircraft on. */
  beforeTick: (() => void) | null = null;
  port = 0;

  private server: Server | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly clients = new Set<Client>();
  private idByName = new Map<string, number>();
  private nameById = new Map<number, string>();
  private session = 0;

  async start(everyMs: number = 10, port: number = 0): Promise<void> {
    // Ids are different in every run of X-Plane.
    this.session += 1;
    this.idByName = new Map();
    this.nameById = new Map();
    Object.keys(this.datarefs).forEach((name, index) => {
      const id = this.session * 100_000 + index + 1;
      this.idByName.set(name, id);
      this.nameById.set(id, name);
    });

    const server = createServer((request, response) => this.rest(request, response));
    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => {});
      this.requests.push(`UPGRADE ${request.url ?? ''}`);
      const connection = acceptWebSocket(request, socket, head);
      const client: Client = { connection, ids: [], sent: new Map() };
      this.clients.add(client);
      connection.onMessage((text) => this.message(client, text));
      connection.onClose(() => this.clients.delete(client));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.timer = setInterval(() => this.tick(), everyMs);
  }

  /** X-Plane quits: every connection is cut and the port closes. */
  async stop(): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    for (const client of [...this.clients]) client.connection.terminate();
    this.clients.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Another dataref while X-Plane runs, as when an aircraft with datarefs of its own is loaded. */
  define(name: string, value: WebValue): void {
    this.datarefs[name] = value;
    if (this.idByName.has(name)) return;
    const id = this.session * 100_000 + this.idByName.size + 50_001;
    this.idByName.set(name, id);
    this.nameById.set(id, name);
  }

  /** How many WebSocket clients are connected. */
  get connected(): number {
    return this.clients.size;
  }

  /** Cut every WebSocket, and go on answering REST requests. */
  dropClients(): void {
    for (const client of [...this.clients]) client.connection.terminate();
    this.clients.clear();
  }

  /** Send a text to every client, as it is. */
  sendRaw(text: string): void {
    for (const client of this.clients) client.connection.send(text);
  }

  private json(response: ServerResponse, status: number, body: unknown): void {
    const answer = (): void => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (this.restDelayMs > 0) setTimeout(answer, this.restDelayMs);
    else answer();
  }

  private rest(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://x-plane');
    this.requests.push(`${request.method} ${url.pathname}`);
    if (this.restStatus !== 200) return this.json(response, this.restStatus, { error_code: 'trouble' });
    if (url.pathname === '/api/capabilities') {
      this.onCapabilities?.();
      if (this.versions === null) return this.json(response, 404, { error_code: 'not_found' });
      return this.json(response, 200, { api: { versions: this.versions }, 'x-plane': { version: this.version } });
    }
    const match = /^\/api\/(v\d)\/datarefs$/.exec(url.pathname);
    if (match) {
      const wanted = url.searchParams.getAll('filter[name]');
      if (!this.flightLoaded) return this.json(response, 404, { error_code: 'invalid_dataref_name', error_message: 'Invalid dataref name' });
      const known = wanted.filter((name) => this.idByName.has(name));
      if (known.length === 0 || (this.strictLookup && known.length !== wanted.length)) {
        return this.json(response, 404, { error_code: 'invalid_dataref_name', error_message: 'Invalid dataref name' });
      }
      return this.json(response, 200, {
        data: known.map((name) => ({ id: this.idByName.get(name), name, value_type: typeof this.datarefs[name] === 'string' ? 'data' : typeof this.datarefs[name] === 'number' ? 'float' : 'float_array' })),
      });
    }
    this.json(response, 404, { error_code: 'not_found' });
  }

  private message(client: Client, text: string): void {
    let message: { req_id?: number; type?: string; params?: { datarefs?: Array<{ id: number; value?: unknown }> } };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      this.messages.push(text);
      return;
    }
    this.messages.push(message);
    if (message.type === 'dataref_set_values') {
      // Every dataref of the message has to be one X-Plane has and can write, or the whole message is refused.
      const entries = message.params?.datarefs ?? [];
      const refuse = (code: string, words: string): void => {
        client.connection.send(JSON.stringify({ req_id: message.req_id, type: 'result', success: false, error_code: code, error_message: words }));
      };
      for (const entry of entries) {
        const name = this.nameById.get(entry.id);
        if (name === undefined) return refuse('invalid_dataref_id', 'Invalid dataref ID');
        if (typeof entry.value !== 'number') return refuse('invalid_value', 'Invalid value');
        if (this.readOnly.has(name)) return refuse('dataref_is_readonly', 'Dataref is read-only');
      }
      for (const entry of entries) {
        const name = this.nameById.get(entry.id) ?? '';
        const value = entry.value as number;
        this.writes.push({ name, value, request: message.req_id });
        this.datarefs[name] = value;
        this.onWrite?.(name, value);
      }
      client.connection.send(JSON.stringify({ req_id: message.req_id, type: 'result', success: true }));
      return;
    }
    if (message.type !== 'dataref_subscribe_values') return;
    const refusal = this.refuseSubscription ?? ((message.params?.datarefs ?? []).some(({ id }) => this.refuses.has(this.nameById.get(id) ?? '')) ? 'not this one' : null);
    if (refusal !== null) {
      client.connection.send(JSON.stringify({ req_id: message.req_id, type: 'result', success: false, error_code: 'refused', error_message: refusal }));
      return;
    }
    // A second subscription adds to the first; what was already being sent goes on as it was.
    const asked = (message.params?.datarefs ?? []).map((entry) => entry.id).filter((id) => this.nameById.has(id));
    client.ids = [...new Set([...client.ids, ...asked])];
    client.connection.send(JSON.stringify({ req_id: message.req_id, type: 'result', success: true }));
  }

  private tick(): void {
    this.beforeTick?.();
    if (!this.frozen) this.datarefs['sim/time/total_running_time_sec'] = Number(this.datarefs['sim/time/total_running_time_sec'] ?? 0) + 0.01;
    for (const client of this.clients) {
      const data: Record<string, WebValue> = {};
      for (const id of client.ids) {
        const value = this.datarefs[this.nameById.get(id) ?? ''];
        // The first update holds everything; after that, only what has changed.
        if (value !== undefined && client.sent.get(id) !== value) {
          data[String(id)] = value;
          client.sent.set(id, value);
        }
      }
      if (Object.keys(data).length > 0) client.connection.send(JSON.stringify({ type: 'dataref_update_values', data }));
    }
  }
}
