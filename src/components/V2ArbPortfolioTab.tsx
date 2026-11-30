import React, { useEffect, useMemo, useState } from 'react';
import {
  BellRing,
  CheckCircle2,
  Copy,
  Download,
  FileSpreadsheet,
  Globe,
  Layers,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { EnrichedMarket } from '../types';
import {
  computeVenueArbitrageMatrix,
  serializePortfolioPlanToCsv,
  simulatePortfolioHedge,
  type ArbAlertConfig,
  type ExternalVenueFundingQuote,
  type ExternalVenueName,
  type PortfolioHedgeLegInput,
} from '../lib/v2Analytics';

interface Props {
  markets: EnrichedMarket[];
  externalQuotes: ExternalVenueFundingQuote[];
  venueStatus: Record<ExternalVenueName, 'LIVE' | 'FALLBACK'>;
  loadingVenues: boolean;
  onRefreshVenues: () => void;
  onInspectSymbol: (symbol: string) => void;
}

const EXTERNAL_VENUES: ExternalVenueName[] = ['Hyperliquid', 'Binance', 'Bybit', 'OKX'];

function fmtApr(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function fmtUsd(v: number, signed = false): string {
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  return `${sign}$${abs.toFixed(2)}`;
}

export const V2ArbPortfolioTab: React.FC<Props> = ({
  markets,
  externalQuotes,
  venueStatus,
  loadingVenues,
  onRefreshVenues,
  onInspectSymbol,
}) => {
  // Section A: Multi-Venue Arbitrage Matrix & Alert Engine controls
  const [feeTier, setFeeTier] = useState<'TAKER' | 'MAKER'>('TAKER');
  const [holdingDays, setHoldingDays] = useState<number>(14);
  const [alertConfig, setAlertConfig] = useState<ArbAlertConfig>({
    minNetArbAprPct: 4.0,
    minSpotPerpBasisBps: 15,
    minVenueSpreadAprPct: 8.0,
    onlyExecutableBooks: true,
  });

  const { rows: arbRows, alerts } = useMemo(
    () =>
      computeVenueArbitrageMatrix({
        sodexMarkets: markets,
        externalQuotes,
        feeTier,
        holdingDays,
        alertConfig,
      }),
    [markets, externalQuotes, feeTier, holdingDays, alertConfig],
  );

  // Section B: Multi-Leg Delta-Neutral Portfolio Hedge & Liquidation Stress Simulator
  const [borrowAprPct, setBorrowAprPct] = useState<number>(3.5);
  const [legs, setLegs] = useState<PortfolioHedgeLegInput[]>([]);
  const [copiedJson, setCopiedJson] = useState(false);

  const marketsBySymbol = useMemo(
    () => new Map(markets.map((m) => [m.symbol, m])),
    [markets],
  );

  // Seed default 3-leg institutional portfolio once live SoDEX markets arrive
  useEffect(() => {
    if (legs.length > 0 || markets.length === 0) return;
    const preferred = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
    const picked: EnrichedMarket[] = [];
    for (const sym of preferred) {
      const found = markets.find((m) => m.symbol === sym);
      if (found) picked.push(found);
    }
    if (picked.length === 0) {
      picked.push(...markets.slice(0, 3));
    }
    setLegs(
      picked.map((m, idx) => ({
        id: `leg-${idx + 1}`,
        symbol: m.symbol,
        notionalUsd: idx === 0 ? 50_000 : idx === 1 ? 30_000 : 20_000,
        perpLeverage: idx === 2 ? 3 : 4,
        strategy: m.annualizedFundingApr >= 0 ? 'CASH_AND_CARRY' : 'REVERSE_CARRY',
        executionMode: 'MAKER',
        spotHedgeRatioPct: 100,
      })),
    );
  }, [markets, legs.length]);

  const portfolioSim = useMemo(
    () =>
      simulatePortfolioHedge({
        legs,
        marketsBySymbol,
        borrowAprPct,
      }),
    [legs, marketsBySymbol, borrowAprPct],
  );

  const addLeg = (symbol?: string) => {
    const chosen =
      (symbol && marketsBySymbol.get(symbol)) ||
      markets.find((m) => !legs.some((l) => l.symbol === m.symbol)) ||
      markets[0];
    if (!chosen) return;
    setLegs((prev) => [
      ...prev,
      {
        id: `leg-${Date.now().toString(36)}`,
        symbol: chosen.symbol,
        notionalUsd: 25_000,
        perpLeverage: 3,
        strategy: chosen.annualizedFundingApr >= 0 ? 'CASH_AND_CARRY' : 'REVERSE_CARRY',
        executionMode: 'TAKER',
        spotHedgeRatioPct: 100,
      },
    ]);
  };

  const updateLeg = (id: string, patch: Partial<PortfolioHedgeLegInput>) => {
    setLegs((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  };

  const removeLeg = (id: string) => {
    setLegs((prev) => prev.filter((l) => l.id !== id));
  };

  const handleCopyJson = () => {
    navigator.clipboard?.writeText(JSON.stringify(portfolioSim, null, 2));
    setCopiedJson(true);
    setTimeout(() => setCopiedJson(false), 1800);
  };

  const handleDownloadJson = () => {
    const blob = new Blob([JSON.stringify(portfolioSim, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `basisflow-v2-portfolio-plan-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadCsv = () => {
    const csv = serializePortfolioPlanToCsv(portfolioSim);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `basisflow-v2-portfolio-plan-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      {/* ================================================================= */}
      {/* SECTION A: Multi-Venue Funding Arbitrage Matrix & Alert Engine    */}
      {/* ================================================================= */}
      <section className="bg-[#0e1522] border border-emerald-500/30 rounded-lg p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Globe className="w-4 h-4 text-emerald-400" />
              v2.0 Multi-Venue Funding Arbitrage Matrix &amp; Alert Engine
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Compares live SoDEX Perp &amp; Spot Basis against Hyperliquid, Binance, Bybit &amp; OKX annualized funding, deducting round-trip maker/taker fees over your holding horizon.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            {EXTERNAL_VENUES.map((v) => (
              <span
                key={v}
                className={`px-2 py-0.5 rounded border ${
                  venueStatus[v] === 'LIVE'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : 'bg-amber-500/10 text-amber-300 border-amber-500/40'
                }`}
              >
                {v}: {venueStatus[v]}
              </span>
            ))}
            <button
              onClick={onRefreshVenues}
              disabled={loadingVenues}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1"
            >
              <RefreshCw className={`w-3 h-3 ${loadingVenues ? 'animate-spin' : ''}`} />
              Refresh Venues
            </button>
          </div>
        </div>

        {/* Fee / Horizon / Customizable Alert Thresholds */}
        <div className="grid grid-cols-1 md:grid-cols-6 gap-2.5 bg-[#090d14] border border-slate-800 rounded-lg p-3 text-xs">
          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Fee Execution Tier</label>
            <div className="grid grid-cols-2 gap-1">
              {(['TAKER', 'MAKER'] as const).map((tier) => (
                <button
                  key={tier}
                  onClick={() => setFeeTier(tier)}
                  className={`py-1 rounded font-mono text-[11px] border ${
                    feeTier === tier
                      ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300 font-bold'
                      : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  {tier}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Horizon (Days)</label>
            <input
              type="number"
              min={1}
              max={180}
              value={holdingDays}
              onChange={(e) => setHoldingDays(Math.max(1, Number(e.target.value) || 14))}
              className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Alert: Net Arb ≥ %</label>
            <input
              type="number"
              step={0.5}
              value={alertConfig.minNetArbAprPct}
              onChange={(e) =>
                setAlertConfig((c) => ({ ...c, minNetArbAprPct: Number(e.target.value) || 0 }))
              }
              className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Alert: Spread ≥ %</label>
            <input
              type="number"
              step={1}
              value={alertConfig.minVenueSpreadAprPct}
              onChange={(e) =>
                setAlertConfig((c) => ({ ...c, minVenueSpreadAprPct: Number(e.target.value) || 0 }))
              }
              className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-slate-100"
            />
          </div>

          <div>
            <label className="text-[10px] text-slate-400 uppercase block mb-1">Alert: Basis ≥ bps</label>
            <input
              type="number"
              step={5}
              value={alertConfig.minSpotPerpBasisBps}
              onChange={(e) =>
                setAlertConfig((c) => ({ ...c, minSpotPerpBasisBps: Number(e.target.value) || 0 }))
              }
              className="w-full bg-slate-900 border border-slate-700 rounded px-2 py-1 font-mono text-slate-100"
            />
          </div>

          <div className="flex flex-col justify-end">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer py-1">
              <input
                type="checkbox"
                checked={alertConfig.onlyExecutableBooks}
                onChange={(e) =>
                  setAlertConfig((c) => ({ ...c, onlyExecutableBooks: e.target.checked }))
                }
                className="accent-emerald-500"
              />
              Executable Books Only
            </label>
          </div>
        </div>

        {/* Active Triggered Alerts Banner */}
        <div className="bg-[#090d14] border border-amber-500/30 rounded-lg p-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-amber-300 inline-flex items-center gap-1.5">
              <BellRing className="w-3.5 h-3.5" />
              Active Funding &amp; Basis Threshold Alerts ({alerts.length})
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              {feeTier} fees amortized over {holdingDays}d
            </span>
          </div>
          {alerts.length === 0 ? (
            <div className="text-[11px] text-slate-500">
              No venues currently breach your custom thresholds. Lower thresholds above to surface watch-list opportunities.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {alerts.slice(0, 6).map((al) => (
                <div
                  key={al.id}
                  className="bg-[#0e1522] border border-slate-800 rounded p-2 text-[11px] flex flex-col justify-between gap-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-bold text-slate-100">{al.sodexSymbol}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${
                        al.severity === 'ACTIONABLE'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-amber-500/20 text-amber-300'
                      }`}
                    >
                      {al.severity}
                    </span>
                  </div>
                  <div className="text-emerald-300 font-mono">{al.headline}</div>
                  <div className="text-slate-400 text-[10px] font-mono">{al.strategy}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Arbitrage Matrix Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-xs font-mono border-collapse">
            <thead>
              <tr className="text-[10px] text-slate-400 border-b border-slate-800 uppercase">
                <th className="text-left py-2 px-2">Asset</th>
                <th className="text-right py-2 px-2 text-emerald-400">SoDEX Perp</th>
                <th className="text-right py-2 px-2">Spot-Perp Basis</th>
                <th className="text-right py-2 px-2">Hyperliquid</th>
                <th className="text-right py-2 px-2">Binance</th>
                <th className="text-right py-2 px-2">Bybit</th>
                <th className="text-right py-2 px-2">OKX</th>
                <th className="text-left py-2 px-2">Optimal Pair</th>
                <th className="text-right py-2 px-2">Gross Spread</th>
                <th className="text-right py-2 px-2 text-cyan-300">Net Carry ({holdingDays}d)</th>
                <th className="text-right py-2 px-2">Action</th>
              </tr>
            </thead>
            <tbody>
              {arbRows.map((r) => (
                <tr
                  key={r.sodexSymbol}
                  className={`border-b border-slate-800/60 hover:bg-slate-800/30 ${
                    r.alertTriggered ? 'bg-emerald-500/5' : ''
                  }`}
                >
                  <td className="py-2 px-2 font-bold text-slate-100">
                    <button
                      onClick={() => onInspectSymbol(r.sodexSymbol)}
                      className="hover:text-cyan-300 underline decoration-slate-700"
                    >
                      {r.baseCoin}
                    </button>
                  </td>
                  <td
                    className={`py-2 px-2 text-right font-semibold ${
                      r.sodexFundingApr >= 0 ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {fmtApr(r.sodexFundingApr)}
                  </td>
                  <td className="py-2 px-2 text-right text-slate-300">
                    {r.sodexSpotPerpBasisBps !== null
                      ? `${r.sodexSpotPerpBasisBps >= 0 ? '+' : ''}${r.sodexSpotPerpBasisBps.toFixed(1)} bp`
                      : '—'}
                  </td>
                  {EXTERNAL_VENUES.map((v) => (
                    <td key={v} className="py-2 px-2 text-right text-slate-300">
                      {fmtApr(r.venueAprs[v])}
                    </td>
                  ))}
                  <td className="py-2 px-2 text-[11px] text-slate-300 whitespace-nowrap">
                    <span className="text-rose-300">S:{r.bestShortVenue}</span> /{' '}
                    <span className="text-emerald-300">L:{r.bestLongVenue}</span>
                  </td>
                  <td className="py-2 px-2 text-right text-slate-200">
                    +{r.grossSpreadAprPct.toFixed(1)}%
                  </td>
                  <td
                    className={`py-2 px-2 text-right font-bold ${
                      r.netCarryAprPct > 0 ? 'text-cyan-300' : 'text-rose-400'
                    }`}
                  >
                    {fmtApr(r.netCarryAprPct)}
                  </td>
                  <td className="py-2 px-2 text-right">
                    <button
                      onClick={() => addLeg(r.sodexSymbol)}
                      className="px-2 py-0.5 rounded bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-300 border border-indigo-500/40 text-[10px]"
                    >
                      + Hedge Leg
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ================================================================= */}
      {/* SECTION B: Multi-Leg Delta-Neutral Portfolio & Stress Simulator   */}
      {/* ================================================================= */}
      <section className="bg-[#0e1522] border border-indigo-500/30 rounded-lg p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Layers className="w-4 h-4 text-indigo-400" />
              v2.0 Delta-Neutral Portfolio Hedge &amp; Liquidation Stress Simulator
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Build multi-leg SoDEX Spot + Perp carry books, stress-test 7d/30d funding-flip drawdowns &amp; ±25% spot shocks, and export deterministic JSON/CSV execution plans.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={`font-mono text-[11px] font-bold px-2.5 py-0.5 rounded border ${
                portfolioSim.portfolioHealth === 'OPTIMAL'
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                  : portfolioSim.portfolioHealth === 'BALANCED'
                    ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50'
                    : 'bg-rose-500/20 text-rose-300 border-rose-500/50'
              }`}
            >
              PORTFOLIO: {portfolioSim.portfolioHealth}
            </span>
            <button
              onClick={() => addLeg()}
              className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white font-semibold inline-flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" /> Add Leg
            </button>
            <button
              onClick={handleCopyJson}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1"
            >
              {copiedJson ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              {copiedJson ? 'Copied' : 'Copy JSON'}
            </button>
            <button
              onClick={handleDownloadJson}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 inline-flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" /> JSON Plan
            </button>
            <button
              onClick={handleDownloadCsv}
              className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 inline-flex items-center gap-1"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" /> CSV Plan
            </button>
          </div>
        </div>

        {/* Portfolio KPI Summary */}
        <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5 text-xs">
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <div className="text-[10px] text-slate-500 uppercase">Total Notional</div>
            <div className="font-mono font-bold text-slate-100 mt-0.5">
              {fmtUsd(portfolioSim.totalNotionalUsd)}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              Capital: {fmtUsd(portfolioSim.totalCapitalRequiredUsd)}
            </div>
          </div>
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <div className="text-[10px] text-slate-500 uppercase">Net Carry APR</div>
            <div
              className={`font-mono font-bold mt-0.5 ${
                portfolioSim.weightedNetCarryAprPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {fmtApr(portfolioSim.weightedNetCarryAprPct)}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              ROE: {fmtApr(portfolioSim.portfolioRoeAprPct)}
            </div>
          </div>
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <div className="text-[10px] text-slate-500 uppercase">Projected 7d / 30d</div>
            <div className="font-mono font-bold text-cyan-300 mt-0.5">
              {fmtUsd(portfolioSim.projected7dNetUsd, true)} / {fmtUsd(portfolioSim.projected30dNetUsd, true)}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              Fees: -{fmtUsd(portfolioSim.totalExecutionCostUsd)}
            </div>
          </div>
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <div className="text-[10px] text-slate-500 uppercase">Net Delta Exposure</div>
            <div
              className={`font-mono font-bold mt-0.5 ${
                Math.abs(portfolioSim.netDeltaPctOfNotional) <= 2 ? 'text-emerald-400' : 'text-amber-300'
              }`}
            >
              {fmtUsd(portfolioSim.netDeltaUsd, true)}
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              {portfolioSim.netDeltaPctOfNotional.toFixed(2)}% of book
            </div>
          </div>
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <div className="text-[10px] text-slate-500 uppercase">Weakest Liq Buffer</div>
            <div
              className={`font-mono font-bold mt-0.5 ${
                portfolioSim.minLiquidationBufferPct >= 25
                  ? 'text-emerald-400'
                  : portfolioSim.minLiquidationBufferPct >= 15
                    ? 'text-amber-300'
                    : 'text-rose-400'
              }`}
            >
              {portfolioSim.minLiquidationBufferPct.toFixed(1)}%
            </div>
            <div className="text-[10px] text-slate-500 font-mono">
              {portfolioSim.weakestLegSymbol ?? '—'}
            </div>
          </div>
          <div className="bg-[#090d14] border border-slate-800 rounded p-2.5">
            <label className="text-[10px] text-slate-500 uppercase block">Spot Borrow APR %</label>
            <input
              type="number"
              min={0}
              max={40}
              step={0.5}
              value={borrowAprPct}
              onChange={(e) => setBorrowAprPct(Math.max(0, Number(e.target.value) || 0))}
              className="mt-1 w-full bg-slate-900 border border-slate-700 rounded px-2 py-0.5 font-mono text-slate-100 text-xs"
            />
          </div>
        </div>

        {/* Interactive Multi-Leg Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-xs font-mono border-collapse">
            <thead>
              <tr className="text-[10px] text-slate-400 border-b border-slate-800 uppercase">
                <th className="text-left py-2 px-2">Contract</th>
                <th className="text-left py-2 px-2">Strategy</th>
                <th className="text-right py-2 px-2">Notional ($)</th>
                <th className="text-right py-2 px-2">Perp Lev</th>
                <th className="text-right py-2 px-2">Hedge %</th>
                <th className="text-center py-2 px-2">Fees</th>
                <th className="text-right py-2 px-2">Liq Price</th>
                <th className="text-right py-2 px-2">Liq Buffer</th>
                <th className="text-right py-2 px-2">Net APR</th>
                <th className="text-right py-2 px-2">30d Net</th>
                <th className="text-center py-2 px-1"></th>
              </tr>
            </thead>
            <tbody>
              {legs.map((leg) => {
                const res = portfolioSim.legs.find((r) => r.id === leg.id);
                return (
                  <tr key={leg.id} className="border-b border-slate-800/60">
                    <td className="py-1.5 px-2">
                      <select
                        value={leg.symbol}
                        onChange={(e) => updateLeg(leg.id, { symbol: e.target.value })}
                        className="bg-[#090d14] border border-slate-700 rounded px-1.5 py-1 text-xs text-slate-100"
                      >
                        {markets.slice(0, 60).map((m) => (
                          <option key={m.symbol} value={m.symbol}>
                            {m.symbol}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-1.5 px-2">
                      <select
                        value={leg.strategy}
                        onChange={(e) =>
                          updateLeg(leg.id, {
                            strategy: e.target.value as 'CASH_AND_CARRY' | 'REVERSE_CARRY',
                          })
                        }
                        className="bg-[#090d14] border border-slate-700 rounded px-1.5 py-1 text-[11px] text-slate-200"
                      >
                        <option value="CASH_AND_CARRY">+Spot / -Perp</option>
                        <option value="REVERSE_CARRY">-Spot / +Perp</option>
                      </select>
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      <input
                        type="number"
                        min={500}
                        step={5000}
                        value={leg.notionalUsd}
                        onChange={(e) =>
                          updateLeg(leg.id, { notionalUsd: Math.max(500, Number(e.target.value) || 0) })
                        }
                        className="w-24 text-right bg-[#090d14] border border-slate-700 rounded px-1.5 py-1 text-slate-100"
                      />
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      <input
                        type="number"
                        min={1}
                        max={20}
                        value={leg.perpLeverage}
                        onChange={(e) =>
                          updateLeg(leg.id, {
                            perpLeverage: Math.max(1, Math.min(20, Number(e.target.value) || 1)),
                          })
                        }
                        className="w-14 text-right bg-[#090d14] border border-slate-700 rounded px-1.5 py-1 text-slate-100"
                      />
                    </td>
                    <td className="py-1.5 px-2 text-right">
                      <input
                        type="number"
                        min={50}
                        max={125}
                        step={5}
                        value={leg.spotHedgeRatioPct ?? 100}
                        onChange={(e) =>
                          updateLeg(leg.id, {
                            spotHedgeRatioPct: Math.max(0, Math.min(150, Number(e.target.value) || 100)),
                          })
                        }
                        className="w-16 text-right bg-[#090d14] border border-slate-700 rounded px-1.5 py-1 text-slate-100"
                      />
                    </td>
                    <td className="py-1.5 px-2 text-center">
                      <button
                        onClick={() =>
                          updateLeg(leg.id, {
                            executionMode: leg.executionMode === 'MAKER' ? 'TAKER' : 'MAKER',
                          })
                        }
                        className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-cyan-300"
                      >
                        {leg.executionMode}
                      </button>
                    </td>
                    <td className="py-1.5 px-2 text-right text-slate-300">
                      ${res ? res.liquidationPrice.toLocaleString() : '—'}
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right font-semibold ${
                        (res?.liquidationBufferPct ?? 0) >= 25
                          ? 'text-emerald-400'
                          : (res?.liquidationBufferPct ?? 0) >= 15
                            ? 'text-amber-300'
                            : 'text-rose-400'
                      }`}
                    >
                      {res ? `${res.liquidationBufferPct.toFixed(1)}%` : '—'}
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right font-semibold ${
                        (res?.netCarryAprPct ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-400'
                      }`}
                    >
                      {res ? fmtApr(res.netCarryAprPct) : '—'}
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right ${
                        (res?.netCarry30dUsd ?? 0) >= 0 ? 'text-cyan-300' : 'text-rose-400'
                      }`}
                    >
                      {res ? fmtUsd(res.netCarry30dUsd, true) : '—'}
                    </td>
                    <td className="py-1.5 px-1 text-center">
                      <button
                        onClick={() => removeLeg(leg.id)}
                        className="p-1 text-slate-500 hover:text-rose-400"
                        title="Remove leg"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* 7d/30d Funding-Flip Drawdown Table + Spot Shock Margin Checks */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-8 bg-[#090d14] border border-slate-800 rounded-lg p-3">
            <div className="text-xs font-semibold text-slate-200 mb-2 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
              7-Day &amp; 30-Day Funding-Flip Drawdown Simulation
            </div>
            <table className="w-full text-xs font-mono">
              <thead>
                <tr className="text-[10px] text-slate-500 border-b border-slate-800">
                  <th className="text-left py-1">Regime Scenario</th>
                  <th className="text-right py-1">7d Net PnL</th>
                  <th className="text-right py-1">7d DD %</th>
                  <th className="text-right py-1">30d Net PnL</th>
                  <th className="text-right py-1">30d DD %</th>
                  <th className="text-right py-1">Status</th>
                </tr>
              </thead>
              <tbody>
                {portfolioSim.stressScenarios.map((sc) => (
                  <tr key={sc.id} className="border-b border-slate-800/50">
                    <td className="py-1.5 text-slate-200">{sc.label}</td>
                    <td
                      className={`py-1.5 text-right ${
                        sc.pnl7dUsd >= 0 ? 'text-emerald-300' : 'text-rose-400'
                      }`}
                    >
                      {fmtUsd(sc.pnl7dUsd, true)}
                    </td>
                    <td className="py-1.5 text-right text-slate-400">{sc.drawdown7dPct.toFixed(2)}%</td>
                    <td
                      className={`py-1.5 text-right font-semibold ${
                        sc.pnl30dUsd >= 0 ? 'text-emerald-300' : 'text-rose-400'
                      }`}
                    >
                      {fmtUsd(sc.pnl30dUsd, true)}
                    </td>
                    <td className="py-1.5 text-right text-slate-400">{sc.drawdown30dPct.toFixed(2)}%</td>
                    <td className="py-1.5 text-right">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] ${
                          sc.status === 'PROFITABLE'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : sc.status === 'BREAKEVEN'
                              ? 'bg-slate-800 text-slate-300'
                              : 'bg-rose-500/15 text-rose-300'
                        }`}
                      >
                        {sc.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="lg:col-span-4 bg-[#090d14] border border-slate-800 rounded-lg p-3 space-y-2">
            <div className="text-xs font-semibold text-slate-200">
              Instantaneous Spot Shock Margin Check
            </div>
            <div className="space-y-1.5">
              {portfolioSim.spotShockChecks.map((chk) => (
                <div
                  key={chk.shockPct}
                  className="flex items-center justify-between text-xs font-mono bg-[#0e1522] border border-slate-800 rounded px-2.5 py-2"
                >
                  <span className="text-slate-300">
                    Spot {chk.shockPct > 0 ? `+${chk.shockPct}%` : `${chk.shockPct}%`}
                  </span>
                  {chk.survives ? (
                    <span className="text-emerald-300">
                      SAFE ({chk.minRemainingBufferPct.toFixed(1)}% left)
                    </span>
                  ) : (
                    <span className="text-rose-400 font-bold">
                      LIQ: {chk.legsLiquidated.join(', ')}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
