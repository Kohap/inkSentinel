// Exact generative artwork from the approved InkSentinel responsive
// preview (design/artwork.js in the owner package). Paths are generated
// once at module load with the same mathematics; groups carry the
// .pv-settle / .pv-waves classes so the one-time motion can run.
// All art is decorative and inert.
const { sin, cos, exp, pow, sqrt } = Math;

type P = { d: string; stroke: string; w: number; o: number };

const heroWaves: P[] = (() => {
  const out: P[] = [];
  for (let i = 0; i < 115; i++) {
    let d = "";
    const z = (i - 45) * 7;
    for (let x = -490; x <= 1300; x += 5) {
      const u = x - 370;
      const r = sqrt(u * u + z * z);
      const a = Math.atan2(z, u);
      const k = exp(-r / 280);
      const h =
        (16 + 24 * k) * sin(0.045 * r + sin(a * 3) * 0.55) * k +
        14 * cos(u * 0.008 + z * 0.009) +
        7 * sin(u * 0.013 - z * 0.004) +
        29 * exp(-pow(r / 60, 2));
      const y =
        514 + z * 0.405 - h - 25 * exp(-pow((u - 355) / 164, 2)) * cos(z * 0.017) +
        10 * sin((u + z) * 0.012);
      d += (x === -490 ? "M" : "L") + x + " " + y.toFixed(1);
    }
    out.push({ d, stroke: "url(#pv-tide)", w: 0.94, o: Math.min(1, 0.05 + i / 58) * 0.85 });
  }
  return out;
})();

const heroEtch: P[] = (() => {
  const out: P[] = [];
  for (let i = 0; i < 87; i++) {
    const k = i / 86;
    const x = 192 + 356 * k;
    const d = `M370 70 C${x + 80 * sin(k * 5)} 192 ${x - 120} 224 ${x} 330 S${x + 50} 437 370 475`;
    out.push({
      d, stroke: "#ece0ff",
      w: 0.65 + 1.25 * pow(sin(k * 7), 4),
      o: 0.12 + 0.72 * pow(cos(k * 5 - 1), 4),
    });
  }
  return out;
})();

function contourField(
  count: number, xMax: number, step: number,
  yFn: (x: number, k: number) => number, stroke: string, w: number,
  opacity: (k: number) => number,
): P[] {
  const out: P[] = [];
  for (let i = 0; i < count; i++) {
    const k = i / (count - 1);
    let d = "";
    for (let x = -10; x <= xMax; x += step) {
      d += (x === -10 ? "M" : "L") + x + " " + yFn(x, k).toFixed(1);
    }
    out.push({ d, stroke, w, o: opacity(k) });
  }
  return out;
}

const scannerField = contourField(
  86, 920, 5,
  (x, k) => 87 + k * 207 + 76 * sin(0.007 * x - k * 3) + 52 * cos(0.012 * x + k * 5) +
    7 * cos(0.015 * x - 5 * k) - 42 * sin(0.002 * x + k * 1.3),
  "#692dc4", 1.15, (k) => 0.65 - 0.35 * k,
);

const footerContours = contourField(
  88, 1500, 6,
  (x, k) => 58 + k * 196 + 40 * sin(0.007 * x - k * 3) + 20 * cos(0.012 * x + k * 6) +
    8 * cos(0.015 * x - 5 * k) - 18 * sin(0.002 * x + k * 2),
  "#b38aff", 0.95, (k) => 0.78 - 0.45 * k,
);

function Paths({ paths }: { paths: P[] }) {
  return (
    <>
      {paths.map((p, i) => (
        <path key={i} d={p.d} stroke={p.stroke} strokeWidth={p.w} opacity={p.o} fill="none" />
      ))}
    </>
  );
}

export function HeroArt() {
  return (
    <svg viewBox="0 0 740 660" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="pv-tide" x1="0" x2="1">
          <stop stopColor="#7e62ad" stopOpacity="0" />
          <stop offset=".34" stopColor="#7145c4" stopOpacity=".55" />
          <stop offset=".65" stopColor="#3e177e" />
          <stop offset="1" stopColor="#9677c5" stopOpacity="0" />
        </linearGradient>
        <radialGradient id="pv-depth" cx="60%" cy="74%" r="68%">
          <stop stopColor="#291052" />
          <stop offset=".6" stopColor="#461293" />
          <stop offset="1" stopColor="#9863fc" />
        </radialGradient>
        <radialGradient id="pv-pupil" cx="38%" cy="32%" r="75%">
          <stop stopColor="#6126d9" />
          <stop offset=".55" stopColor="#291052" />
          <stop offset="1" stopColor="#14072e" />
        </radialGradient>
        <linearGradient id="pv-glass" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#ffffff" stopOpacity=".5" />
          <stop offset=".45" stopColor="#ffffff" stopOpacity=".06" />
          <stop offset="1" stopColor="#ffffff" stopOpacity="0" />
        </linearGradient>
        <path id="pv-shape" d="M370 82 C343 161 236 249 236 328 A134 127 0 0 0 504 328 C504 249 397 161 370 82Z" />
        <clipPath id="pv-cut"><use href="#pv-shape" /></clipPath>
      </defs>
      <g className="pv-waves"><Paths paths={heroWaves} /></g>
      {/* Fluid ripples beneath the drop: one slow ambient ring, plus a
          burst that only runs while a scan is being submitted
          (.pv-hero[data-scanning] in Preview.css). */}
      <g fill="none" stroke="#6126d9">
        <ellipse className="pv-ripple pv-ripple-ambient" cx="370" cy="492" rx="150" ry="26" strokeWidth="1.4" />
        <ellipse className="pv-ripple pv-ripple-burst" cx="370" cy="492" rx="150" ry="26" strokeWidth="2" />
        <ellipse className="pv-ripple pv-ripple-burst pv-ripple-late" cx="370" cy="492" rx="150" ry="26" strokeWidth="1.4" />
      </g>
      <g className="pv-settle">
        <use href="#pv-shape" fill="url(#pv-depth)" />
        <g clipPath="url(#pv-cut)">
          <Paths paths={heroEtch} />
          {/* Violet-glass refraction: a breathing highlight, clipped to
              the drop so it reads as light inside the material. */}
          <ellipse className="pv-glass" cx="318" cy="252" rx="58" ry="128"
            fill="url(#pv-glass)" transform="rotate(18 318 252)" />
        </g>
        {/* The eye blinks (Preview.css .pv-eye), in sync with the logo
            mark. The pupil is its own disc so it can follow the cursor
            (--eye-x/--eye-y set by the hero) and contract on focus;
            with no pointer or reduced motion it rests centred. */}
        <g className="pv-eye">
          <path fill="#f0eafa" d="M274 337Q370 248 466 337Q370 426 274 337Z" />
          <g className="pv-pupil">
            <g className="pv-pupil-inner">
              <circle cx="370" cy="337" r="30" fill="url(#pv-pupil)" />
              <circle cx="358" cy="325" r="7" fill="#ffffff" opacity=".85" />
              <circle cx="382" cy="350" r="3" fill="#c4b5fd" opacity=".7" />
            </g>
          </g>
        </g>
      </g>
    </svg>
  );
}

export function ScannerArt() {
  return (
    <svg className="pv-field" viewBox="0 0 900 260" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <Paths paths={scannerField} />
      {/* Scan ripple: expanding rings from the contour field, run once
          when a scan lands here (.pv-scanhero[data-scanning]). */}
      <g fill="none" stroke="#6126d9">
        <ellipse className="pv-ripple pv-ripple-burst" cx="660" cy="130" rx="120" ry="44" strokeWidth="2" />
        <ellipse className="pv-ripple pv-ripple-burst pv-ripple-late" cx="660" cy="130" rx="120" ry="44" strokeWidth="1.4" />
      </g>
    </svg>
  );
}

export function FooterArt() {
  // Expanded viewBox (Status kit footer.svg): headroom above the crest so
  // the drifting field never shows a flat cropped peak at the top edge.
  // The layer itself is sized/positioned by InkShell.css (.is-art).
  return (
    <svg className="pv-contours" viewBox="0 -58 1440 333" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <Paths paths={footerContours} />
    </svg>
  );
}

