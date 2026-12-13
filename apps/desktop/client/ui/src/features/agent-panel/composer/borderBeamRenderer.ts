export interface RgbColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface RoundedRectGeometry {
  readonly width: number;
  readonly height: number;
  readonly outerRadius: number;
  readonly inset: number;
  readonly x0: number;
  readonly y0: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly cornerRadius: number;
  readonly xL: number;
  readonly xR: number;
  readonly yT: number;
  readonly yB: number;
  readonly topLen: number;
  readonly sideLen: number;
  readonly arcLen: number;
  readonly perimeter: number;
}

export interface BeamRenderOptions {
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly dpr: number;
  readonly colors: readonly RgbColor[];
  /** Normalized clockwise phase in [0, 1); 0 places beam centered on the top edge. */
  readonly phase: number;
  readonly dark: boolean;
  readonly preview: boolean;
  readonly reducedMotion: boolean;
}

/** Canvas bleed padding in CSS px so crisp outer rim AA never clips at canvas edges. */
export const BEAM_CANVAS_PAD = 4;

const DEFAULT_FALLBACK_RGB: RgbColor = { r: 99, g: 102, b: 241 };

/**
 * Compute exact arc-length geometry for a rounded rectangle whose stroke centerline
 * sits at `inset` px inside the border-box `(0..width, 0..height)`.
 */
export function computeRoundedRectGeometry(
  width: number,
  height: number,
  outerRadius: number,
  inset = 0.5,
): RoundedRectGeometry {
  const safeW = Math.max(8, width);
  const safeH = Math.max(8, height);
  const clampedOuter = Math.max(2, Math.min(outerRadius, safeW / 2, safeH / 2));
  const innerWidth = Math.max(4, safeW - inset * 2);
  const innerHeight = Math.max(4, safeH - inset * 2);
  const cornerRadius = Math.max(1, Math.min(clampedOuter - inset, innerWidth / 2, innerHeight / 2));
  const x0 = inset;
  const y0 = inset;
  const xL = x0 + cornerRadius;
  const xR = x0 + innerWidth - cornerRadius;
  const yT = y0 + cornerRadius;
  const yB = y0 + innerHeight - cornerRadius;
  const topLen = Math.max(0, innerWidth - cornerRadius * 2);
  const sideLen = Math.max(0, innerHeight - cornerRadius * 2);
  const arcLen = (Math.PI / 2) * cornerRadius;
  const perimeter = topLen * 2 + sideLen * 2 + arcLen * 4;

  return {
    width: safeW,
    height: safeH,
    outerRadius: clampedOuter,
    inset,
    x0,
    y0,
    innerWidth,
    innerHeight,
    cornerRadius,
    xL,
    xR,
    yT,
    yB,
    topLen,
    sideLen,
    arcLen,
    perimeter,
  };
}

/**
 * Compute physical orbit duration (ms) for near-constant arc-length glide velocity
 * across wide composers, narrow sidebars, and 10:1 settings preview pills.
 */
export function computeOrbitDurationMs(perimeter: number): number {
  return Math.max(3200, Math.min(5200, Math.round(perimeter * 2.55)));
}

/**
 * Compute the total feather-to-feather arc length of the traveling beam.
 */
export function computeBeamArcLength(perimeter: number, preview: boolean): number {
  const fraction = preview ? 0.34 : 0.31;
  return Math.min(perimeter * 0.56, Math.max(110, perimeter * fraction));
}

/**
 * Continuous C2-smooth bidirectional bell envelope: exact 0 with zero slope at u=0 and u=1,
 * peaking smoothly at u=0.5. Eliminates all dash-step discontinuities.
 */
export function evaluateBeamEnvelope(u: number, exponent: number): number {
  if (u <= 0 || u >= 1) return 0;
  return Math.pow(Math.sin(Math.PI * u), exponent);
}

/**
 * Sample RGB smoothly along `u` in [0, 1] across the palette color stops.
 */
export function samplePaletteRgb(colors: readonly RgbColor[], u: number): RgbColor {
  if (colors.length === 0) return DEFAULT_FALLBACK_RGB;
  if (colors.length === 1) return colors[0];
  const clamped = Math.max(0, Math.min(1, u));
  const scaled = clamped * (colors.length - 1);
  const idx = Math.min(colors.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = colors[idx];
  const b = colors[idx + 1];
  return {
    r: Math.round(a.r + (b.r - a.r) * frac),
    g: Math.round(a.g + (b.g - a.g) * frac),
    b: Math.round(a.b + (b.b - a.b) * frac),
  };
}

function rgbaString(rgb: RgbColor, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb.r},${rgb.g},${rgb.b},${a.toFixed(4)})`;
}

/** Parse hex, rgb/rgba, or CSS color(srgb ...) strings into integer RGB channels. */
export function parseCssColorToRgb(raw: string): RgbColor | null {
  const s = raw.trim();
  if (!s) return null;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    if (h.length === 3) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(s);
  if (rgbMatch) {
    return {
      r: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1])))),
      g: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2])))),
      b: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3])))),
    };
  }

  const srgbMatch = /^color\(\s*srgb\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)/i.exec(s);
  if (srgbMatch) {
    return {
      r: Math.max(0, Math.min(255, Math.round(Number(srgbMatch[1]) * 255))),
      g: Math.max(0, Math.min(255, Math.round(Number(srgbMatch[2]) * 255))),
      b: Math.max(0, Math.min(255, Math.round(Number(srgbMatch[3]) * 255))),
    };
  }

  return null;
}

/**
 * Resolve palette CSS custom property stops (`var(--composer-beam-*)`, `var(--accent)`, etc.)
 * into concrete RGB tuples against `host`, supporting light/dark/presets and custom OKLCH themes.
 */
export function resolvePaletteStopsToRgb(host: HTMLElement, stops: readonly string[]): RgbColor[] {
  if (
    stops.length === 0 ||
    typeof window === 'undefined' ||
    typeof window.getComputedStyle !== 'function'
  ) {
    return [];
  }
  const computed = window.getComputedStyle(host);
  const canReadProp = typeof computed?.getPropertyValue === 'function';
  let probeEl: HTMLSpanElement | null = null;
  const result: RgbColor[] = [];

  try {
    for (const stop of stops) {
      const varMatch = /^var\(\s*(--[\w-]+)\s*\)$/.exec(stop.trim());
      if (varMatch && canReadProp) {
        const directVal = computed.getPropertyValue(varMatch[1]).trim();
        const directParsed = parseCssColorToRgb(directVal);
        if (directParsed) {
          result.push(directParsed);
          continue;
        }
      }

      const rawParsed = parseCssColorToRgb(stop);
      if (rawParsed) {
        result.push(rawParsed);
        continue;
      }

      // Fallback for CSS expressions like `color-mix(in oklch, ...)` or `oklch(...)`:
      // compute via a zero-size probe attached to `host` so local theme attributes apply.
      let fallbackColor: RgbColor | null = null;
      if (typeof document !== 'undefined') {
        if (!probeEl) {
          probeEl = document.createElement('span');
          probeEl.className = 'closure-composer-beam-probe';
          probeEl.setAttribute('aria-hidden', 'true');
          host.appendChild(probeEl);
        }
        probeEl.style.color = stop;
        const probeComputed = window.getComputedStyle(probeEl);
        const resolved = typeof probeComputed?.color === 'string' ? probeComputed.color : '';
        fallbackColor = parseCssColorToRgb(resolved);
      }

      result.push(fallbackColor ?? DEFAULT_FALLBACK_RGB);
    }
    return result;
  } finally {
    if (probeEl && probeEl.parentNode === host) {
      host.removeChild(probeEl);
    }
  }
}

/** Trace a closed rounded rectangle matching our exact Voronoi corner centers. */
export function traceRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - r);
  ctx.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
  ctx.lineTo(x + r, y + h);
  ctx.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + r);
  ctx.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
  ctx.closePath();
}

interface VoronoiSegment {
  readonly kind: 'linear' | 'conic';
  readonly sStart: number;
  readonly sEnd: number;
  readonly rx: number;
  readonly ry: number;
  readonly rw: number;
  readonly rh: number;
  // For linear: (x0, y0) -> (x1, y1). For conic: center (x0, y0), startAngle = x1.
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function buildVoronoiSegments(geom: RoundedRectGeometry, dpr: number): VoronoiSegment[] {
  const pad = BEAM_CANVAS_PAD;
  const snap = (v: number) => Math.round((v + pad) * dpr) / dpr - pad;

  const minX = -pad;
  const maxX = geom.width + pad;
  const minY = -pad;
  const maxY = geom.height + pad;

  let sxL = snap(geom.xL);
  let sxR = snap(geom.xR);
  if (sxR < sxL) {
    const mid = snap((geom.xL + geom.xR) / 2);
    sxL = mid;
    sxR = mid;
  }

  let syT = snap(geom.yT);
  let syB = snap(geom.yB);
  const sMidY = snap((geom.yT + geom.yB) / 2);
  if (syB < syT) {
    syT = sMidY;
    syB = sMidY;
  }

  const s0 = 0;
  const s1 = s0 + geom.topLen;
  const s2 = s1 + geom.arcLen;
  const s3 = s2 + geom.sideLen;
  const s4 = s3 + geom.arcLen;
  const s5 = s4 + geom.topLen;
  const s6 = s5 + geom.arcLen;
  const s7 = s6 + geom.sideLen;
  const s8 = s7 + geom.arcLen;

  const segments: VoronoiSegment[] = [];

  if (geom.topLen > 0.01 && sxR > sxL) {
    segments.push({
      kind: 'linear',
      sStart: s0,
      sEnd: s1,
      rx: sxL,
      ry: minY,
      rw: sxR - sxL,
      rh: sMidY - minY,
      x0: geom.xL,
      y0: 0,
      x1: geom.xR,
      y1: 0,
    });
  }

  segments.push({
    kind: 'conic',
    sStart: s1,
    sEnd: s2,
    rx: sxR,
    ry: minY,
    rw: maxX - sxR,
    rh: syT - minY,
    x0: geom.xR,
    y0: geom.yT,
    x1: -Math.PI / 2,
    y1: 0,
  });

  if (geom.sideLen > 0.01 && syB > syT) {
    segments.push({
      kind: 'linear',
      sStart: s2,
      sEnd: s3,
      rx: sxR,
      ry: syT,
      rw: maxX - sxR,
      rh: syB - syT,
      x0: 0,
      y0: geom.yT,
      x1: 0,
      y1: geom.yB,
    });
  }

  segments.push({
    kind: 'conic',
    sStart: s3,
    sEnd: s4,
    rx: sxR,
    ry: syB,
    rw: maxX - sxR,
    rh: maxY - syB,
    x0: geom.xR,
    y0: geom.yB,
    x1: 0,
    y1: 0,
  });

  if (geom.topLen > 0.01 && sxR > sxL) {
    segments.push({
      kind: 'linear',
      sStart: s4,
      sEnd: s5,
      rx: sxL,
      ry: sMidY,
      rw: sxR - sxL,
      rh: maxY - sMidY,
      x0: geom.xR,
      y0: 0,
      x1: geom.xL,
      y1: 0,
    });
  }

  segments.push({
    kind: 'conic',
    sStart: s5,
    sEnd: s6,
    rx: minX,
    ry: syB,
    rw: sxL - minX,
    rh: maxY - syB,
    x0: geom.xL,
    y0: geom.yB,
    x1: Math.PI / 2,
    y1: 0,
  });

  if (geom.sideLen > 0.01 && syB > syT) {
    segments.push({
      kind: 'linear',
      sStart: s6,
      sEnd: s7,
      rx: minX,
      ry: syT,
      rw: sxL - minX,
      rh: syB - syT,
      x0: 0,
      y0: geom.yB,
      x1: 0,
      y1: geom.yT,
    });
  }

  segments.push({
    kind: 'conic',
    sStart: s7,
    sEnd: s8,
    rx: minX,
    ry: minY,
    rw: sxL - minX,
    rh: syT - minY,
    x0: geom.xL,
    y0: geom.yT,
    x1: Math.PI,
    y1: 0,
  });

  return segments;
}

function segmentIntersectsBeam(
  sStart: number,
  sEnd: number,
  tailS: number,
  beamLen: number,
  perimeter: number,
): boolean {
  const bStart = tailS;
  const bEnd = tailS + beamLen;
  if (sEnd >= bStart && sStart <= bEnd) return true;
  if (bEnd > perimeter && sStart <= bEnd - perimeter) return true;
  return false;
}

function collectSampleFractions(
  segStart: number,
  segEnd: number,
  tailS: number,
  beamLen: number,
  perimeter: number,
  denseSteps: number,
): number[] {
  const segLen = segEnd - segStart;
  if (segLen <= 0) return [0, 1];
  const pts = new Set<number>([0, 1]);

  const addWindow = (winStart: number, winEnd: number) => {
    const oStart = Math.max(segStart, winStart);
    const oEnd = Math.min(segEnd, winEnd);
    if (oEnd < oStart) return;
    const t0 = (oStart - segStart) / segLen;
    const t1 = (oEnd - segStart) / segLen;
    pts.add(t0);
    pts.add(t1);
    const steps = Math.max(4, Math.ceil((t1 - t0) * denseSteps));
    for (let i = 1; i < steps; i++) {
      pts.add(t0 + ((t1 - t0) * i) / steps);
    }
  };

  addWindow(tailS, tailS + beamLen);
  if (tailS + beamLen > perimeter) {
    addWindow(0, tailS + beamLen - perimeter);
  }

  return [...pts].sort((a, b) => a - b);
}

function paintVoronoiBeamField(
  ctx: CanvasRenderingContext2D,
  segments: readonly VoronoiSegment[],
  perimeter: number,
  tailS: number,
  beamLen: number,
  colors: readonly RgbColor[],
  peakAlpha: number,
  envelopeExponent: number,
): void {
  const evalAtArc = (s: number): string => {
    let rel = s - tailS;
    if (rel < 0) rel += perimeter;
    if (rel >= perimeter) rel -= perimeter;
    if (rel <= 0 || rel >= beamLen) {
      const edgeRgb = samplePaletteRgb(colors, rel <= 0 ? 0 : 1);
      return rgbaString(edgeRgb, 0);
    }
    const u = rel / beamLen;
    const alpha = peakAlpha * evaluateBeamEnvelope(u, envelopeExponent);
    const rgb = samplePaletteRgb(colors, u);
    return rgbaString(rgb, alpha);
  };

  const hasConic = typeof ctx.createConicGradient === 'function';

  for (const seg of segments) {
    if (seg.rw <= 0 || seg.rh <= 0) continue;
    if (!segmentIntersectsBeam(seg.sStart, seg.sEnd, tailS, beamLen, perimeter)) continue;

    const segLen = seg.sEnd - seg.sStart;
    if (seg.kind === 'linear') {
      const grad = ctx.createLinearGradient(seg.x0, seg.y0, seg.x1, seg.y1);
      const fracs = collectSampleFractions(seg.sStart, seg.sEnd, tailS, beamLen, perimeter, 28);
      for (const t of fracs) {
        grad.addColorStop(t, evalAtArc(seg.sStart + t * segLen));
      }
      ctx.fillStyle = grad;
      ctx.fillRect(seg.rx, seg.ry, seg.rw, seg.rh);
    } else if (hasConic) {
      const grad = ctx.createConicGradient(seg.x1, seg.x0, seg.y0);
      const fracs = collectSampleFractions(seg.sStart, seg.sEnd, tailS, beamLen, perimeter, 16);
      const startColor = evalAtArc(seg.sStart);
      const endColor = evalAtArc(seg.sEnd);
      for (const t of fracs) {
        grad.addColorStop(t * 0.25, evalAtArc(seg.sStart + t * segLen));
      }
      // Lock wrap-around endpoints so angle=0/2pi boundary pixels never interpolate across unused quadrants.
      grad.addColorStop(0.5, endColor);
      grad.addColorStop(1, startColor);
      ctx.fillStyle = grad;
      ctx.fillRect(seg.rx, seg.ry, seg.rw, seg.rh);
    } else {
      // Fallback for environments lacking createConicGradient: sample midpoint of corner arc.
      ctx.fillStyle = evalAtArc((seg.sStart + seg.sEnd) / 2);
      ctx.fillRect(seg.rx, seg.ry, seg.rw, seg.rh);
    }
  }
}

function paintStaticReducedMotionFrame(
  mainCtx: CanvasRenderingContext2D,
  scratchCanvas: HTMLCanvasElement,
  scratchCtx: CanvasRenderingContext2D,
  geom: RoundedRectGeometry,
  options: BeamRenderOptions,
): void {
  const { width, height, dpr, colors, dark, preview } = options;
  const pad = BEAM_CANVAS_PAD;
  const pixelW = mainCtx.canvas.width;
  const pixelH = mainCtx.canvas.height;

  const paintHorizontalGradient = (alpha: number) => {
    const grad = scratchCtx.createLinearGradient(0, 0, width, 0);
    if (colors.length === 1) {
      grad.addColorStop(0, rgbaString(colors[0], alpha));
      grad.addColorStop(1, rgbaString(colors[0], alpha));
    } else {
      colors.forEach((rgb, i) => {
        grad.addColorStop(i / (colors.length - 1), rgbaString(rgb, alpha));
      });
    }
    scratchCtx.fillStyle = grad;
    scratchCtx.fillRect(-pad, -pad, width + pad * 2, height + pad * 2);
  };

  // Pass 1: Calm clipped inward sheen
  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  scratchCtx.clearRect(0, 0, pixelW, pixelH);
  scratchCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  scratchCtx.globalCompositeOperation = 'source-over';
  scratchCtx.filter = 'none';
  paintHorizontalGradient(dark ? 0.18 : 0.12);
  scratchCtx.globalCompositeOperation = 'destination-in';
  scratchCtx.filter = `blur(${preview ? 1.8 : 2.6}px)`;
  scratchCtx.strokeStyle = 'rgba(255,255,255,1)';
  scratchCtx.lineWidth = preview ? 2.2 : 3;
  const auraInset = preview ? 1.1 : 1.4;
  traceRoundedRectPath(
    scratchCtx,
    auraInset,
    auraInset,
    Math.max(4, width - auraInset * 2),
    Math.max(4, height - auraInset * 2),
    Math.max(1, geom.outerRadius - auraInset),
  );
  scratchCtx.stroke();
  scratchCtx.filter = 'none';
  scratchCtx.globalCompositeOperation = 'source-over';

  mainCtx.save();
  mainCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  traceRoundedRectPath(
    mainCtx,
    0.2,
    0.2,
    width - 0.4,
    height - 0.4,
    Math.max(1, geom.outerRadius - 0.2),
  );
  mainCtx.clip();
  mainCtx.setTransform(1, 0, 0, 1, 0, 0);
  mainCtx.drawImage(scratchCanvas, 0, 0);
  mainCtx.restore();

  // Pass 2: Calm uniform static rim filament
  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  scratchCtx.clearRect(0, 0, pixelW, pixelH);
  scratchCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  paintHorizontalGradient(dark ? 0.72 : 0.62);
  scratchCtx.globalCompositeOperation = 'destination-in';
  scratchCtx.strokeStyle = 'rgba(255,255,255,1)';
  scratchCtx.lineWidth = preview ? 1.4 : 1.6;
  traceRoundedRectPath(
    scratchCtx,
    geom.x0,
    geom.y0,
    geom.innerWidth,
    geom.innerHeight,
    geom.cornerRadius,
  );
  scratchCtx.stroke();
  scratchCtx.globalCompositeOperation = 'source-over';

  mainCtx.setTransform(1, 0, 0, 1, 0, 0);
  mainCtx.drawImage(scratchCanvas, 0, 0);
}

/**
 * Render one complete frame of the parametric working border beam onto `mainCtx`,
 * using `scratchCanvas` for 2-pass zero-seam `destination-in` compositing:
 *   Pass 1 — Subtle inward micro-halo strictly clipped inside the outer capsule silhouette (0 corner overflow)
 *   Pass 2 — Razor-fine uniform core filament hugging the exact 1px border centerline (0 dash seams)
 */
export function renderBorderBeamFrame(
  mainCtx: CanvasRenderingContext2D,
  scratchCanvas: HTMLCanvasElement,
  scratchCtx: CanvasRenderingContext2D,
  options: BeamRenderOptions,
): void {
  const { width, height, radius, dpr, colors, phase, dark, preview, reducedMotion } = options;
  const pad = BEAM_CANVAS_PAD;
  const pixelW = Math.max(1, Math.round((width + pad * 2) * dpr));
  const pixelH = Math.max(1, Math.round((height + pad * 2) * dpr));

  if (mainCtx.canvas.width !== pixelW || mainCtx.canvas.height !== pixelH) {
    mainCtx.canvas.width = pixelW;
    mainCtx.canvas.height = pixelH;
  }
  if (scratchCanvas.width !== pixelW || scratchCanvas.height !== pixelH) {
    scratchCanvas.width = pixelW;
    scratchCanvas.height = pixelH;
  }

  mainCtx.setTransform(1, 0, 0, 1, 0, 0);
  mainCtx.clearRect(0, 0, pixelW, pixelH);

  if (colors.length === 0 || width <= 8 || height <= 8) return;

  const geom = computeRoundedRectGeometry(width, height, radius, 0.5);
  if (geom.perimeter <= 0) return;

  if (reducedMotion) {
    paintStaticReducedMotionFrame(mainCtx, scratchCanvas, scratchCtx, geom, options);
    return;
  }

  const beamLen = computeBeamArcLength(geom.perimeter, preview);
  // phase=0 starts the beam centered nicely along the top edge (reference-image hero framing).
  const normalizedPhase = ((phase % 1) + 1) % 1;
  const centerAtZero = geom.topLen * 0.5;
  const rawTail = centerAtZero - beamLen * 0.5 + normalizedPhase * geom.perimeter;
  const tailS = ((rawTail % geom.perimeter) + geom.perimeter) % geom.perimeter;

  const segments = buildVoronoiSegments(geom, dpr);

  // Pass 1: Subtle inward-only micro-aura (strictly clipped to outer capsule silhouette -> zero corner bloat).
  const auraPeak = dark ? (preview ? 0.38 : 0.45) : preview ? 0.3 : 0.38;
  const auraBlur = preview ? 2.6 : 4.0;
  const auraInset = preview ? 1.4 : 2.0;
  const auraWidth = preview ? 2.8 : 4.0;

  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  scratchCtx.clearRect(0, 0, pixelW, pixelH);
  scratchCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  scratchCtx.globalCompositeOperation = 'source-over';
  scratchCtx.filter = 'none';
  paintVoronoiBeamField(
    scratchCtx,
    segments,
    geom.perimeter,
    tailS,
    beamLen,
    colors,
    auraPeak,
    2.35,
  );

  scratchCtx.globalCompositeOperation = 'destination-in';
  scratchCtx.filter = `blur(${auraBlur}px)`;
  scratchCtx.strokeStyle = 'rgba(255,255,255,1)';
  scratchCtx.lineWidth = auraWidth;
  traceRoundedRectPath(
    scratchCtx,
    auraInset,
    auraInset,
    Math.max(4, width - auraInset * 2),
    Math.max(4, height - auraInset * 2),
    Math.max(1, geom.outerRadius - auraInset),
  );
  scratchCtx.stroke();
  scratchCtx.filter = 'none';
  scratchCtx.globalCompositeOperation = 'source-over';

  mainCtx.save();
  mainCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  traceRoundedRectPath(
    mainCtx,
    0.2,
    0.2,
    width - 0.4,
    height - 0.4,
    Math.max(1, geom.outerRadius - 0.2),
  );
  mainCtx.clip();
  mainCtx.setTransform(1, 0, 0, 1, 0, 0);
  mainCtx.drawImage(scratchCanvas, 0, 0);
  mainCtx.restore();

  // Pass 2: Razor-fine uniform core filament hugging the 1px border centerline.
  const corePeak = dark ? 0.98 : 0.94;
  const coreWidth = preview ? 1.65 : 2.0;

  scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
  scratchCtx.clearRect(0, 0, pixelW, pixelH);
  scratchCtx.setTransform(dpr, 0, 0, dpr, pad * dpr, pad * dpr);
  scratchCtx.globalCompositeOperation = 'source-over';
  scratchCtx.filter = 'none';
  paintVoronoiBeamField(
    scratchCtx,
    segments,
    geom.perimeter,
    tailS,
    beamLen,
    colors,
    corePeak,
    1.55,
  );

  scratchCtx.globalCompositeOperation = 'destination-in';
  scratchCtx.strokeStyle = 'rgba(255,255,255,1)';
  scratchCtx.lineWidth = coreWidth;
  traceRoundedRectPath(
    scratchCtx,
    geom.x0,
    geom.y0,
    geom.innerWidth,
    geom.innerHeight,
    geom.cornerRadius,
  );
  scratchCtx.stroke();
  scratchCtx.globalCompositeOperation = 'source-over';

  mainCtx.setTransform(1, 0, 0, 1, 0, 0);
  mainCtx.drawImage(scratchCanvas, 0, 0);
}
