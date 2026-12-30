// Risk distribution chart (recharts). Split out of App.tsx and loaded
// lazily: the chart sits inside a closed <details> on the scanner, so
// recharts must not block first paint on mobile.
import {
  Bar, BarChart, CartesianGrid, Cell, LabelList, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from "recharts";

type Band = "lower" | "caution" | "high" | "extreme";
const BAND_LABEL: Record<Band, string> = {
  lower: "Lower risk", caution: "Caution", high: "High risk", extreme: "Extreme",
};
const BAND_COLOR: Record<Band, string> = {
  lower: "var(--emerald)", caution: "var(--amber)",
  high: "var(--orange)", extreme: "var(--red)",
};
const BAND_RANGE: Record<Band, string> = {
  lower: "0\u201334", caution: "35\u201359", high: "60\u201379", extreme: "80\u2013100",
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Board = any;

/* ------------------------------------------------ risk distribution */

type BandDatum = { band: Band; label: string; range: string; count: number; pct: number; valueLabel: string };

function RiskTooltip({ active, payload }: { active?: boolean; payload?: { payload: BandDatum }[] }) {
  const datum = payload?.[0]?.payload;
  if (!active || !datum) return null;
  return (
    <div role="status" className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 shadow-[0_8px_24px_rgba(0,0,0,0.08)]">
      <p className="flex items-center gap-2 text-sm font-medium">
        <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: BAND_COLOR[datum.band] }} />
        {datum.label}
        <span className="font-mono text-xs text-[var(--faint)]">{datum.range}</span>
      </p>
      <p className="mt-0.5 font-mono text-sm text-[var(--dim)]">
        {datum.count.toLocaleString()} launches · {datum.pct.toFixed(1)}%
      </p>
      <p className="mt-1 text-xs text-[var(--faint)]">Select the bar to filter the table.</p>
    </div>
  );
}

export function RiskDistributionChart({ stats, band, onPick }: {
  stats: Board["stats"] | undefined;
  band: "all" | Band;
  onPick: (band: "all" | Band) => void;
}) {
  const data: BandDatum[] = (Object.keys(BAND_LABEL) as Band[]).map((b) => {
    const count = stats?.bandCounts[b] ?? 0;
    const pct = stats && stats.pools > 0 ? (count / stats.pools) * 100 : 0;
    return {
      band: b, label: BAND_LABEL[b], range: BAND_RANGE[b], count, pct,
      valueLabel: `${count.toLocaleString()} · ${pct.toFixed(1)}%`,
    };
  });
  // No stats yet is loading/unavailable, not zero launches in
  // every band (reaudit 5); KPI tiles already guard on fetchedAt.
  if (!stats?.fetchedAt)
    return (
      <div className="px-5 pb-5 pt-3">
        <p role="status" className="text-sm text-[var(--dim)]">
          Risk distribution loads with the board snapshot.
        </p>
      </div>
    );
  const selected = data.find((d) => d.band === band);
  const toggle = (b: Band) => onPick(band === b ? "all" : b);
  return (
    <div className="px-5 pb-5 pt-3">
      <figure
        aria-label={`Risk distribution across ${stats ? stats.pools.toLocaleString() : 0} tracked launches: ${data
          .map((d) => `${d.label} ${d.count.toLocaleString()}, ${d.pct.toFixed(1)} percent`).join("; ")}.`}
        className="[&_.recharts-bar-rectangle]:cursor-pointer [&_.recharts-wrapper:focus-visible]:outline-2 [&_.recharts-wrapper:focus-visible]:outline-[var(--purple-text)] [&_.recharts-wrapper:focus-visible]:outline-offset-2"
      >
        <ResponsiveContainer width="100%" height={196}>
          <BarChart data={data} layout="vertical" accessibilityLayer
            margin={{ top: 4, right: 88, bottom: 0, left: 4 }}
            onClick={(state) => {
              const datum = (state as { activePayload?: { payload: BandDatum }[] } | null)
                ?.activePayload?.[0]?.payload;
              if (datum) toggle(datum.band);
            }}>
            <CartesianGrid horizontal={false} stroke="var(--border)" />
            <XAxis type="number" domain={[0, "dataMax"]}
              tickFormatter={(v: number) => v.toLocaleString()}
              tick={{ fill: "var(--faint)", fontSize: 11, fontFamily: "var(--font-mono)" }}
              axisLine={{ stroke: "var(--border)" }} tickLine={false} />
            <YAxis type="category" dataKey="label" width={84}
              tick={{ fill: "var(--dim)", fontSize: 13 }} axisLine={false} tickLine={false} />
            <Tooltip content={<RiskTooltip />} cursor={{ fill: "var(--chart-cursor)" }} isAnimationActive={false} />
            <Bar dataKey="count" barSize={22} radius={[0, 4, 4, 0]} isAnimationActive={false}>
              {data.map((d) => (
                <Cell key={d.band}
                  fill={band === d.band ? "var(--purple)" : "var(--border-strong)"}
                  fillOpacity={band === "all" || band === d.band ? 1 : 0.4} />
              ))}
              <LabelList dataKey="valueLabel" position="right"
                style={{ fill: "var(--dim)", fontSize: 12, fontFamily: "var(--font-mono)" }} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </figure>
      <p aria-live="polite" className="mt-2 border-t border-[var(--border)] pt-3 text-xs leading-relaxed text-[var(--faint)]">
        {selected
          ? <>Filtering by <span className="font-medium text-[var(--text)]">{selected.label}</span>, {selected.count.toLocaleString()} launches ({selected.pct.toFixed(1)}%). Select it again to clear.</>
          : "Linear from zero; labels carry the exact count and share. The index is descriptive, not a probability of loss."}
      </p>
    </div>
  );
}

