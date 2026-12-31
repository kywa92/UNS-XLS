/**
 * The airport information page, and the look-up of an airport by its identifier,
 * its name or its town with the two knobs.
 *
 * The page always shows an airport that is in the database. To change a character is
 * to go to the first airport that has the characters before it and another one there;
 * so the inner knob passes over what no airport has.
 *
 * Decided here: the characters come in the order of
 * the database, digits before letters, and go round; the outer knob turned back goes
 * back; a name and a town have fifteen characters; the
 * airport the page opens on is the first there is.
 *
 * Pure: no Node, no browser.
 */

import { drawText, textWidth } from '../glass/font.ts';
import type { FrameBuffer } from '../glass/frame.ts';
import { drawLine } from '../glass/shapes.ts';
import type { AirportOrder, NavAirport, NavPlace, NavRunway } from '../navdb/navdata.ts';
import { HARD_SURFACES, pairRunways } from '../navdb/navdata.ts';
import { SMALL, TINY } from './font.ts';
import { drawBox, drawCentred, drawField, drawKnobLabel, drawPanel, drawSoftLabel } from './furniture.ts';
import { drawPositionRow } from './map-page.ts';
import { COLOUR } from './panel.ts';
import type { ButtonEvent, Shared } from './shared.ts';
import { stateText } from './states.ts';

/** The fields the cursor goes through, in their order, and how many characters it finds in each. */
const FIELDS: ReadonlyArray<{ by: AirportOrder; length: number }> = [{ by: 'ident', length: 4 }, { by: 'name', length: 15 }, { by: 'city', length: 15 }];
/** After every character there is. */
const LAST = '\uffff';

/** The unit's words for the frequencies the FAA's file has. */
const FREQUENCIES: Readonly<Record<string, string>> = {
  ATIS: 'ATIS', 'D-ATIS': 'ATIS', ASOS: 'ASOS', AWOS: 'AWOS', UNIC: 'UNIC', UNICOM: 'UNIC', CTAF: 'CTAF', CLD: 'CLR', GND: 'GRND', TWR: 'TWR', APP: 'APR', DEP: 'DEP', 'A/D': 'APR', CNTR: 'CTR', ARTC: 'CTR', CTR: 'CTR', RDR: 'RDR', FSS: 'FSS', MULT: 'MCOM',
};
const MOST_FREQUENCIES = 12;

export class AirportPage {
  private readonly shared: Shared;
  private readonly close: () => void;
  private airport: NavAirport | null = null;
  private runways: NavRunway[] = [];
  private field = 0;
  private cursor = 0;
  private scanning = false;

  constructor(shared: Shared, close: () => void) {
    this.shared = shared;
    this.close = close;
  }

  /** The airport the page shows, or null: there is no airport in the database. */
  get shown(): string | null {
    return this.airport?.place.ident ?? null;
  }

  open(ident: string | null): void {
    this.field = 0;
    this.cursor = 0;
    this.scanning = false;
    this.airport = null;
    if (ident !== null) this.show(ident);
    if (this.airport === null) this.go(this.seek('ident', '', '', 1));
    this.shared.stale = true;
  }

  // ------------------------------------------------------------------ controls

  button({ control, action }: ButtonEvent): void {
    if (action !== 'down') return;
    if (control === 'KEY1' || control === 'MAP') this.close();
    else if (control === 'KEY4') {
      this.scanning = !this.scanning;
      // The characters up to the cursor stay as they are, and those after it are scanned; at the last one, that one.
      if (this.scanning) this.cursor = Math.min(this.cursor + 1, this.length - 1);
      this.shared.stale = true;
    }
  }

  turn(control: string, steps: number): void {
    const direction = steps > 0 ? 1 : -1;
    for (let i = 0; i < Math.min(Math.abs(steps), 40); i++) {
      if (control === 'OUTER') this.moveCursor(direction);
      else if (control === 'INNER') {
        if (this.scanning) this.scan(direction);
        else this.changeCharacter(direction);
      }
    }
    this.shared.stale = true;
  }

  private get by(): AirportOrder {
    return (FIELDS[this.field] as { by: AirportOrder }).by;
  }

  private get length(): number {
    return (FIELDS[this.field] as { length: number }).length;
  }

  private text(by: AirportOrder): string {
    if (this.airport === null) return '';
    return by === 'ident' ? this.airport.place.ident : by === 'name' ? this.airport.place.name : this.airport.city;
  }

  /** The characters that are given: those before the cursor. After the last one of a text come blanks, to the end of its field. */
  private get given(): string {
    return this.text(this.by).slice(0, this.cursor).padEnd(this.cursor);
  }

  private moveCursor(direction: 1 | -1): void {
    const next = this.cursor + direction;
    if (next >= 0 && next < this.length) this.cursor = next;
    else if (!this.scanning) {
      // Past the end of a field is the beginning of the next, and before its beginning the end of the one before.
      const field = this.field + direction;
      if (field < 0 || field >= FIELDS.length) return;
      this.field = field;
      this.cursor = direction === 1 ? 0 : this.length - 1;
    }
  }

  private seek(by: AirportOrder, text: string, ident: string, direction: 1 | -1): NavPlace | null {
    return this.shared.nav.airportsInOrder(by, { text, ident }, direction, 1, { exceptPrivate: true })[0] ?? null;
  }

  /** The first airport in the order that begins with these characters. */
  private first(given: string): NavPlace | null {
    return this.fits(this.seek(this.by, given, '', 1), given);
  }

  private last(given: string): NavPlace | null {
    return this.fits(this.seek(this.by, given + LAST, '', -1), given);
  }

  private fits(place: NavPlace | null, given: string): NavPlace | null {
    return place !== null && this.textOf(place).startsWith(given) ? place : null;
  }

  private textOf(place: NavPlace): string {
    return this.by === 'ident' ? place.ident : this.by === 'name' ? place.name : (this.shared.nav.airportDetail(place.ident)?.city ?? '');
  }

  /** The next character that some airport has here, and the first airport that has it. */
  private changeCharacter(direction: 1 | -1): void {
    const { given, cursor } = this;
    const now = given + this.text(this.by).slice(cursor, cursor + 1);
    if (direction === 1) {
      // Past everything that begins as it stands; with nothing under the cursor, past what is before it.
      const next = this.fits(this.seek(this.by, now.length > cursor ? now + LAST : now, LAST, 1), given);
      this.go(next ?? this.first(given));
      return;
    }
    const before = this.fits(this.seek(this.by, now, '', -1), given) ?? this.last(given);
    if (before === null) return;
    this.go(this.first(this.textOf(before).slice(0, cursor + 1)));
  }

  /** The next airport that begins with the characters before the cursor, round and round. */
  private scan(direction: 1 | -1): void {
    const next = this.fits(this.seek(this.by, this.text(this.by), this.airport?.place.ident ?? '', direction), this.given);
    this.go(next ?? (direction === 1 ? this.first(this.given) : this.last(this.given)));
  }

  private go(place: NavPlace | null): void {
    if (place !== null) this.show(place.ident);
  }

  private show(ident: string): void {
    const airport = this.shared.nav.airportDetail(ident);
    if (airport === null) return;
    this.airport = airport;
    this.runways = pairRunways(airport.ends, airport.place.variation).sort((a, b) => b.lengthFeet - a.lengthFeet);
  }

  // ----------------------------------------------------------------- picture

  /** Over the map, which stays to be seen at the right. */
  draw(frame: FrameBuffer): void {
    drawPanel(frame, [1, 255, 4, 214]);
    frame.hLine(1, 52, 255, COLOUR.black);
    frame.hLine(1, 159, 255, COLOUR.black);
    drawBox(frame, [134, 255, 52, 159], COLOUR.cyan, COLOUR.black);
    drawText(frame, SMALL, 'AIRPORT INFO', 82, 9, COLOUR.blue);
    drawSoftLabel(frame, 1, 'CLEAR');
    drawSoftLabel(frame, 4, this.scanning ? 'KNOB DATA' : 'KNOB SCAN');
    drawKnobLabel(frame, this.scanning ? 'SCAN' : 'DATA');
    drawPositionRow(frame, this.shared, this.shared.readout);
    const { airport } = this;
    if (airport === null) return;

    const { place, city, state } = airport;
    const region = stateText(state);
    drawField(frame, 'IDENT:', '', 36, 15);
    drawField(frame, 'NAME:', '', 36, 28);
    drawField(frame, 'CITY:', '', 36, 41);
    drawField(frame, 'ELEV:', place.elevation === null ? '' : `${Math.round(place.elevation)}Ft`, 206, 15);
    frame.clipped(2, 5, 252, 47, () => {
      this.drawEntry(frame, 0, place.ident, '', 15);
      this.drawEntry(frame, 1, place.name, '', 28);
      this.drawEntry(frame, 2, city, city === '' || region === '' ? region : `, ${region}`, 41);
    });
    this.drawRunwayList(frame);
    this.drawRunwayPlan(frame);
    this.drawFrequencies(frame, airport);
  }

  /** One of the three fields, with the cursor where it is in this one: a black cell, or in a scan everything from it on. */
  private drawEntry(frame: FrameBuffer, field: number, text: string, after: string, y: number): void {
    const { length } = FIELDS[field] as { length: number };
    const shown = field === 0 ? text : text.slice(0, length);
    if (field !== this.field) {
      drawText(frame, SMALL, shown + after, 40, y, COLOUR.black);
      return;
    }
    const pen = drawText(frame, SMALL, shown.slice(0, this.cursor).padEnd(this.cursor), 40, y, COLOUR.black);
    const chosen = this.scanning ? shown.slice(this.cursor) : shown.slice(this.cursor, this.cursor + 1);
    const width = Math.max(textWidth(SMALL, chosen), 7);
    frame.fillRect(pen - 1, y - 2, width + 1, 12, COLOUR.black);
    drawText(frame, SMALL, chosen, pen, y, COLOUR.white);
    drawText(frame, SMALL, shown.slice(this.cursor + chosen.length) + after, pen + width + 1, y, COLOUR.black);
  }

  private drawRunwayList(frame: FrameBuffer): void {
    this.runways.slice(0, 7).forEach((runway, index) => {
      const y = 57 + 13 * index;
      const [one, other] = runway.designations;
      const length = `${runway.lengthFeet}Ft`;
      drawText(frame, SMALL, runway.secondary === null ? one : `${one}/${other}`, 4, y, COLOUR.black);
      drawText(frame, SMALL, length, 88 - textWidth(SMALL, length), y, COLOUR.black);
      // H hard, S soft; L lit, U unlit. What is not known is left blank.
      drawText(frame, SMALL, runway.surface === null ? '' : HARD_SURFACES.has(runway.surface) ? 'H' : 'S', 96, y, COLOUR.black);
      drawText(frame, SMALL, runway.lighted === null ? '' : runway.lighted ? 'L' : 'U', 112, y, COLOUR.black);
    });
  }

  /** The runways seen from above, north up, as large as they fit. The first of the list is the thick one. */
  private drawRunwayPlan(frame: FrameBuffer): void {
    const lines = this.runways.map((runway) => {
      const reference = this.runways[0]?.center ?? runway.center;
      const feet = 364_567; // to a degree of latitude
      const x = (runway.center.lon - reference.lon) * Math.cos((reference.lat * Math.PI) / 180) * feet;
      const y = (runway.center.lat - reference.lat) * feet;
      const turn = (runway.directionTrue * Math.PI) / 180;
      const [dx, dy] = [(Math.sin(turn) * runway.lengthFeet) / 2, (Math.cos(turn) * runway.lengthFeet) / 2];
      return { runway, from: [x - dx, y - dy] as const, to: [x + dx, y + dy] as const };
    });
    if (lines.length === 0) {
      ['NO RUNWAY', 'GRAPHIC', 'INFORMATION'].forEach((line, index) => drawCentred(frame, SMALL, line, 134, 255, 85 + 13 * index, COLOUR.black));
      return;
    }
    const ends = lines.flatMap(({ from, to }) => [from, to]);
    const [west, east] = [Math.min(...ends.map(([x]) => x)), Math.max(...ends.map(([x]) => x))];
    const [south, north] = [Math.min(...ends.map(([, y]) => y)), Math.max(...ends.map(([, y]) => y))];
    // Room for the numbers at the ends is left all round.
    const scale = Math.min(78 / Math.max(1, east - west), 74 / Math.max(1, north - south));
    const at = ([x, y]: readonly [number, number]): [number, number] => [Math.round(195 + (x - (west + east) / 2) * scale), Math.round(106 - (y - (south + north) / 2) * scale)];
    lines.forEach(({ runway, from, to }, index) => {
      const width = index === 0 ? 2 : 1;
      if (runway.surface !== null && !HARD_SURFACES.has(runway.surface)) {
        drawLine(frame, ...at(from), ...at(to), COLOUR.black, { width: width + 2 });
        drawLine(frame, ...at(from), ...at(to), COLOUR.green, { width });
      } else drawLine(frame, ...at(from), ...at(to), COLOUR.black, { width });
    });
    for (const { runway, from, to } of lines) {
      const turn = (runway.directionTrue * Math.PI) / 180;
      [from, to].forEach((end, which) => {
        const sign = which === 0 ? -1 : 1;
        const [x, y] = at(end);
        const text = runway.designations[which] as string;
        const wide = textWidth(TINY, text) + 3;
        const left = Math.round(x + sign * Math.sin(turn) * (wide / 2 + 3)) - (wide >> 1);
        const top = Math.round(y - sign * Math.cos(turn) * 8) - 4;
        frame.fillRect(left, top, wide, 9, COLOUR.black);
        drawText(frame, TINY, text, left + 2, top + 2, COLOUR.white);
      });
    }
  }

  private drawFrequencies(frame: FrameBuffer, airport: NavAirport): void {
    const seen = new Set<string>();
    const list: Array<[string, string]> = [];
    for (const { kind, mhz } of airport.frequencies) {
      const label = FREQUENCIES[kind];
      // The civil and the military frequency of one service: a civil radio ends at 137 MHz.
      if (label === undefined || mhz < 108 || mhz >= 137) continue;
      const value = mhz.toFixed(3).replace(/0$/, '');
      if (seen.has(label + value)) continue;
      seen.add(label + value);
      list.push([label, value]);
    }
    list.slice(0, MOST_FREQUENCIES).forEach(([label, value], index) => {
      const right = [43, 122, 201][index % 3] as number;
      const y = 164 + 13 * Math.floor(index / 3);
      drawText(frame, SMALL, `${label}:`, right + 2 - textWidth(SMALL, `${label}:`), y, COLOUR.black);
      drawText(frame, SMALL, value, right + 4, y, COLOUR.black);
    });
  }
}
