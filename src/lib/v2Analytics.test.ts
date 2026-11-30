import { describe, expect, it } from 'vitest';
import type { EnrichedMarket, OrderbookData } from '../types';
import {
  analyzeOrderbookDepthCurve,
  computeVenueArbitrageMatrix,
  serializePortfolioPlanToCsv,
  simulatePortfolioHedge,
  type ExternalVenueFundingQuote,
} from './v2Analytics';

function makeMarket(overrides: Partial<EnrichedMarket> = {}): EnrichedMarket {
  return {
    symbol: 'BTC-USD',
    baseCoin: 'BTC',
    assetClass: 'Crypto',
    contract: {
      id: 1,
      name: 'BTC-USD',
      displayName: 'BTC-USD',
      baseCoin: 'BTC',
      quoteCoin: 'USD',
      pricePrecision: 2,
      quantityPrecision: 4,
      tickSize: '0.1',
      stepSize: '0.001',
      minNotional: '10',
      maxNotional: '5000000',
      maxLeverage: 20,
      initLeverage: 5,
      fundingInterval: 3600,
      makerFee: '0.00015',
      takerFee: '0.0004',
      status: 'TRADING',
      marginTiers: [
        {
          maxNotionalValue: '1000000',
          maintenanceMarginRate: '0.01',
          maxLeverage: 20,
          maintenanceDeduction: '0',
        },
      ],
    },
    markPrice: 60_000,
    indexPrice: 59_980,
    lastPrice: 60_000,
    changePct24h: 1.2,
    quoteVolume24h: 25_000_000,
    openInterestCoins: 200,
    openInterestUsd: 12_000_000,
    oiToVolumeRatio: 0.48,
    fundingRate: 0.00002,
    fundingIntervalSec: 3600,
    annualizedFundingApr: 17.52,
    markIndexBasisBps: 3.33,
    bidPx: 59_995,
    askPx: 60_005,
    spreadBps: 1.67,
    nextFundingTime: Date.now() + 1800_000,
    spotSymbol: 'vBTC_vUSDC',
    spotDisplayName: 'vBTC/vUSDC',
    spotPrice: 59_850,
    spotVolume24h: 8_000_000,
    spotPerpSpreadBps: 25.06,
    conviction: {
      fundingZ: 1.2,
      basisZ: 0.8,
      liquidityZ: 1.1,
      momentumZ: 0.3,
      etfZ: 0.5,
      compositeZ: 0.9,
      score: 71.1,
      direction: 'CARRY SHORT',
      rationale: 'Positive funding carry',
      qualityFlags: [],
    },
    ...overrides,
  };
}

function makeOrderbook(levelsPerSide = 20, depthPerLevelUsd = 40_000, stepBps = 2): OrderbookData {
  const mid = 60_000;
  const bids: [string, string][] = [];
  const asks: [string, string][] = [];
  for (let i = 0; i < levelsPerSide; i++) {
    const bps = 1 + i * stepBps;
    const bidPx = mid * (1 - bps / 10_000);
    const askPx = mid * (1 + bps / 10_000);
    bids.push([bidPx.toFixed(2), (depthPerLevelUsd / bidPx).toFixed(6)]);
    asks.push([askPx.toFixed(2), (depthPerLevelUsd / askPx).toFixed(6)]);
  }
  return {
    blockTime: Date.now(),
    blockHeight: 123456,
    updateID: 99,
    bids,
    asks,
  };
}

describe('BasisFlow v2.0 Wave 4 Analytics Suite', () => {
  describe('Pillar 1: Multi-Venue Funding Arbitrage Matrix & Alert Engine', () => {
    const extQuotes: ExternalVenueFundingQuote[] = [
      {
        venue: 'Hyperliquid',
        baseCoin: 'BTC',
        markPrice: 60_000,
        indexPrice: 59_990,
        fundingRatePerPeriod: -0.000005,
        fundingIntervalSec: 3600,
        annualizedFundingApr: -4.38,
        source: 'LIVE',
        fetchedAt: Date.now(),
      },
      {
        venue: 'Binance',
        baseCoin: 'BTC',
        markPrice: 60_010,
        indexPrice: 59_990,
        fundingRatePerPeriod: 0.00004,
        fundingIntervalSec: 28800,
        annualizedFundingApr: 4.38,
        source: 'LIVE',
        fetchedAt: Date.now(),
      },
      {
        venue: 'Bybit',
        baseCoin: 'ETH',
        markPrice: 2000,
        indexPrice: 2000,
        fundingRatePerPeriod: 0.00005,
        fundingIntervalSec: 28800,
        annualizedFundingApr: 5.475,
        source: 'FALLBACK',
        fetchedAt: Date.now(),
      },
    ];

    it('identifies optimal cross-venue long/short pair and deducts round-trip taker fees accurately', () => {
      const btc = makeMarket({ symbol: 'BTC-USD', baseCoin: 'BTC', annualizedFundingApr: 18.0 });
      const { rows, alerts } = computeVenueArbitrageMatrix({
        sodexMarkets: [btc],
        externalQuotes: extQuotes,
        feeTier: 'TAKER',
        holdingDays: 14,
        alertConfig: {
          minNetArbAprPct: 5,
          minSpotPerpBasisBps: 15,
          minVenueSpreadAprPct: 10,
          onlyExecutableBooks: true,
        },
      });

      expect(rows).toHaveLength(1);
      const r = rows[0];
      expect(r.bestShortVenue).toBe('SoDEX');
      expect(r.bestLongVenue).toBe('Hyperliquid');
      expect(r.grossSpreadAprPct).toBeCloseTo(22.38, 1);
      // Taker round-trip = 2 * (4.0 + 3.5) = 15 bps; annualized over 14d = 0.15 * (365/14) = 3.91%
      expect(r.roundTripFeeBps).toBe(15);
      expect(r.netCarryAprPct).toBeCloseTo(22.38 - 3.91, 1);
      expect(r.alertTriggered).toBe(true);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe('ACTIONABLE');
    });

    it('produces strictly higher net carry for MAKER tier than TAKER tier', () => {
      const btc = makeMarket({ annualizedFundingApr: 14.0 });
      const maker = computeVenueArbitrageMatrix({
        sodexMarkets: [btc],
        externalQuotes: extQuotes,
        feeTier: 'MAKER',
        holdingDays: 7,
        alertConfig: { minNetArbAprPct: 1, minSpotPerpBasisBps: 50, minVenueSpreadAprPct: 50, onlyExecutableBooks: false },
      });
      const taker = computeVenueArbitrageMatrix({
        sodexMarkets: [btc],
        externalQuotes: extQuotes,
        feeTier: 'TAKER',
        holdingDays: 7,
        alertConfig: { minNetArbAprPct: 1, minSpotPerpBasisBps: 50, minVenueSpreadAprPct: 50, onlyExecutableBooks: false },
      });
      expect(maker.rows[0].roundTripFeeBps).toBeLessThan(taker.rows[0].roundTripFeeBps);
      expect(maker.rows[0].netCarryAprPct).toBeGreaterThan(taker.rows[0].netCarryAprPct);
    });

    it('suppresses alerts on thin books when onlyExecutableBooks is enabled', () => {
      const thinEth = makeMarket({
        symbol: 'ETH-USD',
        baseCoin: 'ETH',
        annualizedFundingApr: 35.0,
        quoteVolume24h: 120_000,
        conviction: {
          fundingZ: 2,
          basisZ: 1,
          liquidityZ: -2,
          momentumZ: 0,
          etfZ: 0,
          compositeZ: 0.4,
          score: 55,
          direction: 'CARRY SHORT',
          rationale: 'Thin book',
          qualityFlags: ['THIN_BOOK'],
        },
      });
      const res = computeVenueArbitrageMatrix({
        sodexMarkets: [thinEth],
        externalQuotes: extQuotes,
        feeTier: 'TAKER',
        holdingDays: 14,
        alertConfig: { minNetArbAprPct: 5, minSpotPerpBasisBps: 10, minVenueSpreadAprPct: 10, onlyExecutableBooks: true },
      });
      expect(res.rows[0].executable).toBe(false);
      expect(res.rows[0].alertTriggered).toBe(false);
      expect(res.alerts).toHaveLength(0);
    });
  });

  describe('Pillar 2: SoDEX Orderbook Depth & Slippage Curve Analyzer', () => {
    it('computes monotonic slippage across $10k / $50k / $250k and INSTITUTIONAL health on deep balanced books', () => {
      const deepBook = makeOrderbook(20, 60_000, 1.5); // $1.2M per side
      const res = analyzeOrderbookDepthCurve(deepBook, [10_000, 50_000, 250_000]);

      expect(res.keyTiers).toHaveLength(3);
      const [t10, t50, t250] = res.keyTiers;
      expect(t10.buySlippageBps).toBeLessThanOrEqual(t50.buySlippageBps);
      expect(t50.buySlippageBps).toBeLessThanOrEqual(t250.buySlippageBps);
      expect(t10.sellSlippageBps).toBeLessThanOrEqual(t50.sellSlippageBps);
      expect(t50.sellSlippageBps).toBeLessThanOrEqual(t250.sellSlippageBps);
      expect(t250.buyFillRatioPct).toBe(100);
      expect(t250.sellFillRatioPct).toBe(100);
      expect(Math.abs(res.imbalancePct)).toBeLessThan(1);
      expect(res.healthScore).toBeGreaterThanOrEqual(80);
      expect(res.healthGrade).toBe('INSTITUTIONAL');
    });

    it('detects book exhaustion and downgrades health score on thin skewed orderbooks', () => {
      const thinBook: OrderbookData = {
        blockTime: Date.now(),
        blockHeight: 1,
        updateID: 1,
        bids: [
          ['99.50', '50'],
          ['99.00', '50'],
        ],
        asks: [
          ['100.50', '400'],
          ['101.20', '400'],
        ],
      };
      const res = analyzeOrderbookDepthCurve(thinBook, [10_000, 50_000, 250_000]);
      expect(res.spreadBps).toBeCloseTo(100, 0);
      expect(res.imbalanceRatio).toBeLessThan(-0.5); // ask-heavy
      expect(res.keyTiers[2].buyExhausted).toBe(true);
      expect(res.keyTiers[2].sellExhausted).toBe(true);
      expect(res.healthScore).toBeLessThan(40);
      expect(res.healthGrade).toBe('THIN');
    });

    it('handles null/empty orderbooks gracefully without NaN', () => {
      const res = analyzeOrderbookDepthCurve(null);
      expect(res.healthScore).toBe(0);
      expect(res.healthGrade).toBe('THIN');
      expect(res.keyTiers).toHaveLength(0);
    });
  });

  describe('Pillar 3: Multi-Leg Delta-Neutral Portfolio Hedge & Liquidation Stress Simulator', () => {
    const btc = makeMarket({ symbol: 'BTC-USD', baseCoin: 'BTC', markPrice: 60_000, annualizedFundingApr: 18.0 });
    const sol = makeMarket({ symbol: 'SOL-USD', baseCoin: 'SOL', markPrice: 70, annualizedFundingApr: -12.0 });
    const map = new Map<string, EnrichedMarket>([
      [btc.symbol, btc],
      [sol.symbol, sol],
    ]);

    it('aggregates multi-leg delta-neutral portfolio carry, liquidation buffer, and monotonic 7d/30d stress drawdowns', () => {
      const sim = simulatePortfolioHedge({
        legs: [
          { id: '1', symbol: 'BTC-USD', notionalUsd: 60_000, perpLeverage: 4, strategy: 'CASH_AND_CARRY', executionMode: 'MAKER', spotHedgeRatioPct: 100 },
          { id: '2', symbol: 'SOL-USD', notionalUsd: 40_000, perpLeverage: 3, strategy: 'REVERSE_CARRY', executionMode: 'TAKER', spotHedgeRatioPct: 100 },
        ],
        marketsBySymbol: map,
        borrowAprPct: 3.0,
      });

      expect(sim.legs).toHaveLength(2);
      expect(sim.totalNotionalUsd).toBe(100_000);
      expect(sim.netDeltaUsd).toBe(0);
      expect(sim.weightedGrossFundingAprPct).toBeCloseTo(15.6, 1); // 0.6*18 + 0.4*12
      expect(sim.projected30dNetUsd).toBeGreaterThan(0);
      // 4x leverage on BTC has 24% buffer (1/4 - 0.01); 3x on SOL has 32.33% buffer
      expect(sim.weakestLegSymbol).toBe('BTC-USD');
      expect(sim.minLiquidationBufferPct).toBeCloseTo(24.0, 1);
      // Stress scenarios must be strictly descending from Steady to -2x Flip
      const pnls30 = sim.stressScenarios.map((s) => s.pnl30dUsd);
      for (let i = 1; i < pnls30.length; i++) {
        expect(pnls30[i]).toBeLessThan(pnls30[i - 1]);
      }
      // +25% spot shock liquidates 4x short BTC leg (24% buffer)
      const up25 = sim.spotShockChecks.find((c) => c.shockPct === 25);
      expect(up25?.survives).toBe(false);
      expect(up25?.legsLiquidated).toContain('BTC-USD');
      // +15% spot shock survives
      const up15 = sim.spotShockChecks.find((c) => c.shockPct === 15);
      expect(up15?.survives).toBe(true);
    });

    it('serializes multi-leg execution plan & stress scenarios to valid CSV', () => {
      const sim = simulatePortfolioHedge({
        legs: [
          { id: '1', symbol: 'BTC-USD', notionalUsd: 50_000, perpLeverage: 3, strategy: 'CASH_AND_CARRY', executionMode: 'MAKER' },
        ],
        marketsBySymbol: map,
      });
      const csv = serializePortfolioPlanToCsv(sim);
      expect(csv).toContain('Section,Symbol,Strategy,NotionalUSD');
      expect(csv).toContain('LEG,BTC-USD,CASH_AND_CARRY,50000');
      expect(csv).toContain('StressScenario,Multiplier,PnL7dUSD,PnL30dUSD');
      expect(csv).toContain('Extreme Reversal (-2.0x)');
    });
  });
});
