import React, { useMemo } from 'react';
import { Activity, Layers, ShieldCheck, AlertTriangle } from 'lucide-react';
import type { OrderbookData } from '../types';
import { analyzeOrderbookDepthCurve } from '../lib/v2Analytics';

interface Props {
  symbol: string;
  orderbook: OrderbookData | null;
  pricePrecision?: number;
}

function fmtUsd(v: number): string {
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return `$${v.toFixed(0)}`;
}

export const DepthSlippageAnalyzerCard: React.FC<Props> = ({
  symbol,
  orderbook,
  pricePrecision = 2,
}) => {
  const analysis = useMemo(
    () => analyzeOrderbookDepthCurve(orderbook, [10_000, 50_000, 250_000]),
    [orderbook],
  );

  const gradeBadge =
    analysis.healthGrade === 'INSTITUTIONAL'
      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
      : analysis.healthGrade === 'TRADABLE'
        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50'
        : analysis.healthGrade === 'CAUTIOUS'
          ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
          : 'bg-rose-500/20 text-rose-300 border-rose-500/50';

  // SVG Slippage Curve coordinates
  const svgChart = useMemo(() => {
    const pts = analysis.curvePoints;
    if (pts.length === 0) return null;
    const W = 440;
    const H = 150;
    const padL = 38;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const maxSlip = Math.max(
      10,
      ...pts.map((p) => Math.max(p.buySlippageBps, p.sellSlippageBps)),
    );
    const maxNotional = pts[pts.length - 1].notionalUsd;
    const xAt = (notional: number) =>
      padL + (Math.log10(Math.max(1000, notional)) - Math.log10(2500)) /
        (Math.log10(Math.max(10000, maxNotional)) - Math.log10(2500)) *
        (W - padL - padR);
    const yAt = (bps: number) =>
      H - padB - (Math.min(bps, maxSlip) / maxSlip) * (H - padT - padB);

    const buyPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(p.notionalUsd).toFixed(1)},${yAt(p.buySlippageBps).toFixed(1)}`)
      .join(' ');
    const sellPath = pts
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(p.notionalUsd).toFixed(1)},${yAt(p.sellSlippageBps).toFixed(1)}`)
      .join(' ');

    return { W, H, padL, padR, padT, padB, maxSlip, xAt, yAt, buyPath, sellPath, pts };
  }, [analysis.curvePoints]);

  const bidSharePct = useMemo(() => {
    const tot = analysis.totalBidDepthUsd + analysis.totalAskDepthUsd;
    return tot > 0 ? (analysis.totalBidDepthUsd / tot) * 100 : 50;
  }, [analysis.totalBidDepthUsd, analysis.totalAskDepthUsd]);

  return (
    <div className="bg-[#0e1522] border border-cyan-500/30 rounded-lg p-4 space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Layers className="w-4 h-4 text-cyan-400" />
            v2.0 SoDEX Orderbook Depth &amp; Slippage Curve Analyzer ({symbol})
          </h3>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Multi-size L2 execution impact across $10k / $50k / $250k clips, spread bps, bid/ask imbalance ratio, and 0–100 liquidity health score.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className={`text-[11px] font-mono font-bold px-2.5 py-0.5 rounded border ${gradeBadge}`}>
            HEALTH: {analysis.healthScore}/100 ({analysis.healthGrade})
          </span>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-xs">
        <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="text-[10px] text-slate-500 uppercase">Top Spread</div>
          <div className="font-mono font-bold text-slate-100 mt-0.5">
            {analysis.spreadBps.toFixed(2)} bps
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            Mid ${analysis.midPrice > 0 ? analysis.midPrice.toFixed(pricePrecision) : '—'}
          </div>
        </div>
        <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="text-[10px] text-slate-500 uppercase">Depth ±25 bps</div>
          <div className="font-mono font-bold text-cyan-300 mt-0.5">
            {fmtUsd(analysis.depthWithin25BpsUsd)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            ±50 bps: {fmtUsd(analysis.depthWithin50BpsUsd)}
          </div>
        </div>
        <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="text-[10px] text-slate-500 uppercase">Imbalance Ratio</div>
          <div
            className={`font-mono font-bold mt-0.5 ${
              analysis.imbalancePct > 10
                ? 'text-emerald-400'
                : analysis.imbalancePct < -10
                  ? 'text-rose-400'
                  : 'text-slate-200'
            }`}
          >
            {analysis.imbalancePct >= 0 ? '+' : ''}
            {analysis.imbalancePct.toFixed(1)}%
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            Ratio {analysis.imbalanceRatio >= 0 ? '+' : ''}{analysis.imbalanceRatio.toFixed(2)}
          </div>
        </div>
        <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="text-[10px] text-slate-500 uppercase">Total Bid Depth</div>
          <div className="font-mono font-bold text-emerald-400 mt-0.5">
            {fmtUsd(analysis.totalBidDepthUsd)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            Top-5: {fmtUsd(analysis.top5BidDepthUsd)}
          </div>
        </div>
        <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="text-[10px] text-slate-500 uppercase">Total Ask Depth</div>
          <div className="font-mono font-bold text-rose-400 mt-0.5">
            {fmtUsd(analysis.totalAskDepthUsd)}
          </div>
          <div className="text-[10px] text-slate-500 font-mono">
            Top-5: {fmtUsd(analysis.top5AskDepthUsd)}
          </div>
        </div>
      </div>

      {/* Imbalance Bar */}
      <div className="space-y-1">
        <div className="flex justify-between text-[10px] font-mono text-slate-400">
          <span>BIDS {bidSharePct.toFixed(1)}%</span>
          <span>BOOK SYMMETRY &amp; LIQUIDITY HEALTH GAUGE</span>
          <span>ASKS {(100 - bidSharePct).toFixed(1)}%</span>
        </div>
        <div className="h-2 rounded-full overflow-hidden bg-slate-900 flex border border-slate-800">
          <div
            className="bg-emerald-500/80 transition-all duration-300"
            style={{ width: `${bidSharePct}%` }}
          />
          <div
            className="bg-rose-500/80 transition-all duration-300"
            style={{ width: `${100 - bidSharePct}%` }}
          />
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-start">
        {/* $10k / $50k / $250k Execution Impact Matrix */}
        <div className="lg:col-span-7 overflow-x-auto">
          <table className="w-full text-xs font-mono border-collapse">
            <thead>
              <tr className="text-[10px] text-slate-400 border-b border-slate-800">
                <th className="text-left py-1.5 px-2">Clip Size</th>
                <th className="text-right py-1.5 px-2 text-emerald-400">BUY Slip</th>
                <th className="text-right py-1.5 px-2 text-emerald-400">BUY Fill</th>
                <th className="text-right py-1.5 px-2 text-rose-400">SELL Slip</th>
                <th className="text-right py-1.5 px-2 text-rose-400">SELL Fill</th>
                <th className="text-right py-1.5 px-2">RT Impact</th>
              </tr>
            </thead>
            <tbody>
              {analysis.keyTiers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-4 text-center text-slate-500">
                    Waiting for live L2 orderbook levels…
                  </td>
                </tr>
              ) : (
                analysis.keyTiers.map((t) => {
                  const rtBps = t.buySlippageBps + t.sellSlippageBps;
                  return (
                    <tr key={t.notionalUsd} className="border-b border-slate-800/60 hover:bg-slate-800/30">
                      <td className="py-2 px-2 font-bold text-slate-100">
                        ${(t.notionalUsd / 1000).toFixed(0)}k
                      </td>
                      <td className="py-2 px-2 text-right text-emerald-300">
                        {t.buySlippageBps.toFixed(1)} bps
                      </td>
                      <td className="py-2 px-2 text-right">
                        <span className={t.buyExhausted ? 'text-amber-300' : 'text-slate-300'}>
                          {t.buyFillRatioPct.toFixed(0)}%
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right text-rose-300">
                        {t.sellSlippageBps.toFixed(1)} bps
                      </td>
                      <td className="py-2 px-2 text-right">
                        <span className={t.sellExhausted ? 'text-amber-300' : 'text-slate-300'}>
                          {t.sellFillRatioPct.toFixed(0)}%
                        </span>
                      </td>
                      <td className="py-2 px-2 text-right font-semibold text-cyan-300">
                        {rtBps.toFixed(1)} bps
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-400">
            {analysis.healthScore >= 60 ? (
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            )}
            <span>{analysis.summary}</span>
          </div>
        </div>

        {/* SVG Slippage Curve */}
        <div className="lg:col-span-5 bg-[#090d14] border border-slate-800 rounded p-2.5">
          <div className="flex items-center justify-between text-[10px] font-mono text-slate-400 mb-1">
            <span className="inline-flex items-center gap-1">
              <Activity className="w-3 h-3 text-cyan-400" />
              EXECUTION SLIPPAGE CURVE (bps)
            </span>
            <span className="space-x-2">
              <span className="text-emerald-400">━ BUY</span>
              <span className="text-rose-400">━ SELL</span>
            </span>
          </div>
          {svgChart ? (
            <svg viewBox={`0 0 ${svgChart.W} ${svgChart.H}`} className="w-full h-36">
              {[0, 0.5, 1].map((frac) => {
                const y = svgChart.yAt(svgChart.maxSlip * frac);
                return (
                  <g key={frac}>
                    <line
                      x1={svgChart.padL}
                      y1={y}
                      x2={svgChart.W - svgChart.padR}
                      y2={y}
                      stroke="#1e293b"
                      strokeDasharray="3 3"
                    />
                    <text x={4} y={y + 3} fill="#64748b" fontSize="9" fontFamily="monospace">
                      {(svgChart.maxSlip * frac).toFixed(0)}bp
                    </text>
                  </g>
                );
              })}
              <path d={svgChart.buyPath} fill="none" stroke="#34d399" strokeWidth="2.2" />
              <path d={svgChart.sellPath} fill="none" stroke="#fb7185" strokeWidth="2.2" strokeDasharray="4 2" />
              {svgChart.pts
                .filter((p) => [10_000, 50_000, 250_000].includes(p.notionalUsd))
                .map((p) => (
                  <g key={p.notionalUsd}>
                    <circle
                      cx={svgChart.xAt(p.notionalUsd)}
                      cy={svgChart.yAt(p.buySlippageBps)}
                      r="3"
                      fill="#34d399"
                    />
                    <circle
                      cx={svgChart.xAt(p.notionalUsd)}
                      cy={svgChart.yAt(p.sellSlippageBps)}
                      r="3"
                      fill="#fb7185"
                    />
                    <text
                      x={svgChart.xAt(p.notionalUsd)}
                      y={svgChart.H - 8}
                      textAnchor="middle"
                      fill="#94a3b8"
                      fontSize="9"
                      fontFamily="monospace"
                    >
                      ${p.notionalUsd / 1000}k
                    </text>
                  </g>
                ))}
            </svg>
          ) : (
            <div className="h-36 flex items-center justify-center text-xs text-slate-500">
              No L2 curve data
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
