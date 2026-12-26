/** Light-surface SGR background adaptation for programs running fixed dark fills.
 *
 * Any program (not specific to one app) can hardcode dark truecolor backgrounds
 * (`48;2;r;g;b`), bypassing xterm's ANSI palette, which clashes with a light
 * terminal surface. When the active surface background is light, this filter
 * lifts dark fills into a hue-preserving pastel band using pure HSL math — with
 * NO hardcoded per-app palette tables and NO foreground rewriting (foreground
 * legibility is left to xterm's per-cell minimumContrastRatio). On dark surfaces
 * it is a zero-copy pass-through.
 */

const isDigitOrSemi = (b: number) => (b >= 48 && b <= 57) || b === 59;
const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

/**
 * Map one dark truecolor background fill to its light-surface counterpart.
 * - Only dark fills (HSL lightness in [0.05, 0.35)) are lifted to L=0.90; pure or
 *   near-black fills (L<0.05) and already-light fills (L>=0.35) are left alone,
 *   which makes the transform idempotent.
 * - Hue and saturation are preserved (saturation softly capped at 0.85) so any
 *   hue (green diff, red diff, blue highlight, etc.) maps to a pastel of the same
 *   hue. Neutral grays (saturation ~0) naturally map to a neutral light gray.
 */
export function mapLightSurfaceBg(
  r: number,
  g: number,
  b: number,
): [number, number, number] | null {
  const rn = r / 255,
    gn = g / 255,
    bn = b / 255,
    max = Math.max(rn, gn, bn),
    min = Math.min(rn, gn, bn),
    l = (max + min) / 2,
    d = max - min;
  if (l < 0.05 || l >= 0.35) return null;
  let h = 0,
    s = 0;
  if (d > 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s2 = Math.min(s, 0.85),
    l2 = 0.9,
    c = (1 - Math.abs(2 * l2 - 1)) * s2,
    hp = h / 60,
    x = c * (1 - Math.abs((hp % 2) - 1)),
    m = l2 - c / 2;
  let r2 = 0,
    g2 = 0,
    b2 = 0;
  if (hp < 1) {
    r2 = c;
    g2 = x;
  } else if (hp < 2) {
    r2 = x;
    g2 = c;
  } else if (hp < 3) {
    g2 = c;
    b2 = x;
  } else if (hp < 4) {
    g2 = x;
    b2 = c;
  } else if (hp < 5) {
    r2 = x;
    b2 = c;
  } else {
    r2 = c;
    b2 = x;
  }
  return [clampByte((r2 + m) * 255), clampByte((g2 + m) * 255), clampByte((b2 + m) * 255)];
}

/**
 * Rewrite only mapped `48;2;r;g;b` parameters inside a plain numeric SGR list.
 * Extended-color groups (`38;2`/`48;2`/`58;2` with 3 channels and `38;5`/`48;5`/
 * `58;5` with 1 palette index) are consumed as whole units so neither foreground
 * RGB channels nor palette indices can be misread as background parameters.
 */
export function adaptSgrParams(params: string): string | null {
  if (!params || params.indexOf("48") === -1) return null;
  for (let i = 0; i < params.length; i++) {
    if (!isDigitOrSemi(params.charCodeAt(i))) return null;
  }
  const tokens = params.split(";");
  let changed = false;
  for (let i = 0; i < tokens.length; i++) {
    const kind = tokens[i]!;
    if (kind !== "38" && kind !== "48" && kind !== "58") continue;
    const mode = tokens[i + 1];
    if (mode === "5" && i + 2 < tokens.length) {
      i += 2; // Skip 256-color index (even if its value is "48").
      continue;
    }
    if (mode !== "2" || i + 4 >= tokens.length) continue;
    const rs = tokens[i + 2]!,
      gs = tokens[i + 3]!,
      bs = tokens[i + 4]!;
    if (rs && gs && bs) {
      const r = Number(rs),
        g = Number(gs),
        b = Number(bs);
      if (r <= 255 && g <= 255 && b <= 255 && kind === "48") {
        const next = mapLightSurfaceBg(r, g, b);
        if (next) {
          tokens[i + 2] = String(next[0]);
          tokens[i + 3] = String(next[1]);
          tokens[i + 4] = String(next[2]);
          changed = true;
        }
      }
    }
    i += 4; // Consume all three RGB channels of this extended color.
  }
  return changed ? tokens.join(";") : null;
}

const concatBytes = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

const textEncoder = new TextEncoder();
const ESC = 27,
  BEL = 7,
  MODE_GROUND = 0,
  MODE_OSC = 2,
  MODE_STR = 3;
const isCsiParamByte = (b: number) => b >= 0x20 && b <= 0x3f;
// In VT510/xterm CSI parsing, embedded C0 controls (all except CAN/SUB/ESC) and DEL
// are executed or ignored WITHOUT terminating the CSI.
const skipsInCsi = (b: number) => b < 0x18 || (b >= 0x1c && b < 0x20) || b === 0x7f;
const isStringOpener = (b: number) => b === 80 || b === 88 || b === 94 || b === 95; // DCS, SOS, PM, APC (ESC P / X / ^ / _)

/**
 * Incremental byte-stream filter safe across arbitrary chunk boundaries.
 * Only complete plain `CSI <digits;...> m` sequences are candidates; string
 * payloads (OSC hyperlinks/clipboard/titles, DCS, Kitty-graphics APC, etc.) are
 * passed through verbatim with O(1) extra memory and never scanned as SGR.
 */
export class LightSgrAdapter {
  private carry = new Uint8Array(0);
  private mode: number = MODE_GROUND;
  public enabled: boolean;
  constructor(enabled: boolean) {
    this.enabled = enabled;
  }

  push(bytes: Uint8Array): Uint8Array {
    if (!this.enabled) {
      this.mode = MODE_GROUND;
      if (!this.carry.length) return bytes;
      const out = concatBytes(this.carry, bytes);
      this.carry = new Uint8Array(0);
      return out;
    }
    const buf = this.carry.length ? concatBytes(this.carry, bytes) : bytes;
    this.carry = new Uint8Array(0);
    if (this.mode === MODE_GROUND && buf.indexOf(ESC) === -1) return buf;

    const parts: Uint8Array[] = [];
    let mark = 0,
      i = 0,
      changed = false,
      mode = this.mode;

    const holdTail = (from: number, nextMode: number) => {
      parts.push(buf.subarray(mark, from));
      this.carry = buf.slice(from);
      mark = buf.length;
      mode = nextMode;
      i = buf.length;
    };
    const finish = () => {
      parts.push(buf.subarray(mark));
      if (!changed && this.carry.length === 0) return buf;
      const total = parts.reduce((n, p) => n + p.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.length;
      }
      return out;
    };

    while (i < buf.length) {
      if (mode !== MODE_GROUND) {
        // Inside an OSC/DCS/APC string: pass payload through verbatim with O(1)
        // extra memory. Never scan for BEL past the next ESC — searching the whole
        // remaining buffer per OSC would be O(N^2) on ESC-ST-terminated strings.
        const j = buf.indexOf(ESC, i);
        const limit = j === -1 ? buf.length : j;
        if (mode === MODE_OSC) {
          let p = i;
          while (p < limit && buf[p] !== BEL) p++;
          if (p < limit) {
            i = p + 1; // BEL terminator consumed verbatim.
            mode = MODE_GROUND;
            continue;
          }
        }
        if (j === -1) {
          i = buf.length;
          break;
        }
        if (j + 1 >= buf.length) {
          holdTail(j, MODE_GROUND); // Trailing ESC inside string may begin ST.
          break;
        }
        if (buf[j + 1] === 92 /* \ */) {
          i = j + 2; // ST terminator consumed verbatim.
          mode = MODE_GROUND;
          continue;
        }
        i = j; // ESC aborts the string and starts a new escape sequence.
        mode = MODE_GROUND;
        continue;
      }

      const j = buf.indexOf(ESC, i);
      if (j === -1) {
        i = buf.length;
        break;
      }
      if (j + 1 >= buf.length) {
        holdTail(j, MODE_GROUND);
        break;
      }
      const next = buf[j + 1]!;
      if (next === 93 /* ] OSC */) {
        i = j + 2;
        mode = MODE_OSC;
        continue;
      }
      if (isStringOpener(next)) {
        i = j + 2;
        mode = MODE_STR;
        continue;
      }
      if (next !== 91 /* [ CSI */) {
        // Leave untouched; re-examine immediately if the next byte is itself ESC
        // or a C0 control (BEL/CR/CAN) that aborts an escape sequence.
        i = next < 0x20 ? j + 1 : j + 2;
        continue;
      }

      let k = j + 2;
      while (k < buf.length && (isCsiParamByte(buf[k]!) || skipsInCsi(buf[k]!))) k++;
      if (k >= buf.length) {
        if (buf.length - j > 256) {
          i = k; // Oversized/non-standard CSI: pass through raw.
          continue;
        }
        holdTail(j, MODE_GROUND); // Incomplete CSI: re-examine whole CSI next chunk.
        break;
      }
      const fin = buf[k]!;
      if (fin === 24 || fin === 26) {
        i = k + 1; // CAN/SUB abort CSI and return to ground.
        continue;
      }
      if (fin < 0x40 || fin > 0x7e) {
        // Malformed CSI aborted by non-final byte: pass raw, but re-examine an aborting
        // ESC itself so the new escape sequence it starts is never skipped over.
        i = fin === ESC ? k : k + 1;
        continue;
      }
      if (fin === 109 /* m */ && k > j + 2) {
        let plain = true;
        for (let p = j + 2; p < k; p++) {
          if (!isDigitOrSemi(buf[p]!)) {
            plain = false;
            break;
          }
        }
        if (plain) {
          let s = "";
          for (let p = j + 2; p < k; p++) s += String.fromCharCode(buf[p]!);
          const nextParams = adaptSgrParams(s);
          if (nextParams !== null) {
            parts.push(buf.subarray(mark, j));
            parts.push(textEncoder.encode(`\x1b[${nextParams}m`));
            mark = k + 1;
            changed = true;
          }
        }
      }
      i = k + 1;
    }
    this.mode = mode;
    return finish();
  }

  /** Drain any held partial escape sequence without dropping bytes. */
  flush(): Uint8Array {
    const out = this.carry;
    this.carry = new Uint8Array(0);
    this.mode = MODE_GROUND;
    return out;
  }
}
