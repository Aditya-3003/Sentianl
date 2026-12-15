-- 1. Create and switch to the RegimeLens database
IF DB_ID('RegimeLensDB') IS NOT NULL
BEGIN
    ALTER DATABASE RegimeLensDB SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
    DROP DATABASE RegimeLensDB;
END
GO

CREATE DATABASE RegimeLensDB;
GO

USE RegimeLensDB;
GO

-- 2. Raw & Cleaned Market Trade Data (OHLCV, Implied Volatility, Open Interest, Funding)
CREATE TABLE dbo.MarketData (
    MarketDataID      INT IDENTITY(1,1) PRIMARY KEY,
    TradeDate         DATE NOT NULL,
    Symbol            VARCHAR(20) NOT NULL,          -- e.g., 'BTCUSD', 'ETHUSD'
    ClosePrice        DECIMAL(18, 2) NOT NULL,
    DailyReturnPct    DECIMAL(10, 4) NOT NULL,
    ImpliedVolPct     DECIMAL(6, 2) NOT NULL,        -- IV %
    IVPercentile      DECIMAL(5, 2) NOT NULL,        -- 0 to 100
    FundingRatePct    DECIMAL(8, 5) NOT NULL,
    OpenInterestUSD   DECIMAL(18, 2) NOT NULL,
    CONSTRAINT UQ_MarketData_Date_Symbol UNIQUE (TradeDate, Symbol)
);
GO

-- 3. Market Regime Classification Table (Populated by SQL rules or Python GMM/K-Means)
CREATE TABLE dbo.MarketRegimes (
    RegimeID          INT IDENTITY(1,1) PRIMARY KEY,
    TradeDate         DATE NOT NULL UNIQUE,
    RegimeLabel       VARCHAR(40) NOT NULL,          -- 'Low-Vol Range', 'High-Vol Expansion', 'Sharp Crash / Trend'
    VolatilityScore   DECIMAL(5, 2) NOT NULL,
    TrendStrength     DECIMAL(5, 2) NOT NULL
);
GO

-- 4. Algo Marketplace Strategy Metadata
CREATE TABLE dbo.Strategies (
    StrategyID        VARCHAR(20) PRIMARY KEY,
    StrategyName      VARCHAR(100) NOT NULL,
    StrategyType      VARCHAR(50) NOT NULL,          -- 'Option Selling', 'Trend Futures', 'Mean Reversion'
    PrimaryAsset      VARCHAR(20) NOT NULL,
    IdealRegime       VARCHAR(40) NOT NULL,
    HeadlineReturnPct DECIMAL(8, 2) NOT NULL,
    SharpeRatio       DECIMAL(5, 2) NOT NULL,
    MaxDrawdownPct    DECIMAL(6, 2) NOT NULL
);
GO

-- 5. Daily Strategy Return & Equity Series (Aligned to TradeDate)
CREATE TABLE dbo.StrategyReturns (
    ReturnID          INT IDENTITY(1,1) PRIMARY KEY,
    StrategyID        VARCHAR(20) NOT NULL FOREIGN KEY REFERENCES dbo.Strategies(StrategyID),
    TradeDate         DATE NOT NULL,
    DailyPnLPct       DECIMAL(10, 4) NOT NULL,
    CumulativeEquity  DECIMAL(12, 4) NOT NULL,
    DrawdownPct       DECIMAL(8, 4) NOT NULL,        -- Negative % from peak (e.g., -12.5000)
    CONSTRAINT UQ_StrategyReturns_Strat_Date UNIQUE (StrategyID, TradeDate)
);
GO

-- 6. User Portfolio & Active Subscriptions
CREATE TABLE dbo.Users (
    UserID            VARCHAR(20) PRIMARY KEY,
    UserName          VARCHAR(80) NOT NULL,
    TotalCapitalINR   DECIMAL(14, 2) NOT NULL
);

CREATE TABLE dbo.UserSubscriptions (
    SubscriptionID    INT IDENTITY(1,1) PRIMARY KEY,
    UserID            VARCHAR(20) NOT NULL FOREIGN KEY REFERENCES dbo.Users(UserID),
    StrategyID        VARCHAR(20) NOT NULL FOREIGN KEY REFERENCES dbo.Strategies(StrategyID),
    AllocatedCapital  DECIMAL(14, 2) NOT NULL,
    IsActive          BIT NOT NULL DEFAULT 1,
    SubscribedOn      DATE NOT NULL
);
GO

-- Performance Indexes for Fast Demo Queries
CREATE INDEX IX_StrategyReturns_Date ON dbo.StrategyReturns (TradeDate, StrategyID);
CREATE INDEX IX_MarketData_Symbol_Date ON dbo.MarketData (Symbol, TradeDate);
GO
USE RegimeLensDB;
GO

