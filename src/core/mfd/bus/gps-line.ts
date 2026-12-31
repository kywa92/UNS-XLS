/**
 * The GPS data line: the one wire by which a multi-function display knows of
 * the GPS.
 *
 * On the aircraft it is a serial line. The GPS in the tray sends on it once a
 * second and nobody answers; a map display at the other end draws what arrives.
 * What a receiver can tell of the sender is what the sender last sent and how
 * long ago that was, and so it is here: a receiver reads `last` and counts the
 * seconds itself. A GPS that is switched off, one that is pulled out of the
 * tray, a cut wire: to the receiver these are one thing, a line that has gone
 * quiet. The state of the sending side (`state`) is for the host, the bench
 * panel and tests, and a unit has no business with it.
 *
 * A message is this project's own record and not the text of a serial line.
 *
 * Pure: no Node, no browser, no time.
 */

/** Degrees, north and east positive. The same shape as packages/geo's; this package imports nothing. */
export interface LinePosition {
  readonly lat: number;
  readonly lon: number;
}

/** One waypoint of the active flight plan, as the line carries it: no kind, no name, no leg type. */
export interface LineWaypoint {
  readonly ident: string;
  readonly position: LinePosition;
  /** No leg leads on from here to the next one: a discontinuity, or the end of an approach. Left out: one does. */
  readonly endsHere?: boolean;
  /** How the leg to the next one goes, where it is no straight line: an arc, a procedure turn. */
  readonly way?: readonly LinePiece[];
  /** The holding pattern here, as a ring that begins and ends at the waypoint. */
  readonly hold?: readonly LinePiece[];
}

/** One piece of a way: straight, or an arc round a place, to the right or to the left. It begins where the one before it ended. */
export interface LinePiece {
  readonly to: LinePosition;
  readonly arc?: { readonly center: LinePosition; readonly turn: 'L' | 'R' };
}

/** Where the GPS is navigating to. */
export interface LineActiveWaypoint {
  readonly ident: string;
  readonly position: LinePosition;
  readonly distanceNm: number;
  /** Bearing and desired track in degrees magnetic. Null where the sender has none. */
  readonly bearingMag: number | null;
  readonly desiredTrackMag: number | null;
  /** How far the aircraft is from the desired track, positive when it is to the right of it. */
  readonly crossTrackNm: number | null;
  /** Where the leg to it begins, where the sender says so: it need not be at a waypoint. */
  readonly from?: LinePosition;
  /** How it goes from there, where it is no straight line. */
  readonly way?: readonly LinePiece[];
}

export interface LineRoute {
  readonly waypoints: readonly LineWaypoint[];
  /** Which of them the GPS is navigating to, or null: a Direct To a place that is not in the plan. */
  readonly active: number | null;
}

/**
 * A flight plan that is being looked at on the flight management system, with the waypoint the
 * display's PLAN view is centred on.
 */
export interface LineReview {
  /** It is the active flight plan. False for one that is stored, or still being made. */
  readonly active: boolean;
  readonly waypoints: readonly LineWaypoint[];
  /** Which of them is in the middle, or null: the plan has none. */
  readonly centre: number | null;
}

/** What a GPS sends once a second. A value it does not have is null, never zero. */
export interface GpsLineMessage {
  /** The position fix, or null: the GPS sends, and has no position. */
  readonly position: LinePosition | null;
  readonly groundSpeedKt: number | null;
  /** The track over the ground. Null without a fix, and while the aircraft hardly moves. */
  readonly trackTrue: number | null;
  readonly trackMag: number | null;
  /** Magnetic variation at the aircraft, degrees, east positive. */
  readonly variationEast: number | null;
  /** Following the flight plan, flying direct to a waypoint, or on a course the pilot set. */
  readonly mode: 'leg' | 'direct' | 'obs';
  readonly active: LineActiveWaypoint | null;
  /** The active flight plan as far as the GPS sends it, or null: it has none, or withholds it. */
  readonly route: LineRoute | null;
  /** What the PLAN view shows. Null or left out: the sender steps through no plan. */
  readonly review?: LineReview | null;
}

/** A message as it arrived. A receiver tells a new one from the one before by its number. */
export interface ReceivedMessage {
  readonly sequence: number;
  readonly message: GpsLineMessage;
}

/**
 * What the sending side does.
 *   off      nothing: no GPS in the tray, or one that is switched off or still starting
 *   sending  a message a second
 *   failed   the line is broken, whatever the GPS does
 */
export type TransmitState = 'off' | 'sending' | 'failed';

/** The end of the line a GPS is wired to. */
export interface GpsLineSender {
  /** Put a message on the line. */
  send(message: GpsLineMessage): void;
  /** The sender falls silent: it was switched off, or its output failed. */
  silence(): void;
}

/** The end of the line a display is wired to. */
export interface GpsLineReceiver {
  /** The last message that arrived, however long ago, or null when none ever has. */
  readonly last: ReceivedMessage | null;
}

export class GpsLine implements GpsLineSender, GpsLineReceiver {
  private received: ReceivedMessage | null = null;
  private sequence = 0;
  private sending = false;
  private broken = false;

  get last(): ReceivedMessage | null {
    return this.received;
  }

  get state(): TransmitState {
    if (this.broken) return 'failed';
    return this.sending ? 'sending' : 'off';
  }

  /** How many messages have arrived since the line was made. */
  get count(): number {
    return this.sequence;
  }

  send(message: GpsLineMessage): void {
    this.sending = true;
    if (this.broken) return;
    this.sequence += 1;
    this.received = { sequence: this.sequence, message };
  }

  silence(): void {
    this.sending = false;
  }

  /** Break the line, or mend it. Nothing arrives over a broken line; what had arrived before stays what it was. */
  setBroken(broken: boolean): void {
    this.broken = broken;
  }
}
