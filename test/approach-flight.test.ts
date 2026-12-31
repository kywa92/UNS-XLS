/**
 * Approaches flown from their first waypoint to the missed approach point in heading mode: by a
 * DME arc, with a procedure turn, round two arcs with centres of their own, after a hold in the place of a procedure turn, and
 * from a heading that intercepts the course. The whole unit steers the built-in aircraft by its heading bug.
 *
 * Terminal limits are a mile on either side, and three tenths from the final approach fix on. What is held here is far inside
 * them: the figures are what the flights showed when they were first flown, with room to spare.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planWaypoint } from '../src/core/fpl/plans.ts';
import { advance, bearingTrue, turnAngle } from '../src/core/geo/course.ts';
import { distanceNm } from '../src/core/geo/position.ts';
import { APPROACH_INTERCEPT_DEG } from '../src/core/guidance/approach.ts';
import { approachNav, BASE12, BENDA, BENDF, BENT30, DILLY, DRK, HOLD12, HOLDD, radial, RNAV30, VOR12 } from './fixtures/approach.ts';
import type { ApproachFlown, ApproachOptions } from './support/approach.ts';
import { flyApproach, onApproach } from './support/approach.ts';
import type { LoopOptions } from './support/steered.ts';

const nav = approachNav();
type Which = Pick<ApproachOptions, 'name' | 'transition' | 'from'>;
const ARC_RIGHT: Which = { name: 'VOR', transition: 'D259J', from: 250 };
const ARC_LEFT: Which = { name: 'VOR', transition: 'D349J', from: 60 };
const TURN: Which = { name: 'VOR', transition: 'DRK', from: 200 };
const TWO_ARCS: Which = { name: 'RNAV A', transition: 'WESTT', from: 100 };
const HOLD: Which = { name: 'RNAV', transition: 'HOLDD', from: 30 };
const VECTOR: Which = { name: 'RNAV', transition: 'VECTR', from: 120 };
const WINDS = [[0, 0], [139, 35], [319, 35], [49, 35], [229, 35]] as const;

function fly(which: Which, tasKt: number, [windFromTrue, windKt]: readonly [number, number], more: Partial<ApproachOptions> = {}, each?: Parameters<typeof flyApproach>[1]): ApproachFlown {
  return flyApproach({ nav, airport: 'KPRC', ...which, tasKt, windFromTrue, windKt, ...more }, each);
}

/** Every flight ends at the missed approach point, on the course, with the unit steering, and has been within three tenths since the final approach fix. */
function holdsUp(flown: ApproachFlown, what: string): void {
  assert.ok(flown.arrived, `${what}: it came to the missed approach point`);
  assert.ok(flown.besideNm <= 0.02, `${what}: ${flown.besideNm.toFixed(3)} NM beside it there`);
  assert.ok(flown.onApproachScaleNm <= 0.1, `${what}: ${flown.onApproachScaleNm.toFixed(3)} NM off while the scale was the approach's`);
  assert.equal(flown.cdu.system.coupling.state, 'active', what);
  assert.equal(flown.phases.at(-1), 'active', what);
}

const stretch = (flown: ApproachFlown, what: string): ApproachFlown['stretches'][number] => flown.stretches.find((one) => one.what === what) ?? assert.fail(`no stretch ${what} in ${flown.stretches.map((one) => one.what).join(', ')}`);

test('by the ten-mile arc from either side, at three speeds in five winds: on the arc, and round the corner onto the final approach course', () => {
  for (const [which, begin] of [[ARC_RIGHT, 'D259J'], [ARC_LEFT, 'D349J']] as const) {
    for (const tasKt of [110, 150, 200]) {
      for (const wind of WINDS) {
        const what = `${begin}, ${tasKt} kt, wind ${wind.join('/')}`;
        const flown = fly(which, tasKt, wind);
        holdsUp(flown, what);
        assert.deepEqual(flown.stretches.map((one) => one.what), [`direct>${begin}`, `${begin}>DILLY arc`, 'DILLY>DRK', 'DRK>MA11RC'], what);
        const arc = stretch(flown, `${begin}>DILLY arc`);
        assert.ok(arc.settledNm <= 0.02, `${what}: ${arc.settledNm.toFixed(3)} NM off the arc`);
        assert.ok(stretch(flown, 'DILLY>DRK').settledNm <= 0.1, `${what}: ${stretch(flown, 'DILLY>DRK').settledNm.toFixed(3)} NM off the course a minute behind the arc`);
      }
    }
  }
});

test('onto the arc and off it the aircraft swings hardly beyond', () => {
  // Beyond the arc is nearer to the station, for an aircraft that comes from outside. Beyond the course is the side that the arc comes from no longer.
  for (const tasKt of [110, 150, 200]) {
    for (const wind of WINDS) {
      let nearest = 99;
      let beyond = 0;
      const flown = fly(ARC_LEFT, tasKt, wind, {}, ({ cdu, model }) => {
        const { leg } = cdu.system.tracker;
        if (leg?.to.ident === 'DILLY') nearest = Math.min(nearest, distanceNm(DRK.position, model.position));
        // Off the arc to the left, onto a course with the station ahead: beyond it is to the right.
        if (leg?.to.ident === 'DRK') beyond = Math.max(beyond, cdu.system.tracker.state(model.position)?.crossTrackNm ?? 0);
      });
      const what = `${tasKt} kt, wind ${wind.join('/')}`;
      assert.ok(nearest >= 9.93, `${what}: ${(10 - nearest).toFixed(3)} NM inside the arc`);
      assert.ok(beyond <= 0.08, `${what}: ${beyond.toFixed(3)} NM beyond the final approach course`);
      assert.ok(flown.arrived, what);
    }
  }
});

test('with a procedure turn, from every side, at three speeds in five winds: within its limit, round by the published side, and back on the course before the fix', () => {
  for (const tasKt of [110, 150, 180]) {
    for (const wind of WINDS) {
      for (const from of [20, 110, 139, 200, 319]) {
        const what = `${tasKt} kt, wind ${wind.join('/')}, from ${from}`;
        let farthest = 0;
        let wrongSide = 0;
        let turned = 0;
        let nose: number | null = null;
        let backAt: number | null = null;
        const flown = fly({ ...TURN, from }, tasKt, wind, {}, ({ cdu, model }) => {
          const { turning } = cdu.system.tracker;
          if (turning === null) return;
          const nm = distanceNm(DRK.position, model.position);
          farthest = Math.max(farthest, nm);
          // The side the turn is flown on is to the right of the way out, 319 true: the other side is not kept free.
          wrongSide = Math.max(wrongSide, -nm * Math.sin(((bearingTrue(DRK.position, model.position) - 319) * Math.PI) / 180));
          if (turning.phase === 'back') {
            if (nose !== null && !turning.intercepted) turned += turnAngle(nose, model.headingTrue);
            nose = model.headingTrue;
            if (turning.intercepted) backAt ??= nm;
          }
        });
        holdsUp(flown, what);
        assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>DRK', 'DRK>DRK procedure-turn', 'DRK>MA11RC'], what);
        assert.ok(farthest <= 10, `${what}: it went ${farthest.toFixed(1)} NM out, and ten is the limit`);
        assert.ok(turned < -150, `${what}: back round to the left, ${turned.toFixed(0)} degrees`);
        assert.ok((backAt ?? 0) >= 2.5, `${what}: on the inbound course ${(backAt ?? 0).toFixed(1)} NM before the fix`);
        // Coming from the runway's side the aircraft first has to turn round, and it turns to the side that is kept free.
        assert.ok(wrongSide <= 0.5 || from === 20, `${what}: ${wrongSide.toFixed(2)} NM over to the other side`);
      }
    }
  }
});

test('round two arcs with centres of their own, at three speeds in five winds: as near to them as to a straight leg', () => {
  for (const tasKt of [110, 150, 200]) {
    for (const wind of WINDS) {
      const what = `${tasKt} kt, wind ${wind.join('/')}`;
      const flown = fly(TWO_ARCS, tasKt, wind);
      holdsUp(flown, what);
      assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>WESTT', 'WESTT>ARCBB', 'ARCBB>ARCCC arc', 'ARCCC>ARCDD arc', 'ARCDD>FAFIX', 'FAFIX>RW30'], what);
      // From one arc to the other the aircraft rolls from a turn to the left into one to the right.
      for (const arc of ['ARCBB>ARCCC arc', 'ARCCC>ARCDD arc']) assert.ok(stretch(flown, arc).worstNm <= 0.06, `${what}: ${stretch(flown, arc).worstNm.toFixed(3)} NM off ${arc}`);
    }
  }
});

test('with a hold in the place of a procedure turn, after each entry: once in on the course, and on', () => {
  // The way in is 311 true, with right turns.
  for (const [from, entry] of [[131, 'direct'], [250, 'teardrop'], [30, 'parallel']] as const) {
    for (const tasKt of [120, 170]) {
      for (const wind of WINDS) {
        const what = `${tasKt} kt, wind ${wind.join('/')}, ${entry}`;
        let entered = '';
        let besideNm = Number.NaN;
        const flown = fly({ ...HOLD, from }, tasKt, wind, {}, ({ cdu, model }) => {
          const { holding } = cdu.system.tracker;
          if (holding === null) return;
          entered = holding.entry;
          besideNm = distanceNm(HOLDD.position, model.position);
        });
        holdsUp(flown, what);
        assert.equal(entered, entry, what);
        assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>HOLDD', 'HOLDD hold', 'HOLDD>FAFIX', 'FAFIX>RW30'], what);
        assert.ok(besideNm < 0.9, `${what}: it left the pattern ${besideNm.toFixed(2)} NM from its waypoint, by the turn that is no turn`);
        assert.ok(stretch(flown, 'HOLDD>FAFIX').worstNm <= 0.12, `${what}: ${stretch(flown, 'HOLDD>FAFIX').worstNm.toFixed(3)} NM off the course from there on`);
      }
    }
  }
});

test('from a waypoint beside the course: on the published heading to where it meets the course, and round onto it', () => {
  for (const wind of WINDS) {
    const what = `wind ${wind.join('/')}`;
    const flown = fly(VECTOR, 150, wind);
    holdsUp(flown, what);
    // The heading leads in at 45 degrees and meets the course four miles before HOLDD, which is the place D120D.
    assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>VECTR', 'VECTR>D120D', 'D120D>HOLDD', 'HOLDD>FAFIX', 'FAFIX>RW30'], `${what}: and there is no hold on this way in`);
    assert.ok(stretch(flown, 'VECTR>D120D').settledNm <= 0.02, `${what}: ${stretch(flown, 'VECTR>D120D').settledNm.toFixed(3)} NM beside the way of the heading`);
    assert.ok(stretch(flown, 'HOLDD>FAFIX').worstNm <= 0.02, `${what}: ${stretch(flown, 'HOLDD>FAFIX').worstNm.toFixed(3)} NM off the course behind it`);
  }
});

test('where the data gives the heading no direction, the aircraft meets the course at 45 degrees', () => {
  const bare = approachNav([{ ...RNAV30, ident: 'R30-Z', parts: RNAV30.parts.filter((one) => one.transition === 'VECTR' || one.transition === '').map((one) => ({ ...one, legs: one.legs.map((leg) => (leg.path === 'VI' ? { ...leg, course: null } : leg)) })) }]);
  for (const wind of WINDS) {
    const what = `wind ${wind.join('/')}`;
    let steepest = 0;
    const flown = flyApproach({ nav: bare, airport: 'KPRC', name: 'RNAV Z', transition: 'VECTR', from: 120, tasKt: 150, windFromTrue: wind[0], windKt: wind[1] }, ({ cdu, model }) => {
      const { leg } = cdu.system.tracker;
      if (leg?.from?.ident === 'VECTR') steepest = Math.max(steepest, Math.abs(turnAngle(311, model.sample().trackTrue)) * (Math.abs(cdu.system.tracker.state(model.position)?.crossTrackNm ?? 0) < 3.5 ? 1 : 0));
    });
    holdsUp(flown, what);
    assert.ok(steepest > 40 && steepest < 48, `${what}: it came in at ${steepest.toFixed(0)} degrees`);
    assert.ok(stretch(flown, 'VECTR>HOLDD').worstNm > 4, 'from five miles beside it');
    assert.ok(stretch(flown, 'HOLDD>FAFIX').worstNm <= 0.05, `${what}: ${stretch(flown, 'HOLDD>FAFIX').worstNm.toFixed(3)} NM off the course behind it`);
  }
});

test('in a procedure turn the miles and the seconds to go are what it takes, from the waypoint to the inbound course and on to the fix', () => {
  for (const [from, wind] of [[200, [0, 0]], [20, [60, 30]], [140, [240, 30]]] as const) {
    const said: Array<{ at: number; t: number; miles: number; seconds: number }> = [];
    let [flownNm, met, metAt, last] = [0, null as number | null, 0, null as { lat: number; lon: number } | null];
    fly({ ...TURN, from }, 150, wind, {}, ({ cdu, model }) => {
      const { tracker } = cdu.system;
      if (last !== null) flownNm += distanceNm(last, model.position);
      last = { ...model.position };
      if (tracker.turning !== null && !tracker.turning.intercepted) said.push({ at: flownNm, t: model.elapsedSeconds, miles: tracker.milesToGo() ?? Number.NaN, seconds: tracker.secondsToGo() ?? Number.NaN });
      if (tracker.turning?.intercepted && met === null) {
        met = flownNm;
        metAt = model.elapsedSeconds;
      }
    });
    const end = met ?? assert.fail('it met the inbound course');
    assert.ok(metAt > 0 && said.length > 200);
    const what = `from ${from}, wind ${wind.join('/')}`;
    const worst = (of: (one: (typeof said)[number]) => number, among = said): number => Math.max(...among.map((one) => Math.abs(of(one))));
    const [miles, seconds] = [worst((one) => one.miles - (end - one.at)), worst((one) => one.seconds - (metAt - one.t))];
    // An aircraft that has to turn right round over the waypoint comes back onto the way out as well: that is not in it.
    assert.ok(miles < (from === 20 ? 1.8 : 0.6) && seconds < (from === 20 ? 40 : 15), `${what}: ${miles.toFixed(2)} NM and ${seconds.toFixed(0)} s off at the worst`);
    // On the way back to the course it is right to a tenth or two, and a few seconds.
    const late = said.filter((one) => metAt - one.t < 30);
    const [lateMiles, lateSeconds] = [worst((one) => one.miles - (end - one.at), late), worst((one) => one.seconds - (metAt - one.t), late)];
    assert.ok(lateMiles < 0.4 && lateSeconds < 12, `${what}, in the last half minute: ${lateMiles.toFixed(2)} NM and ${lateSeconds.toFixed(0)} s`);
  }
});

test('with a base turn: out on the radial for nine miles, round, and back onto the final approach course well before the fix', () => {
  const based = approachNav([BASE12]);
  for (const tasKt of [110, 150, 200]) {
    for (const wind of WINDS) {
      const what = `${tasKt} kt, wind ${wind.join('/')}`;
      let [out, onCourseAt] = [0, 0];
      const flown = flyApproach({ nav: based, airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 125, tasKt, windFromTrue: wind[0], windKt: wind[1] }, ({ cdu, model }) => {
        const { leg } = cdu.system.tracker;
        const away = distanceNm(DRK.position, model.position);
        if (leg?.to.ident === 'D290I') out = Math.max(out, away);
        // The last time on the way in that the aircraft was more than a tenth of a mile beside the course back.
        if (leg?.from?.ident === 'D290I' && Math.abs(cdu.system.tracker.state(model.position)?.crossTrackNm ?? 0) > 0.1) onCourseAt = away;
      });
      holdsUp(flown, what);
      assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>DRK', 'DRK>D290I', 'D290I>DRK', 'DRK>MA11RC'], what);
      assert.ok(out > 8.9 && out < 9.1, `${what}: turned back ${out.toFixed(2)} NM out`);
      // A tail wind on the way out carries it farther in the turn, and it is on the course the sooner.
      assert.ok(onCourseAt > 2 && onCourseAt < 11, `${what}: on the course ${onCourseAt.toFixed(1)} NM before the fix`);
      assert.ok(stretch(flown, 'DRK>D290I').settledNm < 0.6, `${what}: ${stretch(flown, 'DRK>D290I').settledNm.toFixed(2)} NM beside the way out`);
    }
  }
});

test('what stands between the unit and a real aircraft: a bug in whole degrees, late commands, uneven samples, other autopilots', () => {
  const loops: Array<[string, LoopOptions]> = [
    ['a bug in whole degrees', { bug: 'whole-degrees' }],
    ['all of it at once', { bug: 'whole-degrees', latencyMs: 300, stepSeconds: 0.25, jitter: 0.4 }],
    ['a bug that is read back once a second, a second and a half late', { bug: 'whole-degrees', latencyMs: 1500, readBackFromMs: 300 }],
  ];
  for (const which of [ARC_RIGHT, TURN, TWO_ARCS, HOLD]) {
    for (const [what, loop] of loops) holdsUp(fly(which, 150, [229, 30], { loop }), `${which.transition}: ${what}`);
    for (const [what, model] of [
      ['banks 20 degrees at the most', { bankLimitDeg: 20 }],
      ['turns gently: a degree of bank for each degree', { bankPerDegree: 1 }],
      ['rolls slowly and settles two degrees beside its bug', { rollRateDegPerSec: 3, bugOffsetDeg: 2 }],
    ] as const) {
      const flown = fly(which, 150, [229, 30], { model });
      assert.ok(flown.arrived && flown.besideNm <= 0.05 && flown.onApproachScaleNm <= 0.2, `${which.transition}: an autopilot that ${what}: ${flown.besideNm.toFixed(3)} NM beside the end, ${flown.onApproachScaleNm.toFixed(3)} on the approach scale`);
      assert.equal(flown.cdu.system.coupling.state, 'active');
    }
  }
});

test('straight in: direct to the waypoint behind the one where a turn begins, there is no turn', () => {
  // With a transition from which no procedure turn is flown, direct to the waypoint after it.
  const made = flyApproach({ nav, airport: 'KPRC', ...TURN, from: 319, tasKt: 150, awayNm: 15 }, ({ cdu }) => {
    if (cdu.system.tracker.leg?.toIndex === 0) cdu.system.directToPlan(1);
  });
  assert.deepEqual(made.stretches.map((one) => one.what), ['direct>DRK', 'DRK>MA11RC']);
  holdsUp(made, 'straight in');
  // And with the hold taken away, there is no hold.
  const inbound = flyApproach({ nav, airport: 'KPRC', ...HOLD, from: 131, tasKt: 150 }, ({ cdu }) => {
    if (cdu.system.plans.waypoints('active')[0]?.hold !== undefined) cdu.system.setHold('active', 0, null);
  });
  assert.deepEqual(inbound.stretches.map((one) => one.what), ['direct>HOLDD', 'HOLDD>FAFIX', 'FAFIX>RW30']);
  assert.notEqual(inbound.cdu.system.plans.procedures('active').approach, undefined, 'and the approach is an approach all the same');
});

test('the states of an approach as they come: armed within thirty miles, next within three of the final approach fix, active from there', () => {
  const at: Record<string, number> = {};
  const flown = fly(ARC_RIGHT, 180, [0, 0], { awayNm: 28 }, ({ cdu, model }) => {
    const phase = cdu.system.approach ?? 'none';
    const place = phase === 'next' || phase === 'active' ? DRK.position : (cdu.system.nav.find('KPRC', null)[0]?.position ?? DRK.position);
    at[phase] ??= distanceNm(place, model.position);
  });
  assert.deepEqual(flown.phases, [null, 'armed', 'next', 'active']);
  assert.ok(Math.abs((at['armed'] ?? 0) - 30) < 0.1 && Math.abs((at['next'] ?? 0) - 3) < 0.1 && (at['active'] ?? 9) < 0.5, JSON.stringify(at));
  // On the way out from the fix, in its procedure turn, the aircraft is within three miles of it too, and not on the way in.
  assert.deepEqual(fly(TURN, 150, [0, 0]).phases, ['armed', 'next', 'active']);
  assert.ok(distanceNm(DILLY.position, DRK.position) > 9.9);
});

// ------------------------------------------------------------------ found by review

test('Found by review: with the hold at the final approach fix itself the aircraft goes round once and on to the runway', () => {
  const source = approachNav([HOLD12]);
  for (const [from, entry] of [[319, 'direct'], [170, 'parallel'], [110, 'teardrop']] as const) {
    for (const wind of [WINDS[0], WINDS[3], WINDS[4]]) {
      const what = `from ${from}, wind ${wind.join('/')}`;
      let how = '';
      const flown = flyApproach({ nav: source, airport: 'KPRC', name: 'VOR Z', transition: 'DRK', from, tasKt: 150, windFromTrue: wind[0], windKt: wind[1] }, ({ cdu }) => {
        how = cdu.system.tracker.holding?.entry ?? how;
      });
      holdsUp(flown, what);
      assert.equal(how, entry, what);
      assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>DRK', 'DRK hold', 'DRK>MA11RC'], `${what}: it does not fly out again to DILLY`);
      // It is not on the way in to the fix before it has turned round there: the state does not come and go.
      assert.deepEqual(flown.phases, ['armed', 'next', 'active'], what);
    }
  }
});

test('Found by review: round an arc between the final approach fix and the runway, on the approach scale', () => {
  const source = approachNav([BENT30]);
  const middle = source.find('CFTRE', null)[0]?.position ?? DRK.position;
  for (const tasKt of [110, 150]) {
    for (const wind of WINDS) {
      const what = `${tasKt} kt, wind ${wind.join('/')}`;
      let off = 0;
      const flown = flyApproach({ nav: source, airport: 'KPRC', name: 'RNAV B', transition: null, from: bearingTrue(BENDA.position, BENDF.position), tasKt, windFromTrue: wind[0], windKt: wind[1] }, ({ cdu, model }) => {
        const { leg } = cdu.system.tracker;
        if (leg?.path.kind === 'arc' && !cdu.system.tracker.alert) off = Math.max(off, Math.abs(distanceNm(middle, model.position) - 2));
      });
      holdsUp(flown, what);
      assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>BENDF', 'BENDF>BENDA', 'BENDA>BENDB arc', 'BENDB>RW30'], what);
      assert.ok(off < 0.1, `${what}: ${off.toFixed(2)} NM beside the arc`);
      assert.deepEqual(flown.phases, ['armed', 'next', 'active'], `${what}: active all the way from the fix`);
    }
  }
});

test('Found by review: a base turn goes round by the side that is published, whatever the wind makes the shorter way', () => {
  const based = approachNav([BASE12]);
  let turns = 0;
  for (const tasKt of [90, 120]) {
    for (let windFromTrue = 0; windFromTrue < 360; windFromTrue += 30) {
      let [turned, over, nose] = [0, 0, Number.NaN];
      const what = `${tasKt} kt, wind ${windFromTrue}/40`;
      const flown = flyApproach({ nav: based, airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 125, tasKt, windFromTrue, windKt: 40 }, ({ cdu, model }) => {
        const { leg } = cdu.system.tracker;
        if (leg?.from?.ident === 'D290I' && Math.abs(turned) < 170) {
          if (!Number.isNaN(nose)) turned += turnAngle(nose, model.headingTrue);
          // To the left of the way out, which is the side that is not kept free.
          const angle = ((bearingTrue(DRK.position, model.position) - 304) * Math.PI) / 180;
          over = Math.max(over, -distanceNm(DRK.position, model.position) * Math.sin(angle));
          nose = model.headingTrue;
        }
      });
      turns += 1;
      assert.ok(flown.arrived && turned > 0, `${what}: it turned by ${turned.toFixed(0)} degrees`);
      assert.ok(over < 0.35, `${what}: ${over.toFixed(2)} NM over to the other side`);
    }
  }
  assert.equal(turns, 24);
  // Sent direct to the end of it, or put somewhere else, the aircraft turns the shorter way: the side is that of the turn that is published.
  const made = onApproach({ nav: based, airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 125, tasKt: 150 });
  const { tracker } = made.cdu.system;
  assert.ok(made.flight.flyUntil(() => tracker.leg?.from?.ident === 'D290I', 900));
  assert.equal(tracker.flown?.turn, 'R');
  made.cdu.system.directToPlan(2);
  assert.equal(tracker.flown?.turn, null);
  const put = onApproach({ nav: based, airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 125, tasKt: 150 });
  assert.ok(put.flight.flyUntil(() => put.cdu.system.tracker.leg?.from?.ident === 'D290I', 900));
  put.model.position = advance(DRK.position, 319, 12);
  put.flight.fly(0.1);
  assert.equal(put.cdu.system.tracker.flown?.turn, null);
  // A change of the plan behind it leaves the turn as it is, and most of the way round the side is let go.
  const on = onApproach({ nav: based, airport: 'KPRC', name: 'VOR Y', transition: 'DRK', from: 125, tasKt: 150 });
  assert.ok(on.flight.flyUntil(() => on.cdu.system.tracker.leg?.from?.ident === 'D290I', 900));
  on.cdu.system.plans.insert('active', 5, planWaypoint(HOLDD));
  assert.equal(on.cdu.system.tracker.flown?.turn, 'R');
  on.flight.fly(45);
  assert.equal(on.cdu.system.tracker.flown?.turn, null);
});

test('a procedure turn that comes back to another waypoint than it began at, as some do: from over the one, and onto the course to the other', () => {
  // The final approach fix is DILLY, ten miles out, and the turn begins two miles behind it.
  const legs = VOR12.parts.find((one) => one.transition === '')?.legs ?? [];
  const begins = { ident: 'D305L', kind: 'fix' as const, region: 'USA', position: radial(305, 12) };
  const [turn] = VOR12.parts.find((one) => one.transition === 'DRK')?.legs ?? [];
  assert.ok(turn !== undefined);
  const ref = { ident: 'D305L', region: 'K2', kind: 'fix' as const, position: begins.position };
  const base = {
    ...VOR12, ident: 'S12-X',
    parts: [
      { ...VOR12.parts[0]!, transition: 'D305L', legs: [{ ...turn, fix: ref }] },
      { ...VOR12.parts.at(-1)!, legs: legs.map((one) => (one.path === 'IF' ? { ...one, path: 'CF' as const, course: 125, description: 'E  F' } : one.fix?.ident === 'DRK' ? { ...one, description: 'V   ' } : one)) },
    ],
  };
  const source = approachNav([base]);
  const find = source.find.bind(source);
  source.find = (ident, near) => (ident === 'D305L' ? [begins] : find(ident, near));
  for (const wind of WINDS) {
    const what = `wind ${wind.join('/')}`;
    let [begun, met, left] = [Number.NaN, Number.NaN, Number.NaN];
    const flown = flyApproach({ nav: source, airport: 'KPRC', name: 'VOR X', transition: 'D305L', from: 200, tasKt: 150, windFromTrue: wind[0], windKt: wind[1] }, ({ cdu, model }) => {
      const { turning } = cdu.system.tracker;
      if (turning !== null && Number.isNaN(begun)) begun = distanceNm(model.position, begins.position);
      if (turning?.intercepted === true && Number.isNaN(met)) met = distanceNm(model.position, DILLY.position);
      if (cdu.system.tracker.leg?.to.ident === 'MA11RC' && Number.isNaN(left)) left = distanceNm(model.position, DILLY.position);
    });
    holdsUp(flown, what);
    assert.deepEqual(flown.stretches.map((one) => one.what), ['direct>D305L', 'D305L>DILLY procedure-turn', 'DILLY>MA11RC'], what);
    assert.ok(begun < 0.1, `${what}: begun over the waypoint, and not ${begun.toFixed(2)} NM before it`);
    assert.ok(met > 1, `${what}: back on the course ${met.toFixed(1)} NM before the fix`);
    assert.ok(left < 0.3, `${what}: the leg ends at the fix, and not ${left.toFixed(2)} NM from it, where the turn began`);
  }
});

test('on the approach scale the aircraft comes back to its course at thirty degrees, and at forty-five elsewhere', () => {
  for (const [to, limit] of [['DILLY', 45], ['MA11RC', APPROACH_INTERCEPT_DEG]] as const) {
    const made = onApproach({ nav, airport: 'KPRC', ...ARC_RIGHT, tasKt: 150 });
    const { system } = made.cdu;
    const [arcStart, dilly, drk, map] = system.plans.waypoints('active');
    assert.ok(arcStart !== undefined && dilly !== undefined && drk !== undefined && map !== undefined);
    // Put two miles beside the leg, on its direction: from the arc's end to the VOR at the terminal scale, and from the VOR on at the approach's.
    if (to === 'DILLY') system.flyLeg(dilly, drk);
    else system.flyLeg(drk, map);
    const at = to === 'DILLY' ? advance(DRK.position, 319, 9) : advance(DRK.position, 319, 4);
    made.model.position = advance(at, 49, 2);
    made.model.setHeadingBug(139 - 11);
    made.flight.fly(30);
    const steepest = Math.abs(turnAngle(139, system.steering.command?.trackTrue ?? 139));
    assert.equal(system.scale, to === 'DILLY' ? 'TRMNL' : 'APRCH');
    assert.ok(Math.abs(steepest - limit) < 1, `${system.scale}: ${steepest.toFixed(0)} degrees`);
  }
});
