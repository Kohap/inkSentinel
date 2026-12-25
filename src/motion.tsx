// InkSentinel Motion Kit integration (owner package, 2026-12-24):
// the glass Sentinel Eye (src/eye.svg) over one lightweight liquid
// contour canvas (src/motion.js), adapted to React. Demo shell,
// sample tokens and simulated scores from the kit are excluded.
//
// Rollback: set MOTION_KIT to false and the hero falls back to the
// previous static HeroArt waves; the Risk Dial ticks are plain SVG
// in App.tsx and carry no data or scoring change either way.
import { useEffect, useId, useRef, useState } from "react";

export const MOTION_KIT = true;

const PAUSE_KEY = "inksentinel-motion-paused";

/** Glass eye artwork from the kit, with per-instance gradient ids.
 *  Pupil/glint/float transforms are driven by HeroMotion; with no JS
 *  motion the eye simply rests centred — the static fallback. */
function GlassEye({ pupilRef, glintRef }: {
  pupilRef: React.RefObject<SVGGElement | null>;
  glintRef: React.RefObject<SVGGElement | null>;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const id = (n: string) => `mk-${n}-${uid}`;
  return (
    <svg viewBox="0 0 320 360" aria-hidden="true" focusable="false">
      <defs>
        <path id={id("drop")} d="M160 10 C138 93 33 145 33 220 A127 127 0 0 0 287 220 C287 145 182 93 160 10Z" />
        <linearGradient id={id("skin")} x1="0" x2=".88" y2=".62">
          <stop stopColor="#220a77" /><stop offset=".26" stopColor="#956aff" />
          <stop offset=".42" stopColor="#4f0fd4" /><stop offset=".62" stopColor="#28056a" />
          <stop offset=".8" stopColor="#190548" /><stop offset=".96" stopColor="#7030ef" />
          <stop offset="1" stopColor="#cbb1ff" />
        </linearGradient>
        <radialGradient id={id("rim")} cx=".47" cy=".58" r=".55"
          gradientTransform="translate(0 -.11) scale(1 1.12)">
          <stop offset=".42" stopColor="#270576" stopOpacity="0" />
          <stop offset=".78" stopColor="#6732ff" stopOpacity=".34" />
          <stop offset=".91" stopColor="#ba95ff" stopOpacity=".85" />
          <stop offset=".96" stopColor="white" /><stop offset="1" stopColor="#5213cb" />
        </radialGradient>
        <linearGradient id={id("flash")} x2=".25" y2="1">
          <stop stopColor="white" /><stop offset=".5" stopColor="#dbccff" stopOpacity=".75" />
          <stop offset="1" stopColor="#b794ff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={id("iris")} cx=".38" cy=".32" r=".7">
          <stop stopColor="#8742ff" /><stop offset=".68" stopColor="#4f1baa" />
          <stop offset="1" stopColor="#200847" />
        </radialGradient>
        <clipPath id={id("lid")}><path d="M65 224Q160 128 255 224Q160 320 65 224" /></clipPath>
        <clipPath id={id("inside")}><use href={`#${id("drop")}`} /></clipPath>
      </defs>
      <use href={`#${id("drop")}`} fill={`url(#${id("skin")})`} stroke="#af87ff" strokeWidth="1.3" />
      <g clipPath={`url(#${id("inside")})`}>
        <use href={`#${id("drop")}`} fill={`url(#${id("rim")})`} />
        <path d="M160 9 Q160 91 101 158 Q56 206 49 275 Q20 214 75 148Z" fill={`url(#${id("flash")})`} />
        <path d="M161 10 Q184 108 234 151 Q288 199 267 265 Q309 196 247 116Z" fill={`url(#${id("flash")})`} />
        <path d="M44 212 C59 126 156 88 160 9 C133 108 60 132 44 212" fill="#fff" />
        <path d="M45 244 C77 353 223 382 278 232 Q251 308 184 310 Q107 314 45 244"
          fill={`url(#${id("flash")})`} opacity=".8" />
        <path d="M70 268Q180 370 267 241Q190 345 70 268" fill="#cea4ff" opacity=".8" />
        <g ref={glintRef}>
          <path d="M180 75Q205 119 237 153Q266 190 260 211Q212 163 180 75"
            fill={`url(#${id("flash")})`} opacity=".58" />
        </g>
        {/* Aperture blinks in sync with the logo mark (pv-blink);
            the pupil inside it is JS-driven, so no transform clash. */}
        <g className="pv-eye">
          <g clipPath={`url(#${id("lid")})`}>
            <rect width="320" height="360" fill="#faf7ff" />
            <g ref={pupilRef}>
              <circle cx="160" cy="224" r="46" fill={`url(#${id("iris")})`} />
              <circle cx="160" cy="224" r="32" fill="#170936" />
              <circle cx="147" cy="208" r="7" fill="white" />
              <circle cx="175" cy="237" r="3" fill="#b99dff" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}

/** Hero motion layer: contour canvas + glass eye + pause control.
 *  - Pupil tracks fine pointers with damped movement; a touch tap on
 *    the artwork looks that way and sends one ripple, without ever
 *    preventing scroll. `pulseKey` changing (accepted search) sends
 *    the same single ripple; navigation is never delayed by it.
 *  - Honours prefers-reduced-motion (static paint, centred pupil)
 *    and a persisted keyboard-accessible pause toggle.
 *  - Frame rate capped near 30fps, pixel ratio capped at 1.6,
 *    suspended while offscreen or the tab is hidden, and every
 *    observer/listener/frame is removed on unmount.
 *  The canvas sits inside .pv-art, whose mask fades contours fully
 *  beneath the copy and controls. Artwork is decorative only: it
 *  never signals progress, verification or safety. */
export function HeroMotion({ pulseKey, focused = false }: { pulseKey: number; focused?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const eyeRef = useRef<HTMLDivElement>(null);
  const pupilRef = useRef<SVGGElement>(null);
  const glintRef = useRef<SVGGElement>(null);
  const pulseRef = useRef<() => void>(() => {});
  const repaintRef = useRef<() => void>(() => {});
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const [reduced, setReduced] = useState(false);
  const [paused, setPaused] = useState(() => {
    try { return localStorage.getItem(PAUSE_KEY) === "1"; } catch { return false; }
  });
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => { if (pulseKey > 0) pulseRef.current(); }, [pulseKey]);
  useEffect(() => { repaintRef.current(); }, [focused]);

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const eye = eyeRef.current;
    const hero = root?.closest("section");
    if (!root || !canvas || !eye || !hero) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try { ctx = canvas.getContext("2d"); } catch { ctx = null; }
    const reducedMq = matchMedia("(prefers-reduced-motion: reduce)");
    const fineMq = matchMedia("(pointer: fine)");
    setReduced(reducedMq.matches);

    let visible = true;
    let x = 0, y = 0, dx = 0, dy = 0;
    let w = 0, h = 0, cx = 0, cy = 0, r = 1;
    let t = 0, last = 0, start = -10, frame = 0;

    const still = () => reducedMq.matches || pausedRef.current;

    const paint = () => {
      const phase = t; // freeze at current frame, resume in place
      const age = t - start;
      const pulse = Math.max(0, 1 - age / 1.1);
      pupilRef.current?.setAttribute("transform",
        `translate(${x} ${y}) translate(160 224) scale(${(1 - 0.19 * pulse) * (focusedRef.current ? 0.82 : 1)}) translate(-160 -224)`);
      eye.style.transform =
        `translate(-50%,-50%) translateY(${Math.sin(phase * 1.45) * 4}px)`;
      glintRef.current?.setAttribute("transform",
        `translate(${Math.sin(phase * 0.83) * 9} 0)`);
      if (!ctx || w === 0) return;
      ctx.clearRect(0, 0, w, h);
      const dark = document.documentElement.dataset.theme === "dark";
      ctx.strokeStyle = dark ? "#bd99ff" : "#6934cf";
      ctx.lineWidth = 0.85;
      for (let i = 0; i < 52; i++) {
        const u = i / 51;
        ctx.globalAlpha = 0.13 + 0.36 * Math.sin(u * Math.PI);
        ctx.beginPath();
        for (let a = -4; a < w + 5; a += 5) {
          const z = (a - cx) / r;
          const dist = Math.abs(z);
          const ridge = Math.sin(z * 6 + u * 2.8 + phase * 0.53) * 0.084
            + Math.sin(z * 3.5 - u * 4 - phase * 0.38) * 0.14;
          const yy = cy + r * ((u - 0.4) * 0.34
            + (ridge - 0.17) * (1 - Math.exp(-z * z * 2.6))
            + 0.028 * Math.sin(phase + dist * 12 - u * 5));
          ctx.lineTo(a, yy);
        }
        ctx.stroke();
      }
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, 0.21);
      const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 0.47);
      shadow.addColorStop(0, dark ? "#ad79ff" : "#5020b9");
      shadow.addColorStop(1, "transparent");
      ctx.fillStyle = shadow;
      ctx.globalAlpha = 0.6;
      ctx.fillRect(-r, -r, r * 2, r * 2);
      ctx.restore();
      for (let i = 0; i < 11; i++) {
        const f = (i / 11 + phase * 0.085) % 1;
        ctx.globalAlpha = 0.52 * Math.sin(f * Math.PI);
        ctx.beginPath();
        ctx.ellipse(cx, cy, r * (0.09 + f * 0.58), r * (0.018 + f * 0.11), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (pulse) {
        ctx.globalAlpha = pulse;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(cx, cy, r * (1 - pulse + 0.1), r * 0.22 * (1 - pulse + 0.1), 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    const fit = () => {
      const box = hero.getBoundingClientRect();
      const eyeBox = eye.getBoundingClientRect();
      const scale = Math.min(window.devicePixelRatio || 1, 1.6);
      w = box.width; h = box.height;
      cx = eyeBox.left - box.left + eyeBox.width / 2;
      cy = eyeBox.bottom - box.top + 9;
      r = Math.max(1, eyeBox.width);
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      // The art layer is shorter than the hero on mobile; size the
      // canvas to the hero so contour coordinates are not squashed.
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx?.setTransform(scale, 0, 0, scale, 0, 0);
      paint();
    };

    const tick = (now: number) => {
      if (now - last >= 32) {
        const dt = last ? Math.min((now - last) / 1000, 0.08) : 0.033;
        last = now;
        t += dt;
        const k = 1 - Math.exp(-dt * 9);
        x += (dx - x) * k;
        y += (dy - y) * k;
        paint();
      }
      frame = requestAnimationFrame(tick);
    };

    const sync = () => {
      cancelAnimationFrame(frame);
      last = 0;
      setReduced(reducedMq.matches);
      paint();
      if (!still() && visible && !document.hidden) frame = requestAnimationFrame(tick);
    };

    const follow = (clientX: number, clientY: number) => {
      const box = hero.getBoundingClientRect();
      const a = clientX - box.left - cx;
      const b = clientY - box.top - cy + r * 0.45;
      const d = Math.max(r * 0.56, Math.hypot(a, b));
      dx = (17 * a) / d;
      dy = (8 * b) / d;
    };

    const onMove = (e: PointerEvent) => {
      if (still() || !fineMq.matches) return;
      follow(e.clientX, e.clientY);
    };
    const onDown = (e: PointerEvent) => {
      if (still()) return;
      // Taps on controls keep their job; taps elsewhere look + ripple.
      if ((e.target as Element).closest("form,button,a,input,select,textarea")) return;
      follow(e.clientX, e.clientY);
      start = t;
    };
    const onLeave = () => { dx = 0; dy = 0; };

    pulseRef.current = () => { if (!still()) start = t; };
    repaintRef.current = paint;

    const stop = new AbortController();
    const opt = { signal: stop.signal };
    hero.addEventListener("pointermove", onMove, opt);
    hero.addEventListener("pointerdown", onDown, opt);
    hero.addEventListener("pointerleave", onLeave, opt);
    reducedMq.addEventListener("change", sync, opt);
    document.addEventListener("visibilitychange", sync, opt);
    const size = new ResizeObserver(fit);
    size.observe(hero);
    size.observe(eye);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? true;
      sync();
    });
    io.observe(hero);
    // Repaint contours in the other theme's ink when it flips.
    const themeWatch = new MutationObserver(paint);
    themeWatch.observe(document.documentElement,
      { attributes: true, attributeFilter: ["data-theme"] });
    fit();
    sync();
    return () => {
      stop.abort();
      size.disconnect();
      io.disconnect();
      themeWatch.disconnect();
      cancelAnimationFrame(frame);
      pulseRef.current = () => {};
      repaintRef.current = () => {};
    };
  }, [paused]);

  const togglePaused = () => {
    setPaused((p) => {
      try { localStorage.setItem(PAUSE_KEY, p ? "0" : "1"); } catch { /* private mode */ }
      return !p;
    });
  };

  return (
    <div ref={rootRef} className="mk-root" data-still={reduced || paused || undefined}>
      {/* Artwork layer keeps the .pv-art mask that fades contours
          beneath the copy; the pause control sits outside it so it
          stays visible, clickable and keyboard reachable. */}
      <div className="pv-art" aria-hidden="true">
        <canvas ref={canvasRef} className="mk-canvas" />
        <div ref={eyeRef} className="mk-eye">
          <GlassEye pupilRef={pupilRef} glintRef={glintRef} />
        </div>
      </div>
      <button type="button" className="mk-pause anim-toggle" onClick={togglePaused}
        disabled={reduced} aria-pressed={paused}
        title={reduced ? "Reduced motion is on" : paused ? "Play hero motion" : "Pause hero motion"}
        data-tooltip={reduced ? "Reduced motion is on" : paused ? "Play hero motion" : "Pause hero motion"}
        aria-label={reduced ? "Hero motion reduced by system setting"
          : paused ? "Play hero motion" : "Pause hero motion"}>
        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          {paused || reduced
            ? <path d="M8 5.5v13l11-6.5z" fill="currentColor" />
            : <><rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" /><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" /></>}
        </svg>
      </button>
    </div>
  );
}
