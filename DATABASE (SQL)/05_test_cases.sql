USE RegimeLensDB;
GO

-- Test 1: Aarav tries to add ETH Momentum Put-Seller (Triggers High-Risk Alert)
EXEC dbo.sp_EvaluateSubscriptionRisk
    @UserID = 'USR_AARAV',
    @CandidateStrategyID = 'STRAT_ETH_PUTSELL',
    @AsOfDate = '2026-12-08';

-- Test 2: Aarav evaluates Trend-Following Futures instead (Triggers Safe Diversification)
EXEC dbo.sp_EvaluateSubscriptionRisk
    @UserID = 'USR_AARAV',
    @CandidateStrategyID = 'STRAT_TREND_FUT',
    @AsOfDate = '2026-12-08';
GO