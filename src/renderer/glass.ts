/**
 * Draws a ScreenModel onto the canvas that sits over the bezel's display glass.
 *
 * All drawing is done in bezel-image pixels; one transform maps those onto the
 * canvas whatever size the window is, so nothing here depends on the window.
 */

import type { Color, ScreenModel, Span } from '../core/cdu/screen.ts';
import { LSK_PER_SIDE } from '../core/cdu/screen.ts';
import { drawGlyph } from './font.ts';
import type { Skin } from './skin.ts';

/** On for 300 ms of every 500 ms: the flash rhythm for refused entries and new messages. */
const FLASH_PERIOD_MS = 500;
const FLASH_ON_MS = 300;
/** Text cursor in the scratchpad while the PC keyboard is captured. */
const CARET_PERIOD_MS = 1000;

/** State that belongs to one display and never travels to or from the unit. */
export interface DisplayLocalState {
  /** This display has captured its PC keyboard. */
  keyboardEntry: boolean;
}

const SCRATCHPAD_IDLE = '#55595e';
const SCRATCHPAD_ACTIVE = '#5fb8f2';

export class GlassRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly skin: Skin;
  /**
   * The few lengths below that are not in the skin (padding, bracket size, line widths) were
   * chosen on a bezel picture 1280 pixels wide. This is one such pixel in the skin's own
   * coordinates, so that they keep their proportion on a picture of any size.
   */
  private readonly unit: number;
  private scale = 1;

  constructor(canvas: HTMLCanvasElement, skin: Skin) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2D canvas is not available');
    this.canvas = canvas;
    this.ctx = ctx;
    this.skin = skin;
    this.unit = skin.size[0] / 1280;
    this.resize();
  }

  /** Match the canvas's pixel size to its on-screen size. Returns true if it changed. */
  resize(): boolean {
    const box = this.canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(box.width * ratio));
    const height = Math.max(1, Math.round(box.height * ratio));
    const changed = this.canvas.width !== width || this.canvas.height !== height;
    if (changed) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.scale = this.canvas.width / this.skin.glass.rect[2];
    return changed;
  }

  draw(screen: ScreenModel, timeMs: number, local: DisplayLocalState = { keyboardEntry: false }): void {
    const { ctx, skin } = this;
    const [gx, gy, gw, gh] = skin.glass.rect;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    // From here on, coordinates are bezel-image pixels.
    ctx.setTransform(this.scale, 0, 0, this.scale, -gx * this.scale, -gy * this.scale);

    // The glass itself. This also covers the sample page painted into the bezel picture.
    ctx.globalAlpha = 1;
    ctx.fillStyle = skin.glass.color;
    roundedRect(ctx, gx, gy, gw, gh, skin.glass.radius);
    ctx.fill();

    if (screen.power === 'off') return;

    ctx.globalAlpha = 0.3 + 0.7 * screen.brightness;
    const flashOn = timeMs % FLASH_PERIOD_MS < FLASH_ON_MS;

    screen.rows.forEach((row, index) => {
      for (const span of row.spans) {
        if (span.flash && !flashOn) continue;
        this.drawSpan(span, index + 1);
      }
    });

    this.drawMarkers(screen);
    this.drawScratchpad(screen, timeMs, local.keyboardEntry);
    ctx.globalAlpha = 1;
  }

  // ------------------------------------------------------------------ layout

  private get cellWidth(): number {
    const t = this.skin.text;
    return (t.right - t.left) / t.cols;
  }

  /** Vertical centre of a text line (1..10). Lines sit in pairs, one pair per LSK. */
  private rowCenterY(row: number): number {
    const t = this.skin.text;
    const pair = Math.floor((row - 1) / 2);
    const lsk = t.lskY[pair] ?? 0;
    const half = t.pairPitch / 2;
    return lsk + t.pairOffsetY + ((row - 1) % 2 === 0 ? -half : half);
  }

  private pairCenterY(lskIndex: number): number {
    const t = this.skin.text;
    return (t.lskY[lskIndex] ?? 0) + t.pairOffsetY;
  }

  private color(name: Color): string {
    return this.skin.colors[name] ?? '#ffffff';
  }

  // ----------------------------------------------------------------- drawing

  private drawSpan(span: Span, row: number): void {
    const { ctx, skin } = this;
    const t = skin.text;
    const cell = this.cellWidth;
    const cy = this.rowCenterY(row);
    const glyphW = cell * t.glyphWidthRatio;
    const stroke = t.capHeight * t.strokeRatio;
    const left = t.left + span.col * cell;

    if (span.inverse) {
      // The cursor: a filled box in the span's colour with the text knocked out of it.
      // It is exactly one line tall, so a cursor over the two lines of a pair
      // (latitude and longitude) reads as one box.
      const pad = 3 * this.unit;
      ctx.fillStyle = this.color(span.color);
      ctx.fillRect(left - pad, cy - t.pairPitch / 2, span.text.length * cell + pad * 2, t.pairPitch + 0.5);
      ctx.strokeStyle = skin.glass.color;
    } else {
      ctx.strokeStyle = this.color(span.color);
    }

    for (let i = 0; i < span.text.length; i++) {
      const char = span.text[i];
      if (char === undefined || char === ' ') continue;
      drawGlyph(ctx, char, left + (i + 0.5) * cell, cy, glyphW, t.capHeight, stroke);
    }
  }

  private drawMarkers(screen: ScreenModel): void {
    const { ctx, skin } = this;
    const t = skin.text;
    const h = t.markerHeight;
    const w = h * 0.62;
    const stroke = Math.max(2 * this.unit, h * 0.17);
    ctx.strokeStyle = this.color('white');
    for (let i = 0; i < LSK_PER_SIDE; i++) {
      const y = this.pairCenterY(i);
      if (screen.markers.left[i]) drawGlyph(ctx, '<', t.markerLeftX, y, w, h, stroke);
      if (screen.markers.right[i]) drawGlyph(ctx, '>', t.markerRightX, y, w, h, stroke);
    }
  }

  /**
   * The scratchpad strip below line 10 (a UNS-XLS addition). It shows the entry
   * buffer, or a short notice, between two brackets; the brackets turn blue and
   * a caret blinks while the PC keyboard is captured.
   */
  private drawScratchpad(screen: ScreenModel, timeMs: number, keyboardEntry: boolean): void {
    const { ctx, skin } = this;
    const sp = skin.scratchpad;
    const pad = screen.scratchpad;
    const cap = sp.capHeight;
    const pitch = this.cellWidth * (cap / skin.text.capHeight);
    const glyphW = pitch * skin.text.glyphWidthRatio;
    const stroke = cap * skin.text.strokeRatio;
    const cy = sp.centerY;
    const accent = keyboardEntry ? SCRATCHPAD_ACTIVE : SCRATCHPAD_IDLE;

    // Brackets at each end, so the entry line is visible even when empty.
    const u = this.unit;
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2 * u;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const top = cy - cap / 2 - 3 * u;
    const bottom = cy + cap / 2 + 3 * u;
    const lx = sp.textLeft - 14 * u;
    const rx = sp.textRight + 14 * u;
    ctx.beginPath();
    ctx.moveTo(lx + 7 * u, top);
    ctx.lineTo(lx, top);
    ctx.lineTo(lx, bottom);
    ctx.lineTo(lx + 7 * u, bottom);
    ctx.moveTo(rx - 7 * u, top);
    ctx.lineTo(rx, top);
    ctx.lineTo(rx, bottom);
    ctx.lineTo(rx - 7 * u, bottom);
    ctx.stroke();

    const text = pad.message ?? pad.text;
    ctx.strokeStyle = this.color(pad.message ? 'yellow' : 'white');
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === undefined || char === ' ') continue;
      drawGlyph(ctx, char, sp.textLeft + (i + 0.5) * pitch, cy, glyphW, cap, stroke);
    }

    if (!keyboardEntry) return;

    // "KBD" tag at the right end.
    const tag = 'KBD';
    const tagCap = cap * 0.62;
    const tagPitch = pitch * 0.62;
    const tagRight = sp.textRight;
    ctx.strokeStyle = accent;
    for (let i = 0; i < tag.length; i++) {
      const char = tag[i];
      if (char === undefined) continue;
      const x = tagRight - (tag.length - i - 0.5) * tagPitch;
      drawGlyph(ctx, char, x, cy, tagPitch * skin.text.glyphWidthRatio, tagCap, tagCap * skin.text.strokeRatio);
    }

    // Blinking caret after the last typed character (not while a notice is shown).
    if (!pad.message && timeMs % CARET_PERIOD_MS < CARET_PERIOD_MS / 2) {
      const x = sp.textLeft + pad.text.length * pitch + pitch * 0.12;
      ctx.fillStyle = accent;
      ctx.fillRect(x, cy - cap / 2, pitch * 0.72, cap);
    }
  }
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}
