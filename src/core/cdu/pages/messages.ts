/**
 * SYSTEM MESSAGES and SENSOR MESSAGES pages.
 *
 *        012345678901234567890123
 *    1  | SYSTEM MESSAGES    1/2 |
 *    3  |*ENTRY REQUIRED         |   new message: asterisk in column 0, text from column 1
 *    4  |NO NAV                  |   seen message: text from column 0
 *    5  |APRCH ARMED             |   an approach that is armed, next or active, and below
 *    6  |ENTER TO CANCEL?        |   it the way to cancel it: ENTER, with no cursor on the page
 *
 * New messages carry a flashing asterisk until their page is left, which is
 * also when the MSG lamp stops flashing for them.
 *
 * SENSOR MESSAGES lists each position sensor with its state. UNS-XLS has one,
 * the simulator link, named SIM. Below it the page says which link that is and
 * how it is doing.
 *
 *        012345678901234567890123
 *    1  | SENSOR MESSAGES    2/2 |
 *    3  |SIM    - NAV RDY        |   NAV RDY, NO NAV or LINK FAIL; `*SIM` while new
 *    5  |LINK   X-PLANE UDP      |   which link, or NONE
 *    6  |STATE  LIVE             |   OFF, SEARCHING, LIVE or LOST
 *    7  |FROM   192.168.1.20     |   where the simulator is, when the link knows
 *    8  |       X-PLANE 12       |   and what it is
 *   10  |NO DATA FROM X-PLANE    |   the link's own words, while it is not live (as many whole words as fit)
 */

import type { LinkState } from '../../sim/types.ts';
import { screenSafe, screenWords } from '../format.ts';
import type { Page, PageContext } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import type { SystemMessage } from '../system.ts';

const FIRST_MESSAGE_ROW = 3;
const MESSAGE_ROWS = 8;
const COUNTER_END_COL = 21;

/** The messages that the page has room for, each with the line that it begins on. */
function onPage(ctx: PageContext): Array<{ message: SystemMessage; row: number }> {
  const shown: Array<{ message: SystemMessage; row: number }> = [];
  let row = FIRST_MESSAGE_ROW;
  for (const message of ctx.system.listMessages()) {
    const lines = message.more === undefined ? 1 : 2;
    if (row + lines > FIRST_MESSAGE_ROW + MESSAGE_ROWS) break;
    shown.push({ message, row });
    row += lines;
  }
  return shown;
}

export class SystemMessagesPage implements Page {
  readonly id = 'SYSTEM_MESSAGES';

  render(b: ScreenBuilder, ctx: PageContext): void {
    b.text(1, 1, 'SYSTEM MESSAGES', 'white').right(1, '1/2', 'white', COUNTER_END_COL);
    for (const { message, row } of onPage(ctx)) {
      if (message.isNew) {
        b.text(row, 0, '*', 'yellow', { flash: true });
        b.text(row, 1, message.text, message.color);
      } else {
        b.text(row, 0, message.text, message.color);
      }
      if (message.more !== undefined) b.text(row + 1, 0, message.more, 'white');
    }
  }

  /** ENTER cancels the approach, while the page says that it does. */
  onEnter(ctx: PageContext): boolean {
    if (!onPage(ctx).some(({ message }) => message.more !== undefined) || !ctx.system.cancelApproach()) return false;
    ctx.nav.notice('APPROACH CANCELED');
    return true;
  }

  onLeave(ctx: PageContext): void {
    ctx.system.acknowledgeMessages();
  }
}

/** The link's state in a word. */
const STATE_WORDS: Readonly<Record<LinkState, string>> = {
  disconnected: 'OFF',
  connecting: 'SEARCHING',
  live: 'LIVE',
  stale: 'LOST',
};
/** Where the values of the LINK, STATE and FROM lines start, and how wide they may be. */
const VALUE_COL = 7;
const VALUE_WIDTH = 17;

export class SensorMessagesPage implements Page {
  readonly id = 'SENSOR_MESSAGES';

  render(b: ScreenBuilder, ctx: PageContext): void {
    b.text(1, 1, 'SENSOR MESSAGES', 'white').right(1, '2/2', 'white', COUNTER_END_COL);

    // One line a sensor: name, dash in column 7, state from column 9.
    ctx.system.listSensorMessages().forEach((message, index) => {
      const row = FIRST_MESSAGE_ROW + index;
      if (message.isNew) b.text(row, 0, '*', 'yellow', { flash: true });
      b.text(row, message.isNew ? 1 : 0, message.sensor, 'yellow');
      b.text(row, 7, '-', 'yellow').text(row, 9, message.text, message.color);
    });

    const sim = ctx.system.sim;
    const state = sim.state;
    const status = sim.status;
    b.text(5, 0, 'LINK', 'green').text(5, VALUE_COL, screenSafe(sim.link?.label, VALUE_WIDTH) || 'NONE', 'green');
    b.text(6, 0, 'STATE', 'green').text(6, VALUE_COL, STATE_WORDS[state], state === 'live' ? 'green' : 'yellow');
    if (sim.link === null) return;

    // An address with its port can be too long for the line; the port is the part to drop.
    let address = status.address ?? '';
    if (address.length > VALUE_WIDTH && address.includes(':')) address = address.slice(0, address.lastIndexOf(':'));
    const from = screenSafe(address, VALUE_WIDTH);
    if (from) b.text(7, 0, 'FROM', 'green').text(7, VALUE_COL, from, 'green');
    const simulator = screenSafe(status.simulator, VALUE_WIDTH);
    if (simulator) b.text(8, VALUE_COL, simulator, 'green');
    if (state !== 'live') b.text(10, 0, screenWords(status.detail, 24), 'yellow');
  }

  onLeave(ctx: PageContext): void {
    ctx.system.acknowledgeSensorMessages();
  }
}
