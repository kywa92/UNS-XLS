/**
 * The other aircraft in X-Plane 12.
 *
 * X-Plane has a table of 64 aircraft for whoever draws a traffic display: `sim/cockpit2/tcas`.
 * Slot 0 is the user's own. The others are X-Plane's own AI aircraft or, where a plugin has
 * taken the table over (LiveTraffic, xPilot, swift), the aircraft of that plugin. Both
 * links read the same table: the Web API gives it as whole arrays, UDP one element at a time.
 *
 * What is documented (developer.x-plane.com, "Overriding TCAS and providing traffic
 * information" and "TCAS resolution advisories and plugin traffic"): slot 0; that a plugin gives
 * every aircraft a number of its own and that X-Plane sets the number of a slot back to 0
 * when the plugin lets go of it; that used slots need not follow one another; the units; the
 * transponder modes, and that one that is off is not to be shown and one in mode A shown
 * without a height; and, from X-Plane 12.4.1 on, its own judgement of each.
 *
 * What is not: whether X-Plane's own AI aircraft have numbers. Where none has one, the first
 * slots are taken to be in use, as many as X-Plane says there are aircraft. None of this has
 * met a real X-Plane yet.
 *
 * Nothing here is ever written: the table is only read.
 */

import type { OtherAircraft } from '../../core/sim/types.ts';

const FEET_PER_METRE = 3.280_839_895;
/** The user's own aircraft is in slot 0. */
export const SLOTS = 64;

/** What is read of every aircraft, and the array that has it. */
export const TARGET_DATAREFS = {
  id: 'sim/cockpit2/tcas/targets/modeS_id',
  lat: 'sim/cockpit2/tcas/targets/position/lat',
  lon: 'sim/cockpit2/tcas/targets/position/lon',
  ele: 'sim/cockpit2/tcas/targets/position/ele',
  transponder: 'sim/cockpit2/tcas/targets/ssr_mode',
  ground: 'sim/cockpit2/tcas/targets/position/weight_on_wheels',
  /** Since X-Plane 12.4.1. */
  threat: 'sim/cockpit2/tcas/targets/threat',
} as const;
export type TargetField = keyof typeof TARGET_DATAREFS;
const FIELDS = Object.keys(TARGET_DATAREFS) as TargetField[];

/** How many aircraft X-Plane says there are, and what the user's own transponder is set to. */
export const COUNT_DATAREF = 'sim/cockpit2/tcas/indicators/tcas_num_acf';
export const OWN_TRANSPONDER_DATAREF = 'sim/cockpit2/radios/actuators/transponder_mode';

/** The modes of a transponder, X-Plane's numbers. */
const TRANSPONDER = { off: 0, standby: 1, modeA: 2, ground: 5, taOnly: 6, taRa: 7 } as const;
/** X-Plane's own word for each aircraft; -1 is "not tracked". Both kinds of resolution advisory are one here. */
const THREATS: ReadonlyMap<number, NonNullable<OtherAircraft['threat']>> = new Map([[0, 'other'], [1, 'proximate'], [2, 'ta'], [3, 'ra'], [4, 'ra']] as const);

/** Aircraft without a number of their own get one by their slot, beyond every number that an aircraft can have (24 bits). */
const NUMBERED_BY_SLOT = 0x100_0000;

/** The table as a link has it. */
export interface TargetTable {
  /** Null while X-Plane has not said. */
  count: number | null;
  ownTransponder: number | null;
  /** Null for what X-Plane has not given. */
  value(field: TargetField, slot: number): number | null;
}

/** The slots that have an aircraft in them. */
export function usedSlots(table: Pick<TargetTable, 'count' | 'value'>): number[] {
  const numbered: number[] = [];
  for (let slot = 1; slot < SLOTS; slot++) if ((table.value('id', slot) ?? 0) > 0) numbered.push(slot);
  if (numbered.length > 0) return numbered;
  // The user's own aircraft is one of those that are counted.
  const others = Math.min(SLOTS - 1, Math.max(0, Math.round(table.count ?? 0) - 1));
  return Array.from({ length: others }, (_, index) => index + 1);
}

/** The other aircraft that a table shows: all of them, or those in the slots that are asked about. */
export function othersOf(table: TargetTable, only?: ReadonlySet<number>): OtherAircraft[] {
  const used = usedSlots(table);
  // An X-Plane, or a plugin, that says nothing of transponders has every one of them at 0. That is not "all are switched off".
  const transpondersSaid = used.some((slot) => (table.value('transponder', slot) ?? 0) > 0);
  // X-Plane judges the others for an aircraft whose transponder is set to it. For any other the unit's own computer does.
  const judged = table.ownTransponder === TRANSPONDER.taOnly || table.ownTransponder === TRANSPONDER.taRa;
  const others: OtherAircraft[] = [];
  for (const slot of used) {
    if (only !== undefined && !only.has(slot)) continue;
    const lat = table.value('lat', slot);
    const lon = table.value('lon', slot);
    const metres = table.value('ele', slot);
    if (lat === null || lon === null || metres === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    // A slot that has a number and no place yet.
    if (lat === 0 && lon === 0) continue;
    const transponder = transpondersSaid ? table.value('transponder', slot) : null;
    if (transponder === TRANSPONDER.off || transponder === TRANSPONDER.standby) continue;
    const number = table.value('id', slot) ?? 0;
    const threat = judged ? table.value('threat', slot) : null;
    others.push({
      id: number > 0 ? number : NUMBERED_BY_SLOT + slot,
      lat, lon,
      altitudeFt: transponder === TRANSPONDER.modeA ? null : metres * FEET_PER_METRE,
      onGround: transponder === TRANSPONDER.ground || (table.value('ground', slot) ?? 0) >= 0.5,
      threat: threat === null ? null : (THREATS.get(Math.round(threat)) ?? null),
    });
  }
  return others;
}

/** What came, for the log of a first session: how many, by what they were told apart, and the first of them as X-Plane has it. */
export function describeTable(table: TargetTable): string {
  const used = usedSlots(table);
  const numbered = used.some((slot) => (table.value('id', slot) ?? 0) > 0);
  const first = used[0];
  const values = first === undefined ? '' : `; slot ${first}: ${FIELDS.map((field) => `${field}=${table.value(field, first) ?? 'nothing'}`).join(' ')}`;
  return `X-Plane counts ${table.count ?? 'no'} aircraft; ${used.length} slots in use ${numbered ? 'by their numbers' : 'by the count, for none has a number'}${values}; own transponder mode ${table.ownTransponder ?? 'not given'}`;
}

// ------------------------------------------------------------------ over UDP

/** Our numbers for what is asked for here begin beyond every one that the link uses for the user's own aircraft. */
const FIRST_INDEX = 1_000_000;
const PER_FIELD = 100;
const COUNT_INDEX = FIRST_INDEX;
const OWN_TRANSPONDER_INDEX = FIRST_INDEX + 1;
const indexOf = (field: TargetField, slot: number): number => FIRST_INDEX + (FIELDS.indexOf(field) + 1) * PER_FIELD + slot;

/** No more aircraft than this are followed over UDP, where each of them takes half a dozen requests: those in the first slots, where the plugins put the nearest. */
const MOST_FOLLOWED = 24;
/** So many slots beyond the number of aircraft are looked at as well, and so many more at a time where some are still missing. */
const LOOK_BEYOND = 2;
const LOOK_FURTHER = 8;
/** Where none has a number all slots are looked at again after this long: a plugin may have taken the table over. */
const LOOK_AGAIN_MS = 30_000;
/** A value is good for this long. X-Plane sends each once a second. */
const GOOD_FOR_MS = 5000;
/** What makes a place. */
const PLACE = ['lat', 'lon', 'ele'] as const satisfies readonly TargetField[];
/** A request without which an aircraft is not found or not placed is made again after this long when nothing has come of it. */
const UNANSWERED_MS = 3000;
const NEEDED: readonly TargetField[] = ['id', ...PLACE];

export interface TargetPollOptions {
  /** Ask X-Plane for a dataref this many times a second, under this number; 0 stops it. */
  ask(timesPerSecond: number, index: number, name: string): void;
  /** How often it is worked out what to ask for, and how often each aircraft is told of. */
  everyMs?: number;
  /** Each request is made again after this long: a request can be lost, and X-Plane forgets them all when it restarts. */
  againMs?: number;
  /** No more requests than this go out in one step, those that end one among them: X-Plane's end of the wire holds only so many. */
  mostAtOnce?: number;
}

/** An aircraft that is followed: what of its place has not come since it was last whole, and when it was last told of. */
interface Followed {
  missing: Set<TargetField>;
  toldAt: number;
}

/**
 * Reads the table over UDP, where every element of an array is a request of its own. All of it
 * would be more than four hundred, and it is not known how many X-Plane serves (one client saw
 * trouble from about a hundred on). So it is read in steps: how many aircraft there are; which
 * slots they are in; and of those, where they are.
 *
 * X-Plane sends each value once a second, and when in that second is its own affair. So each
 * aircraft is told of when its latitude, longitude and height have all come anew, at that moment
 * and not by a clock of the link's own. By such a clock a place would now and then be told twice,
 * or one be left out, and an aircraft that flies along evenly would seem to stop and to leap.
 */
export class TargetPoll {
  private readonly ask: TargetPollOptions['ask'];
  private readonly everyMs: number;
  private readonly againMs: number;
  private readonly mostAtOnce: number;
  private readonly values = new Map<number, { value: number; at: number }>();
  /** Every request that X-Plane may be serving, and when it was last made. Never: that was before X-Plane was out of sight, and it has kept it or not. */
  private readonly running = new Map<number, number>();
  private wanted = new Map<number, string>();
  /** The aircraft that are followed, by their slots, and those of them whose place has just come whole. */
  private readonly followed = new Map<number, Followed>();
  private readonly whole = new Set<number>();
  /** The slots from the first to this one are asked for their numbers. */
  private span = 0;
  /** All slots were looked at, when there were so many aircraft, and none had a number: they go by their count. */
  private numberless: { count: number; at: number } | null = null;
  private decidedAt = Number.NEGATIVE_INFINITY;
  private reportedAt = Number.NEGATIVE_INFINITY;
  private now = 0;

  constructor(options: TargetPollOptions) {
    this.ask = options.ask;
    this.everyMs = options.everyMs ?? 1000;
    this.againMs = options.againMs ?? 10_000;
    this.mostAtOnce = options.mostAtOnce ?? 16;
  }

  /** The table as far as it is known. */
  get table(): TargetTable {
    return {
      count: this.get(COUNT_INDEX),
      ownTransponder: this.get(OWN_TRANSPONDER_INDEX),
      value: (field, slot) => this.get(indexOf(field, slot)),
    };
  }

  /** How many requests X-Plane may be serving. */
  get requests(): number {
    return this.running.size;
  }

  /** Whether the place of an aircraft has come whole, and has not been told yet. */
  get anyArrived(): boolean {
    return this.whole.size > 0;
  }

  private get(index: number): number | null {
    const held = this.values.get(index);
    return held === undefined || this.now - held.at > GOOD_FOR_MS ? null : held.value;
  }

  /** An answer has come. False if it is not about this. */
  take(index: number, value: number, now: number): boolean {
    if (index < FIRST_INDEX || index >= FIRST_INDEX + (FIELDS.length + 1) * PER_FIELD) return false;
    if (!this.running.has(index)) return true;
    const before = this.values.get(index)?.value;
    this.values.set(index, { value, at: now });
    const field = fieldOf(index);
    const aircraft = this.followed.get(slotOf(index));
    if (field === undefined || aircraft === undefined) return true;
    // Another aircraft is in this slot: what has come of a place may still be of the one before.
    if (field === 'id' && value !== before) aircraft.missing = new Set(PLACE);
    if (!aircraft.missing.delete(field) || aircraft.missing.size > 0) return true;
    aircraft.missing = new Set(PLACE);
    // X-Plane may send more often than it was asked to.
    if (now - aircraft.toldAt < this.everyMs / 2) return true;
    aircraft.toldAt = now;
    this.whole.add(slotOf(index));
    return true;
  }

  /** The aircraft whose places have come whole since this was last asked, as they are at this moment. Null: there are none. */
  arrived(now: number): OtherAircraft[] | null {
    if (this.whole.size === 0) return null;
    this.now = now;
    this.reportedAt = now;
    const others = othersOf(this.table, this.whole);
    this.whole.clear();
    return others;
  }

  /** Time has passed: ask for what is wanted now. Returns an empty report when it is time to say that nobody is about, and otherwise null. */
  step(now: number): OtherAircraft[] | null {
    this.now = now;
    if (now - this.decidedAt >= this.everyMs) {
      this.decidedAt = now;
      this.wanted = this.decide();
    }
    let left = this.mostAtOnce;
    for (const index of [...this.running.keys()]) {
      if (left === 0) break;
      if (this.wanted.has(index)) continue;
      this.running.delete(index);
      this.values.delete(index);
      this.ask(0, index, nameOf(index));
      left -= 1;
    }
    for (const [index, name] of this.wanted) {
      if (left === 0) break;
      const field = fieldOf(index);
      const unanswered = !this.values.has(index) && (index === COUNT_INDEX || (field !== undefined && NEEDED.includes(field)));
      if (now - (this.running.get(index) ?? Number.NEGATIVE_INFINITY) < (unanswered ? Math.min(UNANSWERED_MS, this.againMs) : this.againMs)) continue;
      this.running.set(index, now);
      this.ask(1, index, name);
      left -= 1;
    }
    if (this.followed.size > 0 || this.get(COUNT_INDEX) === null || now - this.reportedAt < this.everyMs) return null;
    this.reportedAt = now;
    return [];
  }

  /** What to ask for, by its number: the first things first. */
  private decide(): Map<number, string> {
    const wanted = new Map<number, string>([[COUNT_INDEX, COUNT_DATAREF], [OWN_TRANSPONDER_INDEX, OWN_TRANSPONDER_DATAREF]]);
    const { table } = this;
    const count = Math.round(table.count ?? 0);
    if (count < 1) {
      this.span = 0;
      this.numberless = null;
      this.follow([]);
      return wanted;
    }
    const numbered = this.look(table, count);
    for (let slot = 1; slot <= this.span; slot++) wanted.set(indexOf('id', slot), `${TARGET_DATAREFS.id}[${slot}]`);

    const used = this.numberless !== null ? Array.from({ length: Math.min(SLOTS - 1, count - 1) }, (_, index) => index + 1) : numbered;
    const judging = table.ownTransponder === TRANSPONDER.taOnly || table.ownTransponder === TRANSPONDER.taRa;
    const followed = used.slice(0, MOST_FOLLOWED);
    this.follow(followed);
    for (const slot of followed) {
      for (const field of FIELDS) {
        if (field === 'id' || (field === 'threat' && !judging)) continue;
        wanted.set(indexOf(field, slot), `${TARGET_DATAREFS[field]}[${slot}]`);
      }
    }
    return wanted;
  }

  /** The slots that are known to have a number; and how far to look for more of them. */
  private look(table: TargetTable, count: number): number[] {
    const least = Math.min(SLOTS - 1, count + LOOK_BEYOND);
    const looked = Array.from({ length: this.span }, (_, index) => index + 1);
    const numbered = looked.filter((slot) => (table.value('id', slot) ?? 0) > 0);
    if (numbered.length > 0) this.numberless = null;
    if (this.span < least || numbered.length >= count - 1) {
      this.span = Math.max(least, numbered.at(-1) ?? 0);
      return numbered;
    }
    // Some are missing. The next slots are looked at when all of these have been answered for.
    if (!looked.every((slot) => table.value('id', slot) !== null)) return numbered;
    if (this.span === SLOTS - 1) {
      if (numbered.length === 0) {
        this.numberless = { count, at: this.now };
        this.span = least;
      }
      return numbered;
    }
    const settled = this.numberless !== null && this.span === least && this.numberless.count === count && this.now - this.numberless.at < LOOK_AGAIN_MS;
    if (!settled) this.span = Math.min(SLOTS - 1, this.span + LOOK_FURTHER);
    return numbered;
  }

  private follow(slots: readonly number[]): void {
    for (const slot of [...this.followed.keys()]) {
      if (slots.includes(slot)) continue;
      this.followed.delete(slot);
      this.whole.delete(slot);
    }
    for (const slot of slots) if (!this.followed.has(slot)) this.followed.set(slot, { missing: new Set(PLACE), toldAt: Number.NEGATIVE_INFINITY });
  }

  /**
   * X-Plane is out of sight. It may have quit, and knows nothing of any request; or it is loading scenery, and goes on with
   * all of them when it is done. So none is forgotten here: when it is back each is made again or ended.
   */
  lost(): void {
    for (const index of this.running.keys()) this.running.set(index, Number.NEGATIVE_INFINITY);
    this.values.clear();
    this.wanted = new Map();
    this.followed.clear();
    this.whole.clear();
    this.span = 0;
    this.numberless = null;
    this.decidedAt = Number.NEGATIVE_INFINITY;
    this.reportedAt = Number.NEGATIVE_INFINITY;
  }

  /** The link is let go of. Returns the requests that X-Plane has to be told to end: all that it may be serving. */
  stop(): Array<{ index: number; name: string }> {
    const endings = [...this.running.keys()].map((index) => ({ index, name: nameOf(index) }));
    this.running.clear();
    this.lost();
    return endings;
  }
}

/** What a number asks for of an aircraft, and the slot that aircraft is in. The first two numbers ask for something else. */
const fieldOf = (index: number): TargetField | undefined => FIELDS[Math.floor((index - FIRST_INDEX) / PER_FIELD) - 1];
const slotOf = (index: number): number => (index - FIRST_INDEX) % PER_FIELD;

/** The dataref that a number stands for. */
function nameOf(index: number): string {
  if (index === COUNT_INDEX) return COUNT_DATAREF;
  if (index === OWN_TRANSPONDER_INDEX) return OWN_TRANSPONDER_DATAREF;
  return `${TARGET_DATAREFS[fieldOf(index) as TargetField]}[${slotOf(index)}]`;
}
