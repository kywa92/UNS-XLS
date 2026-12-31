/**
 * Key identifiers for the CDU keyboard.
 *
 * The ids match the `keys[].id` entries in a skin's skin.json, so a skin only
 * has to say where each key is; what a key does lives here and in cdu.ts.
 */

export const ALPHA_KEYS = [
  'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
] as const;

export const DIGIT_KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/** Keys that put a character other than a letter or digit into the entry buffer. */
export const SYMBOL_KEYS = ['HASH', 'STAR', 'SP', 'PLUSMINUS'] as const;

/** Display selector keys along the top row (plus HOLD, MSG and direct-to). */
export const SECTION_KEYS = ['NAV', 'VNAV', 'AFIS', 'FPL', 'TERR', 'PLAN', 'HDG', 'TUNE', 'HOLD', 'MSG', 'DTO'] as const;

export const CONTROL_KEYS = ['ON', 'BRT', 'PRV', 'NXT', 'BACK', 'ENTER'] as const;

/** Line select keys: L1..L5 down the left side, R1..R5 down the right side. */
export const LSK_KEYS = ['L1', 'L2', 'L3', 'L4', 'L5', 'R1', 'R2', 'R3', 'R4', 'R5'] as const;

export type AlphaKey = (typeof ALPHA_KEYS)[number];
export type DigitKey = (typeof DIGIT_KEYS)[number];
export type SymbolKey = (typeof SYMBOL_KEYS)[number];
export type SectionKey = (typeof SECTION_KEYS)[number];
export type ControlKey = (typeof CONTROL_KEYS)[number];
export type LskKey = (typeof LSK_KEYS)[number];

export type KeyId = AlphaKey | DigitKey | SymbolKey | SectionKey | ControlKey | LskKey;

export const ALL_KEYS: readonly KeyId[] = [
  ...ALPHA_KEYS, ...DIGIT_KEYS, ...SYMBOL_KEYS, ...SECTION_KEYS, ...CONTROL_KEYS, ...LSK_KEYS,
];

const ALL_KEY_SET: ReadonlySet<string> = new Set<string>(ALL_KEYS);
const SECTION_KEY_SET: ReadonlySet<string> = new Set<string>(SECTION_KEYS);
const LSK_KEY_SET: ReadonlySet<string> = new Set<string>(LSK_KEYS);

export function isKeyId(value: string): value is KeyId {
  return ALL_KEY_SET.has(value);
}

export function isSectionKey(key: KeyId): key is SectionKey {
  return SECTION_KEY_SET.has(key);
}

export function isLskKey(key: KeyId): key is LskKey {
  return LSK_KEY_SET.has(key);
}

/**
 * The character a key types, or null for keys that do not type a fixed
 * character. PLUSMINUS is handled by the CDU itself (it toggles the sign).
 */
export function keyChar(key: KeyId): string | null {
  if (key.length === 1) return key; // A-Z and 0-9 are their own character
  switch (key) {
    case 'HASH': return '#';
    case 'STAR': return '*';
    case 'SP': return ' ';
    default: return null;
  }
}

/** Human-readable name, used for accessibility labels and tooltips. */
export function keyLabel(key: KeyId): string {
  switch (key) {
    case 'HASH': return '#';
    case 'STAR': return '*';
    case 'SP': return 'Space';
    case 'PLUSMINUS': return 'Plus / minus';
    case 'DTO': return 'Direct-to';
    case 'PRV': return 'Previous page';
    case 'NXT': return 'Next page';
    case 'BRT': return 'Brightness';
    case 'ON': return 'Power';
    case 'MSG': return 'Messages';
    case 'TERR': return 'Terrain';
    default:
      if (isLskKey(key)) return `Line select ${key[0] === 'L' ? 'left' : 'right'} ${key[1]}`;
      return key;
  }
}

/** What a physical (PC) keyboard event means to the CDU while keyboard entry mode is on. */
export type KeyboardAction =
  | { kind: 'key'; key: KeyId }
  | { kind: 'char'; char: string }
  | { kind: 'exit' };

export interface KeyboardEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

const NAMED_KEYS: Readonly<Record<string, KeyId>> = {
  Enter: 'ENTER',
  Backspace: 'BACK',
  PageUp: 'PRV',
  PageDown: 'NXT',
  ArrowLeft: 'PRV',
  ArrowRight: 'NXT',
  F1: 'NAV',
  F2: 'VNAV',
  F3: 'AFIS',
  F4: 'FPL',
  F5: 'TERR',
  F6: 'PLAN',
  F7: 'HDG',
  F8: 'TUNE',
  F9: 'HOLD',
  F10: 'MSG',
};

/**
 * Map a physical keyboard event to a CDU action. Returns null for keys the
 * CDU does not use, so the caller can let the browser handle them.
 */
export function keyboardAction(event: KeyboardEventLike): KeyboardAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const k = event.key;
  if (k === 'Escape') return { kind: 'exit' };
  const named = NAMED_KEYS[k];
  if (named) return { kind: 'key', key: named };
  if (k.length !== 1) return null;
  const upper = k.toUpperCase();
  if (upper >= 'A' && upper <= 'Z') return { kind: 'key', key: upper as AlphaKey };
  if (k >= '0' && k <= '9') return { kind: 'key', key: k as DigitKey };
  switch (k) {
    case '#': return { kind: 'key', key: 'HASH' };
    case '*': return { kind: 'key', key: 'STAR' };
    case ' ': return { kind: 'key', key: 'SP' };
    case '+':
    case '-': return { kind: 'char', char: k }; // typed sign goes in directly, no toggling
    default: return null;
  }
}
