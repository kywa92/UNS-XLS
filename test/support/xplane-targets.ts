/**
 * X-Plane's table of other aircraft (`sim/cockpit2/tcas`), for the stand-ins of both of its
 * interfaces: 64 slots, the user's own aircraft in the first, an array for each value. Over
 * the Web API an array is one dataref; over UDP each element is asked for by itself.
 *
 * Written independently of the link's own code.
 */

const TARGETS = 'sim/cockpit2/tcas/targets';

export interface FakeTarget {
  slot: number;
  /** The aircraft's own number. Left out: it has none. */
  number?: number;
  lat: number;
  lon: number;
  metres: number;
  /** Its transponder: 0 off, 1 standby, 2 without a height, 3 with one, 5 on the ground. */
  transponder?: number;
  onGround?: boolean;
  threat?: number;
}

/** The table as arrays. `count` is what X-Plane says of how many aircraft there are: with the user's own, unless it is given. */
export function targetArrays(targets: readonly FakeTarget[], more: { count?: number; ownTransponder?: number } = {}): Record<string, number | number[]> {
  const array = (of: (target: FakeTarget) => number, empty = 0): number[] => {
    const values = new Array<number>(64).fill(empty);
    for (const target of targets) values[target.slot] = of(target);
    return values;
  };
  return {
    [`${TARGETS}/modeS_id`]: array(({ number }) => number ?? 0),
    [`${TARGETS}/position/lat`]: array(({ lat }) => Math.fround(lat)),
    [`${TARGETS}/position/lon`]: array(({ lon }) => Math.fround(lon)),
    [`${TARGETS}/position/ele`]: array(({ metres }) => Math.fround(metres)),
    [`${TARGETS}/ssr_mode`]: array(({ transponder }) => transponder ?? 0),
    [`${TARGETS}/position/weight_on_wheels`]: array(({ onGround }) => (onGround === true ? 1 : 0)),
    [`${TARGETS}/threat`]: array(({ threat }) => threat ?? 0, -1),
    'sim/cockpit2/tcas/indicators/tcas_num_acf': more.count ?? targets.length + 1,
    'sim/cockpit2/radios/actuators/transponder_mode': more.ownTransponder ?? 3,
  };
}

/** The same, an element at a time. */
export function targetElements(targets: readonly FakeTarget[], more: { count?: number; ownTransponder?: number } = {}): Record<string, number> {
  const elements: Record<string, number> = {};
  for (const [name, value] of Object.entries(targetArrays(targets, more))) {
    if (typeof value === 'number') elements[name] = value;
    else value.forEach((each, slot) => (elements[`${name}[${slot}]`] = each));
  }
  return elements;
}
