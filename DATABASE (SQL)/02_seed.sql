-- 1. Seed Marketplace Strategies
INSERT INTO dbo.Strategies (StrategyID, StrategyName, StrategyType, PrimaryAsset, IdealRegime, HeadlineReturnPct, SharpeRatio, MaxDrawdownPct)
VALUES
    ('STRAT_BTC_STRANGLE', 'BTC Short Strangle Pro',   'Option Selling', 'BTCUSD', 'Low-Vol Range',      118.40, 2.35, -14.20),
    ('STRAT_ETH_PUTSELL',  'ETH Momentum Put-Seller',  'Option Selling', 'ETHUSD', 'Low-Vol Range',      124.80, 2.41, -16.50),
    ('STRAT_TREND_FUT',    'Trend-Following Futures',  'Trend Futures',  'BTCUSD', 'Sharp Crash / Trend', 89.20, 1.98,  -9.80),
    ('STRAT_VOL_HEDGE',    'Gamma Breakout Scalper',   'Breakout',       'BTCUSD', 'High-Vol Expansion',  76.50, 1.85, -11.10);
GO

-- 2. Seed User Aarav (₹2,00,000 Capital, Active BTC Short Strangle)
INSERT INTO dbo.Users (UserID, UserName, TotalCapitalINR)
VALUES ('USR_AARAV', 'Aarav', 200000.00);

INSERT INTO dbo.UserSubscriptions (UserID, StrategyID, AllocatedCapital, IsActive, SubscribedOn)
VALUES ('USR_AARAV', 'STRAT_BTC_STRANGLE', 100000.00, 1, '2026-11-15');
GO

-- 3. Seed 15 Days of Market Trade Data (BTCUSD)
INSERT INTO dbo.MarketData (TradeDate, Symbol, ClosePrice, DailyReturnPct, ImpliedVolPct, IVPercentile, FundingRatePct, OpenInterestUSD)
VALUES
    ('2026-11-24', 'BTCUSD', 91200.00,  0.35, 42.0, 32.0, 0.01000, 1850000000),
    ('2026-11-25', 'BTCUSD', 91450.00,  0.27, 41.5, 30.0, 0.01050, 1860000000),
    ('2026-11-26', 'BTCUSD', 91100.00, -0.38, 43.0, 35.0, 0.00950, 1845000000),
    ('2026-11-27', 'BTCUSD', 91600.00,  0.55, 40.8, 28.0, 0.01100, 1880000000),
    ('2026-11-28', 'BTCUSD', 91850.00,  0.27, 40.2, 26.0, 0.01120, 1895000000),
    ('2026-11-29', 'BTCUSD', 90100.00, -1.91, 58.0, 64.0, 0.00400, 1950000000),
    ('2026-11-30', 'BTCUSD', 84690.00, -6.00, 84.5, 92.0, -0.02500, 2240000000), -- Sudden 6% Crash
    ('2026-12-01', 'BTCUSD', 82900.00, -2.11, 86.0, 94.0, -0.03100, 2310000000),
    ('2026-12-02', 'BTCUSD', 84100.00,  1.45, 72.0, 78.0, -0.00800, 2120000000),
    ('2026-12-03', 'BTCUSD', 84500.00,  0.48, 48.0, 44.0, 0.00850, 1980000000),
    ('2026-12-04', 'BTCUSD', 84850.00,  0.41, 44.5, 38.0, 0.00980, 1960000000),
    ('2026-12-05', 'BTCUSD', 85100.00,  0.29, 43.0, 34.0, 0.01020, 1975000000),
    ('2026-12-06', 'BTCUSD', 84900.00, -0.24, 42.5, 33.0, 0.01000, 1970000000),
    ('2026-12-07', 'BTCUSD', 86800.00,  2.24, 68.5, 76.0, 0.01850, 2150000000),
    ('2026-12-08', 'BTCUSD', 87400.00,  0.69, 79.0, 88.0, 0.02100, 2210000000); -- Today: IV at 88th percentile
GO

-- 4. Seed Daily PnL Series for All 4 Strategies Across the Same 15 Days
INSERT INTO dbo.StrategyReturns (StrategyID, TradeDate, DailyPnLPct, CumulativeEquity, DrawdownPct)
VALUES
    -- STRAT_BTC_STRANGLE (Wins in calm days, bleeds heavily in crash/high IV)
    ('STRAT_BTC_STRANGLE', '2026-11-24',  0.85, 100.85,  0.00),
    ('STRAT_BTC_STRANGLE', '2026-11-25',  0.90, 101.76,  0.00),
    ('STRAT_BTC_STRANGLE', '2026-11-26',  0.75, 102.52,  0.00),
    ('STRAT_BTC_STRANGLE', '2026-11-27',  0.95, 103.49,  0.00),
    ('STRAT_BTC_STRANGLE', '2026-11-28',  0.88, 104.40,  0.00),
    ('STRAT_BTC_STRANGLE', '2026-11-29', -2.40, 101.90, -2.40),
    ('STRAT_BTC_STRANGLE', '2026-11-30', -9.80,  91.91, -11.96),
    ('STRAT_BTC_STRANGLE', '2026-12-01', -3.50,  88.70, -15.04),
    ('STRAT_BTC_STRANGLE', '2026-12-02', -1.20,  87.63, -16.06),
    ('STRAT_BTC_STRANGLE', '2026-12-03',  1.10,  88.60, -15.14),
    ('STRAT_BTC_STRANGLE', '2026-12-04',  0.95,  89.44, -14.33),
    ('STRAT_BTC_STRANGLE', '2026-12-05',  0.92,  90.26, -13.55),
    ('STRAT_BTC_STRANGLE', '2026-12-06',  0.85,  91.03, -12.81),
    ('STRAT_BTC_STRANGLE', '2026-12-07', -2.80,  88.48, -15.25),
    ('STRAT_BTC_STRANGLE', '2026-12-08', -1.90,  86.80, -16.86),

    -- STRAT_ETH_PUTSELL (Highly correlated crash behavior with BTC Short Strangle!)
    ('STRAT_ETH_PUTSELL',  '2026-11-24',  0.92, 100.92,  0.00),
    ('STRAT_ETH_PUTSELL',  '2026-11-25',  1.05, 101.98,  0.00),
    ('STRAT_ETH_PUTSELL',  '2026-11-26',  0.65, 102.64,  0.00),
    ('STRAT_ETH_PUTSELL',  '2026-11-27',  1.10, 103.77,  0.00),
    ('STRAT_ETH_PUTSELL',  '2026-11-28',  0.95, 104.76,  0.00),
    ('STRAT_ETH_PUTSELL',  '2026-11-29', -2.90, 101.72, -2.90),
    ('STRAT_ETH_PUTSELL',  '2026-11-30', -11.40, 90.12, -13.97),
    ('STRAT_ETH_PUTSELL',  '2026-12-01', -4.20,  86.34, -17.58),
    ('STRAT_ETH_PUTSELL',  '2026-12-02', -0.90,  85.56, -18.33),
    ('STRAT_ETH_PUTSELL',  '2026-12-03',  1.25,  86.63, -17.31),
    ('STRAT_ETH_PUTSELL',  '2026-12-04',  1.02,  87.51, -16.46),
    ('STRAT_ETH_PUTSELL',  '2026-12-05',  0.98,  88.37, -15.64),
    ('STRAT_ETH_PUTSELL',  '2026-12-06',  0.80,  89.08, -14.97),
    ('STRAT_ETH_PUTSELL',  '2026-12-07', -3.10,  86.32, -17.60),
    ('STRAT_ETH_PUTSELL',  '2026-12-08', -2.20,  84.42, -19.42),

    -- STRAT_TREND_FUT (Uncorrelated hedge: profits during sharp breakouts/crashes!)
    ('STRAT_TREND_FUT',    '2026-11-24', -0.25,  99.75, -0.25),
    ('STRAT_TREND_FUT',    '2026-11-25', -0.20,  99.55, -0.45),
    ('STRAT_TREND_FUT',    '2026-11-26', -0.30,  99.25, -0.75),
    ('STRAT_TREND_FUT',    '2026-11-27',  0.15,  99.40, -0.60),
    ('STRAT_TREND_FUT',    '2026-11-28', -0.15,  99.25, -0.75),
    ('STRAT_TREND_FUT',    '2026-11-29',  1.80, 101.04,  0.00),
    ('STRAT_TREND_FUT',    '2026-11-30',  6.40, 107.50,  0.00),
    ('STRAT_TREND_FUT',    '2026-12-01',  2.90, 110.62,  0.00),
    ('STRAT_TREND_FUT',    '2026-12-02',  0.80, 111.51,  0.00),
    ('STRAT_TREND_FUT',    '2026-12-03', -0.35, 111.12, -0.35),
    ('STRAT_TREND_FUT',    '2026-12-04', -0.20, 110.89, -0.55),
    ('STRAT_TREND_FUT',    '2026-12-05', -0.18, 110.69, -0.73),
    ('STRAT_TREND_FUT',    '2026-12-06', -0.22, 110.45, -0.95),
    ('STRAT_TREND_FUT',    '2026-12-07',  2.35, 113.05,  0.00),
    ('STRAT_TREND_FUT',    '2026-12-08',  1.45, 114.69,  0.00),

    -- STRAT_VOL_HEDGE (Profits during High-Vol Expansion)
    ('STRAT_VOL_HEDGE',    '2026-11-24', -0.30,  99.70, -0.30),
    ('STRAT_VOL_HEDGE',    '2026-11-25', -0.25,  99.45, -0.55),
    ('STRAT_VOL_HEDGE',    '2026-11-26', -0.20,  99.25, -0.75),
    ('STRAT_VOL_HEDGE',    '2026-11-27', -0.15,  99.10, -0.90),
    ('STRAT_VOL_HEDGE',    '2026-11-28', -0.20,  98.90, -1.10),
    ('STRAT_VOL_HEDGE',    '2026-11-29',  1.40, 100.29,  0.00),
    ('STRAT_VOL_HEDGE',    '2026-11-30',  4.80, 105.10,  0.00),
    ('STRAT_VOL_HEDGE',    '2026-12-01',  2.10, 107.31,  0.00),
    ('STRAT_VOL_HEDGE',    '2026-12-02',  1.50, 108.92,  0.00),
    ('STRAT_VOL_HEDGE',    '2026-12-03', -0.30, 108.59, -0.30),
    ('STRAT_VOL_HEDGE',    '2026-12-04', -0.25, 108.32, -0.55),
    ('STRAT_VOL_HEDGE',    '2026-12-05', -0.20, 108.10, -0.75),
    ('STRAT_VOL_HEDGE',    '2026-12-06', -0.15, 107.94, -0.90),
    ('STRAT_VOL_HEDGE',    '2026-12-07',  2.60, 110.75,  0.00),
    ('STRAT_VOL_HEDGE',    '2026-12-08',  2.15, 113.13,  0.00);
GO