/**
 * TUNE pages: the aircraft's radios, read from the simulator.
 *
 * Read-only for now. The unit shows what each radio is tuned to and cannot
 * tune it: PRESET stays dashed and no line select key is live until tuning
 * is built. `(MAN)` marks a frequency that
 * was set on the radio itself and not from this keyboard, which until then is
 * every frequency. A NAV station's identifier, range and bearing come from the
 * navigation database and are dashed.
 *
 * The section has three pages, the layout for an aircraft with
 * two COMM radios, one transponder and one ADF.
 *
 *        012345678901234567890123          012345678901234567890123
 *    1  |       TUNE 1/3         |     1  |       TUNE 2/3         |
 *    3  |COMM 1                  |     3  |NAV  1            ----- |
 *    4  |   ACTIVE   (MAN)121.50 |     4  |   FREQ     (MAN)116.90 |
 *    5  |   PRESET        ------ |     5  |   RANGE          ----- |
 *    7  |COMM 2                  |     6  |   BRG              --- |
 *    8  |   ACTIVE   (MAN)132.55 |     7  |NAV  2            ----- |
 *    9  |   PRESET        ------ |     8  |   FREQ     (MAN)114.50 |
 *                                      9  |   RANGE          ----- |
 *        012345678901234567890123     10  |   BRG              --- |
 *    1  |       TUNE 3/3         |
 *    3  |XPDR        (MAN)  1200 |
 *    7  |ADF         (MAN)   610 |
 */

import { kilohertz, megahertz, transponder } from '../format.ts';
import type { Page, PageContext } from '../page.ts';
import type { ScreenBuilder } from '../screen.ts';
import { dashes } from '../screen.ts';

const END = 22;
const TITLE_COL = 7;
const MAN_COL = 12;

/** `(MAN)` beside a value that is known: it was set on the radio, not from this keyboard. */
function manual(b: ScreenBuilder, row: number, known: boolean, color: 'cyan' | 'green'): void {
  if (known) b.text(row, MAN_COL, '(MAN)', color);
}

export class TuneCommPage implements Page {
  readonly id = 'TUNE_1';

  render(b: ScreenBuilder, ctx: PageContext): void {
    const radios = ctx.system.sim.slow?.radios ?? null;
    b.text(1, TITLE_COL, 'TUNE 1/3', 'white');
    [3, 7].forEach((row, index) => {
      const active = radios?.comMhz[index] ?? null;
      b.text(row, 0, `COMM ${index + 1}`, 'green');
      b.text(row + 1, 3, 'ACTIVE', 'cyan');
      manual(b, row + 1, active !== null, 'cyan');
      b.right(row + 1, megahertz(active), 'cyan', END);
      b.text(row + 2, 3, 'PRESET', 'green').right(row + 2, dashes(6), 'green', END);
    });
  }
}

export class TuneNavPage implements Page {
  readonly id = 'TUNE_2';

  render(b: ScreenBuilder, ctx: PageContext): void {
    const radios = ctx.system.sim.slow?.radios ?? null;
    b.text(1, TITLE_COL, 'TUNE 2/3', 'white');
    [3, 7].forEach((row, index) => {
      const active = radios?.navMhz[index] ?? null;
      b.text(row, 0, `NAV  ${index + 1}`, 'green').text(row, 18, dashes(5), 'green');
      b.text(row + 1, 3, 'FREQ', 'cyan');
      manual(b, row + 1, active !== null, 'cyan');
      b.right(row + 1, megahertz(active), 'cyan', END);
      b.text(row + 2, 3, 'RANGE', 'green').right(row + 2, dashes(5), 'green', END);
      b.text(row + 3, 3, 'BRG', 'green').right(row + 3, dashes(3), 'green', END);
    });
  }
}

export class TuneTransponderPage implements Page {
  readonly id = 'TUNE_3';

  render(b: ScreenBuilder, ctx: PageContext): void {
    const radios = ctx.system.sim.slow?.radios ?? null;
    const code = radios?.transponderCode ?? null;
    const adf = radios?.adfKhz ?? null;
    b.text(1, TITLE_COL, 'TUNE 3/3', 'white');
    b.text(3, 0, 'XPDR', 'green');
    manual(b, 3, code !== null, 'green');
    b.right(3, transponder(code), 'cyan', END);
    b.text(7, 0, 'ADF', 'green');
    manual(b, 7, adf !== null, 'green');
    b.right(7, kilohertz(adf), 'cyan', END);
  }
}
