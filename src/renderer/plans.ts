/**
 * The flight plan files page: a flight plan that another program made is read
 * into the unit, and a plan of the unit is written as a file for X-Plane or
 * for MSFS. It is a display like any other (it talks to the unit over the
 * display link), so it works in the desktop application's own window and in a
 * browser alike.
 *
 * It only carries. A file that is chosen is sent to the unit as it is, and the
 * unit reads it and says what came of it; a file that is written is made by
 * the unit and saved here. The page knows nothing of the formats.
 *
 * Everything shown comes from outside this page (the unit, and through it a
 * file from anywhere), so it is put on the page as text, never as markup.
 */

import { MAX_DISPLAY_MESSAGE_BYTES } from '../core/display-protocol.ts';
import type { ImportTarget, PlansPanelState, PlansRequest, PlansResult, PlanSummary } from '../core/fpl/files-panel.ts';
import { CRUISE_MAX_FT } from '../core/fpl/files-panel.ts';
import type { PlanId } from '../core/fpl/plans.ts';
import type { WrittenFormat } from '../core/fpl/portable.ts';
import { PLAN_FILE_LIMIT, WRITTEN_FORMATS } from '../core/fpl/portable.ts';
import { UnitLink, unitSocketUrl } from './link.ts';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`the page has no element "${id}"`);
  return found as T;
}

const unitLost = element('unit-lost');
const importForm = element<HTMLFormElement>('import');
const fileInput = element<HTMLInputElement>('file');
const storedTitle = element('stored-title');
const storedDetail = element('stored-detail');
const activeDetail = element('active-detail');
const importError = element('import-error');
const readButton = element<HTMLButtonElement>('read');
const importResult = element('import-result');
const importSummary = element('import-summary');
const importNotes = element('import-notes');
const exportForm = element<HTMLFormElement>('export');
const planSelect = element<HTMLSelectElement>('plan');
const cruiseFields = element('cruise-fields');
const cruiseInput = element<HTMLInputElement>('cruise');
const exportError = element('export-error');
const writeButton = element<HTMLButtonElement>('write');
const exportResult = element('export-result');
const exportSummary = element('export-summary');
const exportNotes = element('export-notes');
const download = element<HTMLAnchorElement>('download');
const plansBody = element<HTMLTableElement>('plans').tBodies[0] as HTMLTableSectionElement;

const targets = [...importForm.querySelectorAll<HTMLInputElement>('input[name="target"]')];
const formats = [...exportForm.querySelectorAll<HTMLInputElement>('input[name="format"]')];

/** How long the unit is given to answer before the page stops waiting. It answers at once; this is for a link that drops in between. */
const ANSWER_MS = 10_000;
/** What a message is longer than the file in it, at most: the words around it, and the file's name. */
const MESSAGE_OVERHEAD_BYTES = 512;

let latest: PlansPanelState | null = null;
let live = false;
let nextId = 1;
/** The request that is waiting for its answer, by kind. An answer to anything else is not ours. */
const waiting: { import: number | null; export: number | null } = { import: null, export: null };
const timers: { import: ReturnType<typeof setTimeout> | null; export: ReturnType<typeof setTimeout> | null } = { import: null, export: null };
/** The file that was written last, kept so that it can be saved again. */
let savedUrl: string | null = null;

function whereTo(plan: PlanSummary): string {
  return plan.destination === '' ? plan.origin : `${plan.origin} to ${plan.destination}`;
}

function waypointCount(count: number): string {
  return `${count} waypoint${count === 1 ? '' : 's'}`;
}

function planName(plan: PlanId): string {
  return plan === 'active' ? 'the active flight plan' : `flight plan ${plan}`;
}

function show(error: HTMLElement, message: string | null): void {
  error.textContent = message ?? '';
  error.hidden = message === null;
}

function list(target: HTMLElement, notes: readonly string[]): void {
  target.replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement('li');
      item.textContent = note;
      return item;
    }),
  );
  target.hidden = notes.length === 0;
}

function result(box: HTMLElement, summary: HTMLElement, notes: HTMLElement, ok: boolean, text: string, said: readonly string[]): void {
  box.hidden = false;
  box.classList.toggle('refused', !ok);
  summary.textContent = text;
  list(notes, said);
}

// ------------------------------------------------------------------- render

/** The buttons follow what is waiting and whether there is a unit to ask. */
function enable(): void {
  readButton.disabled = !live || waiting.import !== null;
  writeButton.disabled = !live || waiting.export !== null || planSelect.options.length === 0;
}

function render(state: PlansPanelState): void {
  latest = state;

  // Where a file that is read goes.
  const [stored, active] = targets;
  if (stored !== undefined) {
    stored.disabled = state.nextFree === null;
    storedTitle.textContent = state.nextFree === null ? 'A stored flight plan' : `Stored flight plan ${state.nextFree}`;
    storedDetail.textContent = state.nextFree === null ? 'All the unit\'s stored flight plans are in use. Erase one on the unit first.' : 'The lowest number that is free.';
  }
  if (active !== undefined) {
    active.disabled = !state.powered;
    activeDetail.textContent = !state.powered
      ? 'The unit is switched off, and has no active flight plan then.'
      : state.active === null
        ? 'It is empty now.'
        : `It takes the place of what the active flight plan holds: ${whereTo(state.active)}.`;
  }
  // A choice that can no longer be made gives way to the other.
  const chosen = targets.find((radio) => radio.checked);
  if (chosen?.disabled) {
    const other = targets.find((radio) => !radio.disabled);
    if (other) other.checked = true;
  }

  // The plans there are to write, and the same as a list.
  const plans: Array<{ value: string; label: string; plan: PlanSummary }> = [];
  if (state.active !== null) plans.push({ value: 'active', label: 'Active flight plan', plan: state.active });
  for (const plan of state.stored) plans.push({ value: String(plan.number), label: `Flight plan ${plan.number}`, plan });

  const wanted = planSelect.value;
  const shown = [...planSelect.options].map((option) => `${option.value}\n${option.textContent ?? ''}`).join('\n');
  const options = plans.map(({ value, label, plan }) => ({ value, text: `${label}: ${whereTo(plan)}, ${waypointCount(plan.waypoints)}` }));
  // Drawn again only when it has changed: a list that is replaced while it is open closes under the hand.
  if (shown !== options.map((option) => `${option.value}\n${option.text}`).join('\n')) {
    planSelect.replaceChildren(
      ...options.map(({ value, text }) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        return option;
      }),
    );
    if (options.some((option) => option.value === wanted)) planSelect.value = wanted;
  }
  planSelect.disabled = plans.length === 0;

  plansBody.replaceChildren(
    ...(plans.length === 0
      ? [row('', 'The unit has no flight plan yet.')]
      : plans.map(({ value, plan }) => row(value === 'active' ? 'Active' : value, `${whereTo(plan)}, ${waypointCount(plan.waypoints)}`))),
  );
  enable();
}

function row(label: string, value: string): HTMLTableRowElement {
  const line = document.createElement('tr');
  const head = document.createElement('th');
  head.scope = 'row';
  head.textContent = label;
  const cell = document.createElement('td');
  cell.textContent = value;
  line.append(head, cell);
  return line;
}

// ------------------------------------------------------------------ asking

/** Send a request and wait for its answer. Says why if it could not be sent. */
function ask(kind: 'import' | 'export', request: PlansRequest, error: HTMLElement): void {
  if (!link.askPlans(request)) {
    show(error, 'There is no link to the unit just now. Try again in a moment.');
    return;
  }
  waiting[kind] = request.id;
  const timer = timers[kind];
  if (timer !== null) clearTimeout(timer);
  timers[kind] = setTimeout(() => {
    if (waiting[kind] !== request.id) return;
    waiting[kind] = null;
    show(error, 'The unit did not answer. Look at the list below to see whether the plan is there, and try again if it is not.');
    enable();
  }, ANSWER_MS);
  enable();
}

function answered(answer: PlansResult): void {
  if (waiting[answer.kind] !== answer.id) return;
  waiting[answer.kind] = null;
  const timer = timers[answer.kind];
  if (timer !== null) clearTimeout(timer);
  timers[answer.kind] = null;

  if (answer.kind === 'import') {
    if (answer.ok) {
      const plan = `${planName(answer.plan).replace(/^./, (first) => first.toUpperCase())}: ${answer.destination === '' ? answer.origin : `${answer.origin} to ${answer.destination}`}, ${waypointCount(answer.waypoints)}.`;
      result(importResult, importSummary, importNotes, true, `${plan} Read from an ${answer.fileKind}.`, answer.notes);
      importForm.reset();
      if (latest !== null) render(latest);
    } else {
      result(importResult, importSummary, importNotes, false, answer.reason, []);
    }
  } else if (answer.ok) {
    save(answer.name, answer.text);
    result(exportResult, exportSummary, exportNotes, true, `Written as ${answer.name}.`, answer.notes);
  } else {
    download.hidden = true;
    result(exportResult, exportSummary, exportNotes, false, answer.reason, []);
  }
  enable();
}

/** Hand the file to the browser to save, and keep it so that it can be saved again. */
function save(name: string, text: string): void {
  if (savedUrl !== null) URL.revokeObjectURL(savedUrl);
  savedUrl = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
  download.href = savedUrl;
  download.download = name;
  download.textContent = `Save ${name} again`;
  download.hidden = false;
  download.click();
}

importForm.addEventListener('submit', (event) => {
  event.preventDefault();
  show(importError, null);
  const file = fileInput.files?.[0];
  if (!file) return show(importError, 'Choose a file first.');
  // A file far too large to be a flight plan is not read into memory to find that out.
  if (file.size > 4 * PLAN_FILE_LIMIT) return show(importError, `That file is ${file.size.toLocaleString('en-US')} bytes. A flight plan file is much smaller.`);
  const target: ImportTarget = targets.find((radio) => radio.checked)?.value === 'active' ? 'active' : 'stored';
  const id = nextId++;
  void file.text().then(
    (text) => {
      const request: PlansRequest = { action: 'import', id, name: file.name.replace(/[^\x20-\x7e]/g, '_').slice(0, 120) || 'a file', text, target };
      // The unit's link takes one message of a limited length, and a longer one would end the link.
      const bytes = new TextEncoder().encode(JSON.stringify(request)).length;
      if (text.length > PLAN_FILE_LIMIT || bytes > MAX_DISPLAY_MESSAGE_BYTES - MESSAGE_OVERHEAD_BYTES) {
        return show(importError, `That file is too long to be sent to the unit (${text.length.toLocaleString('en-US')} characters). A flight plan file of a hundred waypoints is well within what it takes.`);
      }
      ask('import', request, importError);
    },
    () => show(importError, 'The file could not be read from this computer.'),
  );
});

function selectedFormat(): WrittenFormat {
  const value = formats.find((radio) => radio.checked)?.value;
  return WRITTEN_FORMATS.find((format) => format === value) ?? 'fms';
}

function showCruise(): void {
  cruiseFields.hidden = selectedFormat() === 'fms';
  show(exportError, null);
}

exportForm.addEventListener('submit', (event) => {
  event.preventDefault();
  show(exportError, null);
  const value = planSelect.value;
  if (value === '') return show(exportError, 'The unit has no flight plan to write.');
  const plan: PlanId = value === 'active' ? 'active' : Number(value);
  const format = selectedFormat();
  const typed = cruiseInput.value.trim();
  let cruiseFt: number | null = null;
  if (format !== 'fms' && typed !== '') {
    cruiseFt = Number(typed);
    if (!/^\d{1,5}$/.test(typed) || cruiseFt > CRUISE_MAX_FT) return show(exportError, `The cruising altitude is a number of feet up to ${CRUISE_MAX_FT.toLocaleString('en-US')}, such as 35000. Leave it empty to set it in MSFS.`);
  }
  ask('export', { action: 'export', id: nextId++, plan, format, cruiseFt }, exportError);
});

// ------------------------------------------------------------------- wiring

const link = new UnitLink(unitSocketUrl(window.location));
link.onStatus((status) => {
  live = status === 'live';
  unitLost.hidden = status === 'live' || status === 'connecting';
  if (status === 'refused') unitLost.textContent = 'The unit refused this page. Reload it.';
  enable();
});
link.watchPlans(render, answered);
link.connect();

for (const radio of formats) radio.addEventListener('change', showCruise);
showCruise();
enable();

// For the application's own end-to-end check, which has no other way to see what this page shows.
(globalThis as { unsxlsPlans?: unknown }).unsxlsPlans = {
  get state(): PlansPanelState | null {
    return latest;
  },
  get waiting(): typeof waiting {
    return waiting;
  },
};
