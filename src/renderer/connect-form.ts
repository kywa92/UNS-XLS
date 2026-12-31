/**
 * What the form of the simulator connection page has for each connection, and
 * what is made of the words in its fields. The page itself is not touched here:
 * connect.ts shows the fields, and says what is wrong with them.
 */

import type { SimChoice, SimLinkChoice } from '../core/sim/panel.ts';
import { isHostName } from '../core/sim/panel.ts';

/** The usual port of each connection that has one, shown as a hint in the empty field. */
const USUAL_PORT: Partial<Record<SimLinkChoice, string>> = { 'xplane-udp': '49000', 'xplane-web': '8086', fsuipc: '18507' };
/** Which connections take an address. */
const TAKES_ADDRESS: readonly SimLinkChoice[] = ['xplane-udp', 'msfs', 'fsuipc'];

/** Which fields a connection has. */
export function fieldsFor(link: SimLinkChoice): { address: boolean; recording: boolean; usualPort: string } {
  return { address: TAKES_ADDRESS.includes(link), recording: link === 'replay', usualPort: USUAL_PORT[link] ?? '' };
}

/** The fields as they were filled in. Of those that the connection does not have, nothing is read. */
export interface FilledIn {
  link: SimLinkChoice;
  host: string;
  port: string;
  recording: string;
}

/** The choice that was made, or what is wrong with it, in a sentence. */
export function readChoice(filled: FilledIn): SimChoice | string {
  const { link } = filled;
  if (link === 'replay') return filled.recording === '' ? 'There is no recording to play yet. Record a flight first.' : { link, host: null, port: null, recording: filled.recording };
  if (!fieldsFor(link).address) return { link, host: null, port: null, recording: null };
  const host = filled.host.trim();
  const portText = filled.port.trim();
  if (host !== '' && !isHostName(host)) return 'The address is a name or four numbers with dots, such as 192.168.1.20. No http:// and no port in it.';
  const port = portText === '' ? null : Number(portText);
  if (port !== null && (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65_535)) return 'The port is a number from 1 to 65535.';
  if (link === 'msfs' && host !== '' && port === null) return 'For MSFS on another computer, give the port that is set in SimConnect.xml on the simulator PC.';
  if (link === 'msfs' && host === '' && port !== null) return 'A port alone is not enough: give the address of the simulator PC too, or leave both empty on the simulator PC itself.';
  if (link === 'fsuipc' && host === '' && port !== null) return 'A port alone is not enough: give the address that the bridge shows too, or leave both empty on the simulator PC itself.';
  return { link, host: host === '' ? null : host, port, recording: null };
}
