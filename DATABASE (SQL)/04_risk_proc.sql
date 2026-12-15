USE RegimeLensDB;
GO

CREATE OR ALTER PROCEDURE dbo.sp_EvaluateSubscriptionRisk
    @UserID VARCHAR(20),
    @CandidateStrategyID VARCHAR(20),
    @AsOfDate DATE = '2026-12-08'
AS
BEGIN
    SET NOCOUNT ON;

    -- Identify user's primary active strategy
    DECLARE @ActiveStrategyID VARCHAR(20);
    SELECT TOP 1 @ActiveStrategyID = StrategyID
    FROM dbo.UserSubscriptions
    WHERE UserID = @UserID AND IsActive = 1;

    -- Get current market regime & IV percentile
    DECLARE @CurrentRegime VARCHAR(40), @CurrentIVPct DECIMAL(5,2);
    SELECT
        @CurrentRegime = mr.RegimeLabel,
        @CurrentIVPct = md.IVPercentile
    FROM dbo.MarketRegimes mr
    INNER JOIN dbo.MarketData md ON mr.TradeDate = md.TradeDate AND md.Symbol = 'BTCUSD'
    WHERE mr.TradeDate = @AsOfDate;

    -- Compute Pearson Correlation & Co-Loss Overlap between Active & Candidate Strategy
    WITH PairedReturns AS (
        SELECT
            a.TradeDate,
            a.DailyPnLPct AS ActiveRet,
            c.DailyPnLPct AS CandRet
        FROM dbo.StrategyReturns a
        INNER JOIN dbo.StrategyReturns c
            ON a.TradeDate = c.TradeDate
        WHERE a.StrategyID = @ActiveStrategyID
          AND c.StrategyID = @CandidateStrategyID
    ),
    Stats AS (
        SELECT
            COUNT(*) AS N,
            AVG(ActiveRet) AS MeanA,
            AVG(CandRet) AS MeanC,
            SUM(CASE WHEN ActiveRet < 0 AND CandRet < 0 THEN 1 ELSE 0 END) AS BothLossDays,
            SUM(CASE WHEN ActiveRet < 0 OR CandRet < 0 THEN 1 ELSE 0 END) AS AnyLossDays
        FROM PairedReturns
    ),
    CorrCalc AS (
        SELECT
            CAST(
                (SUM((p.ActiveRet - s.MeanA) * (p.CandRet - s.MeanC))) /
                NULLIF(SQRT(SUM(POWER(p.ActiveRet - s.MeanA, 2)) * SUM(POWER(p.CandRet - s.MeanC, 2))), 0)
            AS DECIMAL(6,4)) AS PearsonCorr,
            CAST(MAX(s.BothLossDays) * 100.0 / NULLIF(MAX(s.AnyLossDays), 0) AS DECIMAL(5,2)) AS DrawdownOverlapPct
        FROM PairedReturns p
        CROSS JOIN Stats s
    )
    SELECT
        @UserID AS UserID,
        @ActiveStrategyID AS ActiveStrategyID,
        @CandidateStrategyID AS CandidateStrategyID,
        cand.StrategyName AS CandidateName,
        @AsOfDate AS EvaluationDate,
        @CurrentRegime AS CurrentMarketRegime,
        @CurrentIVPct AS CurrentIVPercentile,
        rf.RegimeFitScorePct AS CurrentRegimeFitPct,
        CAST(cc.PearsonCorr * 100 AS DECIMAL(5,2)) AS ReturnCorrelationPct,
        cc.DrawdownOverlapPct,
        CASE
            WHEN cc.DrawdownOverlapPct >= 70.0 OR rf.RegimeFitScorePct < 40.0 THEN 'HIGH RISK - DO NOT STACK'
            ELSE 'SAFE DIVERSIFICATION'
        END AS RiskVerdict,
        -- Crash Day (2026-11-30) Combined Portfolio Drawdown (50/50 split)
        (
            SELECT CAST((a.DailyPnLPct + c.DailyPnLPct) / 2.0 AS DECIMAL(6,2))
            FROM dbo.StrategyReturns a
            JOIN dbo.StrategyReturns c ON a.TradeDate = c.TradeDate
            WHERE a.StrategyID = @ActiveStrategyID
              AND c.StrategyID = @CandidateStrategyID
              AND a.TradeDate = '2026-11-30'
        ) AS CrashDayPortfolioReturnPct
    FROM dbo.Strategies cand
    INNER JOIN dbo.vw_StrategyRegimeFit rf
        ON cand.StrategyID = rf.StrategyID AND rf.RegimeLabel = @CurrentRegime
    CROSS JOIN CorrCalc cc
    WHERE cand.StrategyID = @CandidateStrategyID;
END
GO