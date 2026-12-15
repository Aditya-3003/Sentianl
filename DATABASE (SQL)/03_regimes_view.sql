USE RegimeLensDB;
GO

-- 1. Populate MarketRegimes deterministically from MarketData
TRUNCATE TABLE dbo.MarketRegimes;

INSERT INTO dbo.MarketRegimes (TradeDate, RegimeLabel, VolatilityScore, TrendStrength)
SELECT
    TradeDate,
    CASE
        WHEN DailyReturnPct <= -3.00 OR ABS(DailyReturnPct) >= 2.50 THEN 'Sharp Crash / Trend'
        WHEN IVPercentile >= 70.00 THEN 'High-Vol Expansion'
        ELSE 'Low-Vol Range'
    END AS RegimeLabel,
    ImpliedVolPct AS VolatilityScore,
    CAST(ABS(DailyReturnPct) * 15.0 AS DECIMAL(5,2)) AS TrendStrength
FROM dbo.MarketData
WHERE Symbol = 'BTCUSD';
GO

-- 2. View: Regime Compatibility Score per Strategy
CREATE OR ALTER VIEW dbo.vw_StrategyRegimeFit AS
WITH RegimeStats AS (
    SELECT
        sr.StrategyID,
        mr.RegimeLabel,
        COUNT(*) AS TradingDays,
        AVG(sr.DailyPnLPct) AS AvgDailyReturnPct,
        SUM(CASE WHEN sr.DailyPnLPct > 0 THEN 1 ELSE 0 END) * 100.0 / COUNT(*) AS RegimeWinRatePct
    FROM dbo.StrategyReturns sr
    INNER JOIN dbo.MarketRegimes mr ON sr.TradeDate = mr.TradeDate
    GROUP BY sr.StrategyID, mr.RegimeLabel
)
SELECT
    s.StrategyID,
    s.StrategyName,
    s.StrategyType,
    s.PrimaryAsset,
    s.HeadlineReturnPct,
    s.SharpeRatio,
    s.MaxDrawdownPct,
    rs.RegimeLabel,
    rs.TradingDays,
    CAST(rs.AvgDailyReturnPct AS DECIMAL(8,4)) AS AvgDailyReturnPct,
    CAST(rs.RegimeWinRatePct AS DECIMAL(5,2)) AS RegimeWinRatePct,
    CAST(
        CASE
            WHEN rs.RegimeWinRatePct >= 75 AND rs.AvgDailyReturnPct > 0 THEN 92.0
            WHEN rs.RegimeWinRatePct >= 50 AND rs.AvgDailyReturnPct > 0 THEN 74.0
            ELSE 22.0
        END AS DECIMAL(5,2)
    ) AS RegimeFitScorePct
FROM dbo.Strategies s
INNER JOIN RegimeStats rs ON s.StrategyID = rs.StrategyID;
GO