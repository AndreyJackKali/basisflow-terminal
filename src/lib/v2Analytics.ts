import type { EnrichedMarket, OrderbookData } from '../types';
import { computeBidAskSpreadBps, safeNum, simulateOrderbookSlippage } from './quant';

export type ExternalVenueName = 'Hyperliquid' | 'Binance' | 'Bybit' | 'OKX';
export type VenueName = 'SoDEX' | ExternalVenueName;

export interface ExternalVenueFundingQuote {
  venue: ExternalVenueName;
  baseCoin: string;
  markPrice: number;
  indexPrice: number;
  fundingRatePerPeriod: number;
  fundingIntervalSec: number;
  annualizedFundingApr: number;
  source: 'LIVE' | 'FALLBACK';
  fetchedAt: number;
}

export interface ArbAlertConfig {
  minNetArbAprPct: number;
  minSpotPerpBasisBps: number;
  minVenueSpreadAprPct: number;
  onlyExecutableBooks: boolean;
}

export interface VenueArbRow {
  baseCoin: string;
  sodexSymbol: string;
  sodexMarkPrice: number;
  sodexSpotPrice: number | null;
  sodexSpotPerpBasisBps: number | null;
  sodexVolume24h: number;
  sodexFundingApr: number;
  venueAprs: Partial<Record<ExternalVenueName, number>>;
  venueSources: Partial<Record<ExternalVenueName, 'LIVE' | 'FALLBACK'>>;
  bestLongVenue: VenueName;
  bestShortVenue: VenueName;
  longVenueApr: number;
  shortVenueApr: number;
  grossSpreadAprPct: number;
  roundTripFeeBps: number;
  annualizedFeeDragPct: number;
  netCarryAprPct: number;
  sodexBestDeltaAprPct: number;
  sodexCounterVenue: ExternalVenueName | null;
  sodexLegAction: 'SHORT_SODEX' | 'LONG_SODEX' | 'NEUTRAL';
  executable: boolean;
  alertTriggered: boolean;
  alertReasons: string[];
}

export interface ArbAlertItem {
  id: string;
  baseCoin: string;
  sodexSymbol: string;
  severity: 'ACTIONABLE' | 'WATCH';
  headline: string;
  netCarryAprPct: number;
  grossSpreadAprPct: number;
  spotPerpBasisBps: number | null;
  strategy: string;
}

export const DEFAULT_VENUE_FEES_BPS: Record<VenueName, { maker: number; taker: number }> = {
  SoDEX: { maker: 1.5, taker: 4.0 },
  Hyperliquid: { maker: 1.0, taker: 3.5 },
  Binance: { maker: 2.0, taker: 5.0 },
  Bybit: { maker: 2.0, taker: 5.5 },
  OKX: { maker: 2.0, taker: 5.0 },
};

export function computeVenueArbitrageMatrix(params: {
  sodexMarkets: EnrichedMarket[];
  externalQuotes: ExternalVenueFundingQuote[];
  feeTier: 'TAKER' | 'MAKER';
  holdingDays: number;
  alertConfig: ArbAlertConfig;
}): { rows: VenueArbRow[]; alerts: ArbAlertItem[] } {
  const { sodexMarkets, externalQuotes, feeTier, alertConfig } = params;
  const holdingDays = Math.max(1, Math.min(365, safeNum(params.holdingDays, 14)));

  const extByCoin = new Map<string, ExternalVenueFundingQuote[]>();
  for (const q of externalQuotes) {
    const coin = q.baseCoin.toUpperCase();
    const list = extByCoin.get(coin) ?? [];
    list.push(q);
    extByCoin.set(coin, list);
  }

  const rows: VenueArbRow[] = [];
  const alerts: ArbAlertItem[] = [];

  for (const m of sodexMarkets) {
    const coin = m.baseCoin.toUpperCase();
    const extList = extByCoin.get(coin);
    if (!extList || extList.length === 0) continue;

    const venueAprs: Partial<Record<ExternalVenueName, number>> = {};
    const venueSources: Partial<Record<ExternalVenueName, 'LIVE' | 'FALLBACK'>> = {};
    const allVenues: Array<{ venue: VenueName; apr: number }> = [
      { venue: 'SoDEX', apr: m.annualizedFundingApr },
    ];

    for (const q of extList) {
      venueAprs[q.venue] = q.annualizedFundingApr;
      venueSources[q.venue] = q.source;
      allVenues.push({ venue: q.venue, apr: q.annualizedFundingApr });
    }

    // Best pair: SHORT highest funding venue (collect positive funding), LONG lowest funding venue
    allVenues.sort((a, b) => a.apr - b.apr);
    const bestLong = allVenues[0];
    const bestShort = allVenues[allVenues.length - 1];
    const grossSpreadAprPct = Math.max(0, bestShort.apr - bestLong.apr);

    const longFeeBps =
      feeTier === 'MAKER'
        ? DEFAULT_VENUE_FEES_BPS[bestLong.venue].maker
        : DEFAULT_VENUE_FEES_BPS[bestLong.venue].taker;
    const shortFeeBps =
      feeTier === 'MAKER'
        ? DEFAULT_VENUE_FEES_BPS[bestShort.venue].maker
        : DEFAULT_VENUE_FEES_BPS[bestShort.venue].taker;

    // Entry + exit on both legs = 2 * (longFeeBps + shortFeeBps)
    const roundTripFeeBps = 2 * (longFeeBps + shortFeeBps);
    const annualizedFeeDragPct = (roundTripFeeBps / 100) * (365 / holdingDays);
    const netCarryAprPct = grossSpreadAprPct - annualizedFeeDragPct;

    // Compute SoDEX-anchored best spread vs external venues
    let sodexBestDelta = 0;
    let sodexCounterVenue: ExternalVenueName | null = null;
    let sodexLegAction: 'SHORT_SODEX' | 'LONG_SODEX' | 'NEUTRAL' = 'NEUTRAL';
    for (const q of extList) {
      const delta = m.annualizedFundingApr - q.annualizedFundingApr;
      if (Math.abs(delta) > Math.abs(sodexBestDelta)) {
        sodexBestDelta = delta;
        sodexCounterVenue = q.venue;
        sodexLegAction = delta > 0.5 ? 'SHORT_SODEX' : delta < -0.5 ? 'LONG_SODEX' : 'NEUTRAL';
      }
    }

    const flags = m.conviction.qualityFlags ?? [];
    const executable = !flags.includes('THIN_BOOK') && m.quoteVolume24h >= 500_000;
    const absBasisBps = m.spotPerpSpreadBps !== null ? Math.abs(m.spotPerpSpreadBps) : 0;

    const alertReasons: string[] = [];
    if (netCarryAprPct >= alertConfig.minNetArbAprPct) {
      alertReasons.push(`Net Arb +${netCarryAprPct.toFixed(1)}% APR >= ${alertConfig.minNetArbAprPct}%`);
    }
    if (grossSpreadAprPct >= alertConfig.minVenueSpreadAprPct) {
      alertReasons.push(`Venue Spread ${grossSpreadAprPct.toFixed(1)}% >= ${alertConfig.minVenueSpreadAprPct}%`);
    }
    if (m.spotPerpSpreadBps !== null && absBasisBps >= alertConfig.minSpotPerpBasisBps && !flags.includes('STALE_SPOT')) {
      alertReasons.push(
        `SoDEX Spot-Perp Basis ${m.spotPerpSpreadBps >= 0 ? '+' : ''}${m.spotPerpSpreadBps.toFixed(1)} bps`,
      );
    }

    const alertTriggered =
      alertReasons.length > 0 && (!alertConfig.onlyExecutableBooks || executable);

    const row: VenueArbRow = {
      baseCoin: coin,
      sodexSymbol: m.symbol,
      sodexMarkPrice: m.markPrice,
      sodexSpotPrice: m.spotPrice,
      sodexSpotPerpBasisBps: m.spotPerpSpreadBps,
      sodexVolume24h: m.quoteVolume24h,
      sodexFundingApr: Number(m.annualizedFundingApr.toFixed(2)),
      venueAprs,
      venueSources,
      bestLongVenue: bestLong.venue,
      bestShortVenue: bestShort.venue,
      longVenueApr: Number(bestLong.apr.toFixed(2)),
      shortVenueApr: Number(bestShort.apr.toFixed(2)),
      grossSpreadAprPct: Number(grossSpreadAprPct.toFixed(2)),
      roundTripFeeBps: Number(roundTripFeeBps.toFixed(2)),
      annualizedFeeDragPct: Number(annualizedFeeDragPct.toFixed(2)),
      netCarryAprPct: Number(netCarryAprPct.toFixed(2)),
      sodexBestDeltaAprPct: Number(sodexBestDelta.toFixed(2)),
      sodexCounterVenue,
      sodexLegAction,
      executable,
      alertTriggered,
      alertReasons,
    };
    rows.push(row);

    if (alertTriggered) {
      alerts.push({
        id: `arb-${coin}`,
        baseCoin: coin,
        sodexSymbol: m.symbol,
        severity: netCarryAprPct >= alertConfig.minNetArbAprPct && executable ? 'ACTIONABLE' : 'WATCH',
        headline: alertReasons[0],
        netCarryAprPct: row.netCarryAprPct,
        grossSpreadAprPct: row.grossSpreadAprPct,
        spotPerpBasisBps: row.sodexSpotPerpBasisBps,
        strategy: `SHORT ${bestShort.venue} (${bestShort.apr.toFixed(1)}%) / LONG ${bestLong.venue} (${bestLong.apr.toFixed(1)}%)`,
      });
    }
  }

  rows.sort((a, b) => b.netCarryAprPct - a.netCarryAprPct);
  alerts.sort((a, b) => b.netCarryAprPct - a.netCarryAprPct);
  return { rows, alerts };
}

// ============================================================================
// PILLAR 2: SoDEX Orderbook Depth & Multi-Size Slippage Curve Analyzer
// ============================================================================

export interface SlippageTierPoint {
  notionalUsd: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  buyVwap: number;
  sellVwap: number;
  buyFillRatioPct: number;
  sellFillRatioPct: number;
  buyLevels: number;
  sellLevels: number;
  buyExhausted: boolean;
  sellExhausted: boolean;
}

export interface OrderbookHealthAnalysis {
  midPrice: number;
  bestBid: number;
  bestAsk: number;
  spreadBps: number;
  totalBidDepthUsd: number;
  totalAskDepthUsd: number;
  top5BidDepthUsd: number;
  top5AskDepthUsd: number;
  depthWithin25BpsUsd: number;
  depthWithin50BpsUsd: number;
  imbalanceRatio: number; // [-1, +1] where +1 is 100% bids, -1 is 100% asks
  imbalancePct: number; // [-100, +100]
  keyTiers: SlippageTierPoint[]; // [$10k, $50k, $250k]
  curvePoints: SlippageTierPoint[]; // smooth curve [$2.5k, $10k, $25k, $50k, $100k, $250k]
  healthScore: number; // 0-100
  healthGrade: 'INSTITUTIONAL' | 'TRADABLE' | 'CAUTIOUS' | 'THIN';
  summary: string;
}

function sumDepthWithinBps(
  levels: [string, string][],
  midPrice: number,
  maxBps: number,
): number {
  if (midPrice <= 0) return 0;
  let total = 0;
  for (const [pStr, qStr] of levels) {
    const px = safeNum(pStr);
    const qty = safeNum(qStr);
    if (px <= 0 || qty <= 0) continue;
    const distBps = (Math.abs(px - midPrice) / midPrice) * 10_000;
    if (distBps <= maxBps) {
      total += px * qty;
    }
  }
  return total;
}

export function analyzeOrderbookDepthCurve(
  orderbook: OrderbookData | null,
  keySizesUsd: number[] = [10_000, 50_000, 250_000],
): OrderbookHealthAnalysis {
  if (!orderbook || orderbook.bids.length === 0 || orderbook.asks.length === 0) {
    return {
      midPrice: 0,
      bestBid: 0,
      bestAsk: 0,
      spreadBps: 0,
      totalBidDepthUsd: 0,
      totalAskDepthUsd: 0,
      top5BidDepthUsd: 0,
      top5AskDepthUsd: 0,
      depthWithin25BpsUsd: 0,
      depthWithin50BpsUsd: 0,
      imbalanceRatio: 0,
      imbalancePct: 0,
      keyTiers: [],
      curvePoints: [],
      healthScore: 0,
      healthGrade: 'THIN',
      summary: 'Awaiting live SoDEX L2 orderbook snapshot.',
    };
  }

  const bestBid = safeNum(orderbook.bids[0][0]);
  const bestAsk = safeNum(orderbook.asks[0][0]);
  const midPrice = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : 0;
  const spreadBps = computeBidAskSpreadBps(bestBid, bestAsk);

  const sumUsd = (levels: [string, string][], limit?: number) =>
    levels.slice(0, limit ?? levels.length).reduce((acc, [p, q]) => acc + safeNum(p) * safeNum(q), 0);

  const totalBidDepthUsd = sumUsd(orderbook.bids);
  const totalAskDepthUsd = sumUsd(orderbook.asks);
  const top5BidDepthUsd = sumUsd(orderbook.bids, 5);
  const top5AskDepthUsd = sumUsd(orderbook.asks, 5);

  const totalDepth = totalBidDepthUsd + totalAskDepthUsd;
  const imbalanceRatio = totalDepth > 0 ? (totalBidDepthUsd - totalAskDepthUsd) / totalDepth : 0;
  const imbalancePct = imbalanceRatio * 100;

  const depthWithin25BpsUsd =
    sumDepthWithinBps(orderbook.bids, midPrice, 25) +
    sumDepthWithinBps(orderbook.asks, midPrice, 25);
  const depthWithin50BpsUsd =
    sumDepthWithinBps(orderbook.bids, midPrice, 50) +
    sumDepthWithinBps(orderbook.asks, midPrice, 50);

  const evalSize = (notionalUsd: number): SlippageTierPoint => {
    const buy = simulateOrderbookSlippage(orderbook.asks, 'BUY', notionalUsd, midPrice);
    const sell = simulateOrderbookSlippage(orderbook.bids, 'SELL', notionalUsd, midPrice);
    return {
      notionalUsd,
      buySlippageBps: Number(buy.slippageBps.toFixed(2)),
      sellSlippageBps: Number(sell.slippageBps.toFixed(2)),
      buyVwap: buy.vwapPrice,
      sellVwap: sell.vwapPrice,
      buyFillRatioPct: Number(
        (notionalUsd > 0 ? Math.min(100, (buy.filledNotionalUsd / notionalUsd) * 100) : 0).toFixed(1),
      ),
      sellFillRatioPct: Number(
        (notionalUsd > 0 ? Math.min(100, (sell.filledNotionalUsd / notionalUsd) * 100) : 0).toFixed(1),
      ),
      buyLevels: buy.levelsConsumed,
      sellLevels: sell.levelsConsumed,
      buyExhausted: buy.exhaustedBook,
      sellExhausted: sell.exhaustedBook,
    };
  };

  const curveSizes = Array.from(
    new Set([2_500, ...keySizesUsd, 25_000, 100_000].filter((x) => x > 0)),
  ).sort((a, b) => a - b);

  const curvePoints = curveSizes.map(evalSize);
  const keyTiers = keySizesUsd.map((sz) => curvePoints.find((c) => c.notionalUsd === sz) ?? evalSize(sz));

  // Deterministic 0-100 Liquidity Health Score:
  // 1) Spread tightness (0-30 pts): <=2 bps => 30, >=50 bps => 0
  const spreadScore = Math.max(0, Math.min(30, 30 * (1 - Math.max(0, spreadBps - 2) / 48)));
  // 2) $50k round-trip impact (0-30 pts): <=5 bps avg => 30, >=80 bps or exhausted => 0
  const tier50k = keyTiers.find((t) => t.notionalUsd === 50_000) ?? evalSize(50_000);
  const avg50kSlip = (tier50k.buySlippageBps + tier50k.sellSlippageBps) / 2;
  const fill50kFactor = Math.min(tier50k.buyFillRatioPct, tier50k.sellFillRatioPct) / 100;
  const impact50kScore =
    Math.max(0, Math.min(30, 30 * (1 - Math.max(0, avg50kSlip - 3) / 75))) * fill50kFactor;
  // 3) $250k fillability & ±50bps depth (0-25 pts)
  const tier250k = keyTiers.find((t) => t.notionalUsd === 250_000) ?? evalSize(250_000);
  const fill250kRatio = (tier250k.buyFillRatioPct + tier250k.sellFillRatioPct) / 200;
  const depth50BpsScore = Math.min(1, depthWithin50BpsUsd / 500_000);
  const depthScore = (fill250kRatio * 15 + depth50BpsScore * 10);
  // 4) Book symmetry / balance (0-15 pts): |imbalance| = 0 => 15, >= 0.8 => 0
  const balanceScore = Math.max(0, Math.min(15, 15 * (1 - Math.abs(imbalanceRatio) / 0.8)));

  const healthScore = Math.round(Math.max(0, Math.min(100, spreadScore + impact50kScore + depthScore + balanceScore)));
  const healthGrade: OrderbookHealthAnalysis['healthGrade'] =
    healthScore >= 80
      ? 'INSTITUTIONAL'
      : healthScore >= 60
        ? 'TRADABLE'
        : healthScore >= 38
          ? 'CAUTIOUS'
          : 'THIN';

  const biasText =
    imbalancePct > 12
      ? `Bid-heavy (+${imbalancePct.toFixed(1)}%)`
      : imbalancePct < -12
        ? `Ask-heavy (${imbalancePct.toFixed(1)}%)`
        : `Balanced (${imbalancePct >= 0 ? '+' : ''}${imbalancePct.toFixed(1)}%)`;

  const summary = `${healthGrade} (${healthScore}/100) · Spread ${spreadBps.toFixed(1)} bps · $50k avg slip ${avg50kSlip.toFixed(1)} bps · ${biasText}`;

  return {
    midPrice,
    bestBid,
    bestAsk,
    spreadBps: Number(spreadBps.toFixed(2)),
    totalBidDepthUsd: Math.round(totalBidDepthUsd),
    totalAskDepthUsd: Math.round(totalAskDepthUsd),
    top5BidDepthUsd: Math.round(top5BidDepthUsd),
    top5AskDepthUsd: Math.round(top5AskDepthUsd),
    depthWithin25BpsUsd: Math.round(depthWithin25BpsUsd),
    depthWithin50BpsUsd: Math.round(depthWithin50BpsUsd),
    imbalanceRatio: Number(imbalanceRatio.toFixed(4)),
    imbalancePct: Number(imbalancePct.toFixed(2)),
    keyTiers,
    curvePoints,
    healthScore,
    healthGrade,
    summary,
  };
}

// ============================================================================
// PILLAR 3: Multi-Leg Delta-Neutral Portfolio Hedge & Liquidation Stress Engine
// ============================================================================

export interface PortfolioHedgeLegInput {
  id: string;
  symbol: string;
  notionalUsd: number;
  perpLeverage: number;
  strategy: 'CASH_AND_CARRY' | 'REVERSE_CARRY';
  executionMode: 'MAKER' | 'TAKER';
  spotHedgeRatioPct?: number; // default 100% (1.0x spot hedge vs perp notional)
}

export interface PortfolioHedgeLegResult {
  id: string;
  symbol: string;
  baseCoin: string;
  strategy: 'CASH_AND_CARRY' | 'REVERSE_CARRY';
  notionalUsd: number;
  spotLegUsd: number;
  perpLegUsd: number;
  perpMarginUsd: number;
  totalCapitalUsd: number;
  perpLeverage: number;
  markPrice: number;
  spotQty: number;
  perpQty: number;
  residualDeltaUsd: number;
  grossFundingAprPct: number;
  roundTripCostBps: number;
  executionCostUsd: number;
  netCarry7dUsd: number;
  netCarry30dUsd: number;
  netCarryAprPct: number;
  liquidationPrice: number;
  liquidationBufferPct: number;
  maintenanceMarginRate: number;
  riskTier: 'SAFE' | 'MODERATE' | 'ELEVATED' | 'CRITICAL';
}

export interface PortfolioStressScenario {
  id: 'steady' | 'decay_50' | 'flat_0' | 'flip_1x' | 'flip_2x';
  label: string;
  multiplier: number;
  pnl7dUsd: number;
  pnl30dUsd: number;
  drawdown7dPct: number;
  drawdown30dPct: number;
  status: 'PROFITABLE' | 'BREAKEVEN' | 'DRAWDOWN';
}

export interface SpotShockCheck {
  shockPct: number;
  legsLiquidated: string[];
  minRemainingBufferPct: number;
  survives: boolean;
}

export interface PortfolioHedgeSimulationResult {
  generatedAtUtc: string;
  legs: PortfolioHedgeLegResult[];
  totalNotionalUsd: number;
  totalCapitalRequiredUsd: number;
  totalPerpMarginUsd: number;
  totalExecutionCostUsd: number;
  netDeltaUsd: number;
  netDeltaPctOfNotional: number;
  weightedGrossFundingAprPct: number;
  weightedNetCarryAprPct: number;
  portfolioRoeAprPct: number;
  projected7dNetUsd: number;
  projected30dNetUsd: number;
  weakestLegSymbol: string | null;
  minLiquidationBufferPct: number;
  weightedLiquidationBufferPct: number;
  stressScenarios: PortfolioStressScenario[];
  spotShockChecks: SpotShockCheck[];
  portfolioHealth: 'OPTIMAL' | 'BALANCED' | 'STRESSED';
}

export function simulatePortfolioHedge(params: {
  legs: PortfolioHedgeLegInput[];
  marketsBySymbol: Map<string, EnrichedMarket>;
  borrowAprPct?: number;
}): PortfolioHedgeSimulationResult {
  const borrowAprPct = Math.max(0, safeNum(params.borrowAprPct, 3.5));
  const legResults: PortfolioHedgeLegResult[] = [];

  for (const leg of params.legs) {
    const market = params.marketsBySymbol.get(leg.symbol);
    if (!market || market.markPrice <= 0) continue;

    const notionalUsd = Math.max(0, safeNum(leg.notionalUsd));
    if (notionalUsd <= 0) continue;

    const maxLev = Math.max(1, market.contract.maxLeverage || 20);
    const perpLeverage = Math.max(1, Math.min(maxLev, safeNum(leg.perpLeverage, 3)));
    const spotHedgeRatio = Math.max(0, Math.min(1.5, safeNum(leg.spotHedgeRatioPct ?? 100, 100) / 100));

    const spotLegUsd = notionalUsd * spotHedgeRatio;
    const perpLegUsd = notionalUsd;
    const perpMarginUsd = perpLegUsd / perpLeverage;
    const totalCapitalUsd = spotLegUsd + perpMarginUsd;

    // Cash-and-carry: LONG spot (+spotLegUsd), SHORT perp (-perpLegUsd)
    // Reverse carry: SHORT spot (-spotLegUsd), LONG perp (+perpLegUsd)
    const residualDeltaUsd =
      leg.strategy === 'CASH_AND_CARRY' ? spotLegUsd - perpLegUsd : perpLegUsd - spotLegUsd;

    // Positive funding pays SHORT perp (CASH_AND_CARRY); negative funding pays LONG perp (REVERSE_CARRY)
    const grossFundingAprPct =
      leg.strategy === 'CASH_AND_CARRY' ? market.annualizedFundingApr : -market.annualizedFundingApr;

    const perpFeeBps =
      (leg.executionMode === 'MAKER'
        ? safeNum(market.contract.makerFee, 0.00015)
        : safeNum(market.contract.takerFee, 0.0004)) * 10_000;
    const spotFeeBps = leg.executionMode === 'MAKER' ? 2.0 : 5.0;
    const halfSpreadBps = Math.max(0.5, market.spreadBps / 2);
    // Round-trip entry+exit on both legs + spread impact
    const roundTripCostBps = 2 * (perpFeeBps + spotFeeBps) + (leg.executionMode === 'TAKER' ? 2 * halfSpreadBps : halfSpreadBps * 0.5);
    const executionCostUsd = (notionalUsd * roundTripCostBps) / 10_000;

    // Reverse carry incurs spot borrow cost
    const legBorrowAprPct = leg.strategy === 'REVERSE_CARRY' ? borrowAprPct : 0;

    const gross7d = notionalUsd * ((grossFundingAprPct - legBorrowAprPct) / 100) * (7 / 365);
    const gross30d = notionalUsd * ((grossFundingAprPct - legBorrowAprPct) / 100) * (30 / 365);
    const netCarry7dUsd = gross7d - executionCostUsd;
    const netCarry30dUsd = gross30d - executionCostUsd;
    const netCarryAprPct =
      grossFundingAprPct - legBorrowAprPct - (roundTripCostBps / 100) * (365 / 30);

    const mmr = safeNum(market.contract.marginTiers?.[0]?.maintenanceMarginRate, 0.01);
    const bufferFrac = Math.max(0.01, 1 / perpLeverage - mmr);
    const liquidationBufferPct = bufferFrac * 100;
    // Cash-and-carry is SHORT perp -> liquidated if price rises by bufferFrac
    // Reverse-carry is LONG perp -> liquidated if price drops by bufferFrac
    const liquidationPrice =
      leg.strategy === 'CASH_AND_CARRY'
        ? market.markPrice * (1 + bufferFrac)
        : market.markPrice * Math.max(0.0001, 1 - bufferFrac);

    const riskTier: PortfolioHedgeLegResult['riskTier'] =
      liquidationBufferPct >= 30
        ? 'SAFE'
        : liquidationBufferPct >= 18
          ? 'MODERATE'
          : liquidationBufferPct >= 10
            ? 'ELEVATED'
            : 'CRITICAL';

    legResults.push({
      id: leg.id,
      symbol: market.symbol,
      baseCoin: market.baseCoin,
      strategy: leg.strategy,
      notionalUsd: Number(notionalUsd.toFixed(2)),
      spotLegUsd: Number(spotLegUsd.toFixed(2)),
      perpLegUsd: Number(perpLegUsd.toFixed(2)),
      perpMarginUsd: Number(perpMarginUsd.toFixed(2)),
      totalCapitalUsd: Number(totalCapitalUsd.toFixed(2)),
      perpLeverage,
      markPrice: market.markPrice,
      spotQty: Number((spotLegUsd / market.markPrice).toFixed(6)),
      perpQty: Number((perpLegUsd / market.markPrice).toFixed(6)),
      residualDeltaUsd: Number(residualDeltaUsd.toFixed(2)),
      grossFundingAprPct: Number(grossFundingAprPct.toFixed(2)),
      roundTripCostBps: Number(roundTripCostBps.toFixed(2)),
      executionCostUsd: Number(executionCostUsd.toFixed(2)),
      netCarry7dUsd: Number(netCarry7dUsd.toFixed(2)),
      netCarry30dUsd: Number(netCarry30dUsd.toFixed(2)),
      netCarryAprPct: Number(netCarryAprPct.toFixed(2)),
      liquidationPrice: Number(liquidationPrice.toFixed(Math.min(4, market.contract.pricePrecision || 2))),
      liquidationBufferPct: Number(liquidationBufferPct.toFixed(2)),
      maintenanceMarginRate: mmr,
      riskTier,
    });
  }

  const totalNotionalUsd = legResults.reduce((a, l) => a + l.notionalUsd, 0);
  const totalCapitalRequiredUsd = legResults.reduce((a, l) => a + l.totalCapitalUsd, 0);
  const totalPerpMarginUsd = legResults.reduce((a, l) => a + l.perpMarginUsd, 0);
  const totalExecutionCostUsd = legResults.reduce((a, l) => a + l.executionCostUsd, 0);
  const netDeltaUsd = legResults.reduce((a, l) => a + l.residualDeltaUsd, 0);
  const netDeltaPctOfNotional = totalNotionalUsd > 0 ? (netDeltaUsd / totalNotionalUsd) * 100 : 0;

  const weightedGrossFundingAprPct =
    totalNotionalUsd > 0
      ? legResults.reduce((a, l) => a + l.grossFundingAprPct * l.notionalUsd, 0) / totalNotionalUsd
      : 0;
  const weightedNetCarryAprPct =
    totalNotionalUsd > 0
      ? legResults.reduce((a, l) => a + l.netCarryAprPct * l.notionalUsd, 0) / totalNotionalUsd
      : 0;
  const projected7dNetUsd = legResults.reduce((a, l) => a + l.netCarry7dUsd, 0);
  const projected30dNetUsd = legResults.reduce((a, l) => a + l.netCarry30dUsd, 0);
  const portfolioRoeAprPct =
    totalCapitalRequiredUsd > 0 ? ((projected30dNetUsd * (365 / 30)) / totalCapitalRequiredUsd) * 100 : 0;

  let weakestLegSymbol: string | null = null;
  let minLiquidationBufferPct = legResults.length > 0 ? Infinity : 0;
  for (const l of legResults) {
    if (l.liquidationBufferPct < minLiquidationBufferPct) {
      minLiquidationBufferPct = l.liquidationBufferPct;
      weakestLegSymbol = l.symbol;
    }
  }
  const weightedLiquidationBufferPct =
    totalNotionalUsd > 0
      ? legResults.reduce((a, l) => a + l.liquidationBufferPct * l.notionalUsd, 0) / totalNotionalUsd
      : 0;

  // 7d & 30d Funding-Flip Drawdown Simulation
  const scenarioDefs: Array<{ id: PortfolioStressScenario['id']; label: string; mult: number }> = [
    { id: 'steady', label: 'Steady Carry (1.0x)', mult: 1.0 },
    { id: 'decay_50', label: 'Crowded Decay (0.5x)', mult: 0.5 },
    { id: 'flat_0', label: 'Funding Flat (0.0x)', mult: 0.0 },
    { id: 'flip_1x', label: 'Funding Flip (-1.0x)', mult: -1.0 },
    { id: 'flip_2x', label: 'Extreme Reversal (-2.0x)', mult: -2.0 },
  ];

  const stressScenarios: PortfolioStressScenario[] = scenarioDefs.map((s) => {
    let pnl7d = 0;
    let pnl30d = 0;
    for (const l of legResults) {
      // If funding is already adverse, extreme flip still stresses negatively
      const baseRate = Math.abs(l.grossFundingAprPct) * (s.mult < 0 ? s.mult : Math.sign(l.grossFundingAprPct || 1) * s.mult);
      const borrow = l.strategy === 'REVERSE_CARRY' ? borrowAprPct : 0;
      const effApr = baseRate - borrow;
      pnl7d += l.notionalUsd * (effApr / 100) * (7 / 365) - l.executionCostUsd;
      pnl30d += l.notionalUsd * (effApr / 100) * (30 / 365) - l.executionCostUsd;
    }
    const dd7 = totalCapitalRequiredUsd > 0 ? Math.min(0, (pnl7d / totalCapitalRequiredUsd) * 100) : 0;
    const dd30 = totalCapitalRequiredUsd > 0 ? Math.min(0, (pnl30d / totalCapitalRequiredUsd) * 100) : 0;
    return {
      id: s.id,
      label: s.label,
      multiplier: s.mult,
      pnl7dUsd: Number(pnl7d.toFixed(2)),
      pnl30dUsd: Number(pnl30d.toFixed(2)),
      drawdown7dPct: Number(dd7.toFixed(2)),
      drawdown30dPct: Number(dd30.toFixed(2)),
      status: pnl30d > 10 ? 'PROFITABLE' : pnl30d >= -10 ? 'BREAKEVEN' : 'DRAWDOWN',
    };
  });

  // Spot Price Shock Margin Stress Checks (+15%, +25%, -15%, -25%)
  const spotShockChecks: SpotShockCheck[] = [15, 25, -15, -25].map((shockPct) => {
    const legsLiquidated: string[] = [];
    let minRem = legResults.length > 0 ? Infinity : 0;
    for (const l of legResults) {
      // Adverse move: +shock for CASH_AND_CARRY (short perp), -shock for REVERSE_CARRY (long perp)
      const adverseMovePct = l.strategy === 'CASH_AND_CARRY' ? shockPct : -shockPct;
      const remaining = l.liquidationBufferPct - Math.max(0, adverseMovePct);
      if (remaining <= 0) legsLiquidated.push(l.symbol);
      if (remaining < minRem) minRem = remaining;
    }
    return {
      shockPct,
      legsLiquidated,
      minRemainingBufferPct: Number((Number.isFinite(minRem) ? minRem : 0).toFixed(2)),
      survives: legsLiquidated.length === 0,
    };
  });

  const portfolioHealth: PortfolioHedgeSimulationResult['portfolioHealth'] =
    legResults.length === 0 || minLiquidationBufferPct < 12 || weightedNetCarryAprPct < 0
      ? 'STRESSED'
      : minLiquidationBufferPct >= 22 && Math.abs(netDeltaPctOfNotional) <= 5
        ? 'OPTIMAL'
        : 'BALANCED';

  return {
    generatedAtUtc: new Date().toISOString(),
    legs: legResults,
    totalNotionalUsd: Number(totalNotionalUsd.toFixed(2)),
    totalCapitalRequiredUsd: Number(totalCapitalRequiredUsd.toFixed(2)),
    totalPerpMarginUsd: Number(totalPerpMarginUsd.toFixed(2)),
    totalExecutionCostUsd: Number(totalExecutionCostUsd.toFixed(2)),
    netDeltaUsd: Number(netDeltaUsd.toFixed(2)),
    netDeltaPctOfNotional: Number(netDeltaPctOfNotional.toFixed(2)),
    weightedGrossFundingAprPct: Number(weightedGrossFundingAprPct.toFixed(2)),
    weightedNetCarryAprPct: Number(weightedNetCarryAprPct.toFixed(2)),
    portfolioRoeAprPct: Number(portfolioRoeAprPct.toFixed(2)),
    projected7dNetUsd: Number(projected7dNetUsd.toFixed(2)),
    projected30dNetUsd: Number(projected30dNetUsd.toFixed(2)),
    weakestLegSymbol,
    minLiquidationBufferPct: Number(minLiquidationBufferPct.toFixed(2)),
    weightedLiquidationBufferPct: Number(weightedLiquidationBufferPct.toFixed(2)),
    stressScenarios,
    spotShockChecks,
    portfolioHealth,
  };
}

function csvEsc(val: unknown): string {
  const s = String(val ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function serializePortfolioPlanToCsv(sim: PortfolioHedgeSimulationResult): string {
  const lines: string[] = [
    [
      'Section',
      'Symbol',
      'Strategy',
      'NotionalUSD',
      'SpotLegUSD',
      'PerpMarginUSD',
      'Leverage',
      'MarkPrice',
      'LiquidationPrice',
      'LiqBufferPct',
      'GrossFundingAPR',
      'NetCarryAPR',
      'Net7dUSD',
      'Net30dUSD',
      'RiskTier',
    ].join(','),
  ];

  for (const l of sim.legs) {
    lines.push(
      [
        'LEG',
        l.symbol,
        l.strategy,
        l.notionalUsd,
        l.spotLegUsd,
        l.perpMarginUsd,
        l.perpLeverage,
        l.markPrice,
        l.liquidationPrice,
        l.liquidationBufferPct,
        l.grossFundingAprPct,
        l.netCarryAprPct,
        l.netCarry7dUsd,
        l.netCarry30dUsd,
        l.riskTier,
      ]
        .map(csvEsc)
        .join(','),
    );
  }

  lines.push('');
  lines.push(['StressScenario', 'Multiplier', 'PnL7dUSD', 'PnL30dUSD', 'Drawdown7dPct', 'Drawdown30dPct', 'Status'].join(','));
  for (const s of sim.stressScenarios) {
    lines.push(
      [s.label, s.multiplier, s.pnl7dUsd, s.pnl30dUsd, s.drawdown7dPct, s.drawdown30dPct, s.status]
        .map(csvEsc)
        .join(','),
    );
  }

  return lines.join('\n');
}
