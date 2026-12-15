/* ============================================================================
   010_additive_schema.sql
   Sentinel backend - ADDITIVE schema only.

   RULES ENFORCED BY THIS FILE
   ---------------------------------------------------------------------------
   * Creates NEW tables. It never alters, renames, truncates or drops anything
     that already exists (MarketData, MarketRegimes, Strategies,
     StrategyReturns, Users, UserSubscriptions, vw_StrategyRegimeFit,
     sp_EvaluateSubscriptionRisk are read-only to the backend).
   * Idempotent: every object is guarded, so re-running is a no-op.
   * Foreign keys point AT the existing tables; no existing table is touched.
   * All timestamps are DATETIME2 (the existing schema only has DATE, which is
     insufficient for per-fill guard/drift work).

   Run order: 010 -> 011 (placeholder reference data).
   ========================================================================== */

/* ---------------------------------------------------------------------------
   1. Instruments - the missing dimension that makes lots <-> INR possible.
      The existing schema has no lot size, tick size or margin anywhere, so a
      "safe lot size" cannot currently be computed (audit finding B2).
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.Instruments', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Instruments (
        Symbol          VARCHAR(20)   NOT NULL,
        DisplayName     VARCHAR(80)   NOT NULL,
        Segment         VARCHAR(30)   NOT NULL,               -- e.g. 'PERP', 'OPTION', 'FUTURE'
        ContractSize    DECIMAL(18,8) NOT NULL,               -- units of ContractUnit per 1 lot
        ContractUnit    VARCHAR(20)   NOT NULL,               -- 'USD', 'BTC', 'IDX'
        TickSize        DECIMAL(18,8) NOT NULL,
        MarginPct       DECIMAL(6,2)  NOT NULL,               -- initial margin as % of notional
        IsPlaceholder   BIT           NOT NULL,               -- 1 = NOT verified against exchange spec
        Source          VARCHAR(200)  NOT NULL,               -- provenance of the numbers above
        UpdatedAt       DATETIME2(0)  NOT NULL CONSTRAINT DF_Instruments_UpdatedAt DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT PK_Instruments PRIMARY KEY (Symbol),
        CONSTRAINT CK_Instruments_ContractSize CHECK (ContractSize > 0),
        CONSTRAINT CK_Instruments_MarginPct CHECK (MarginPct >= 0 AND MarginPct <= 100)
    );
END
GO

/* ---------------------------------------------------------------------------
   2. BotInstances - one row per deployed trading bot. Nothing in the existing
      schema represents a running bot, so Divergence Guard has no subject yet.
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.BotInstances', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.BotInstances (
        BotID               VARCHAR(24)   NOT NULL,
        UserID              VARCHAR(20)   NOT NULL,
        StrategyID          VARCHAR(20)   NOT NULL,
        SubscriptionID      INT           NULL,
        Status              VARCHAR(16)   NOT NULL,           -- RUNNING | THROTTLED | PAUSED | STOPPED
        CurrentLotMultiplier DECIMAL(5,2) NOT NULL CONSTRAINT DF_BotInstances_Multiplier DEFAULT (1.00),
        MaxLots             INT           NULL,               -- ceiling copied from the active PassportCap
        StartedAt           DATETIME2(0)  NOT NULL CONSTRAINT DF_BotInstances_StartedAt DEFAULT (SYSUTCDATETIME()),
        PausedAt            DATETIME2(0)  NULL,
        PausedReason        VARCHAR(300)  NULL,
        LastScoredAt        DATETIME2(0)  NULL,
        CONSTRAINT PK_BotInstances PRIMARY KEY (BotID),
        CONSTRAINT FK_BotInstances_Users FOREIGN KEY (UserID) REFERENCES dbo.Users (UserID),
        CONSTRAINT FK_BotInstances_Strategies FOREIGN KEY (StrategyID) REFERENCES dbo.Strategies (StrategyID),
        CONSTRAINT FK_BotInstances_Subscriptions FOREIGN KEY (SubscriptionID) REFERENCES dbo.UserSubscriptions (SubscriptionID),
        CONSTRAINT CK_BotInstances_Status CHECK (Status IN ('RUNNING', 'THROTTLED', 'PAUSED', 'STOPPED')),
        CONSTRAINT CK_BotInstances_Multiplier CHECK (CurrentLotMultiplier >= 0 AND CurrentLotMultiplier <= 1.00)
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_BotInstances_User' AND object_id = OBJECT_ID(N'dbo.BotInstances'))
    CREATE INDEX IX_BotInstances_User ON dbo.BotInstances (UserID, Status);
GO

/* ---------------------------------------------------------------------------
   3. BotFills - the raw material of Divergence Guard. ExpectedPnLPct is the
      promised behaviour for the same fill; the shortfall drives the score.
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.BotFills', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.BotFills (
        FillID          BIGINT        IDENTITY(1,1) NOT NULL,
        BotID           VARCHAR(24)   NOT NULL,
        FilledAt        DATETIME2(0)  NOT NULL,
        Symbol          VARCHAR(20)   NOT NULL,
        Side            CHAR(4)       NOT NULL,               -- BUY  | SELL
        Quantity        DECIMAL(18,4) NOT NULL,
        Lots            DECIMAL(10,4) NOT NULL,
        Price           DECIMAL(18,4) NOT NULL,
        RealisedPnLPct  DECIMAL(10,4) NOT NULL,               -- what actually happened
        ExpectedPnLPct  DECIMAL(10,4) NOT NULL,               -- what the strategy promised
        SlippageBps     DECIMAL(8,2)  NULL,
        CONSTRAINT PK_BotFills PRIMARY KEY (FillID),
        CONSTRAINT FK_BotFills_BotInstances FOREIGN KEY (BotID) REFERENCES dbo.BotInstances (BotID),
        CONSTRAINT FK_BotFills_Instruments FOREIGN KEY (Symbol) REFERENCES dbo.Instruments (Symbol),
        CONSTRAINT CK_BotFills_Side CHECK (Side IN ('BUY', 'SELL')),
        CONSTRAINT CK_BotFills_Lots CHECK (Lots > 0)
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_BotFills_Bot_Time' AND object_id = OBJECT_ID(N'dbo.BotFills'))
    CREATE INDEX IX_BotFills_Bot_Time ON dbo.BotFills (BotID, FilledAt);
GO

/* ---------------------------------------------------------------------------
   4. DriftScores - one scored window per evaluation. Keeps the evidence for
      every alert instead of overwriting a single "current score".
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.DriftScores', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DriftScores (
        ScoreID         BIGINT        IDENTITY(1,1) NOT NULL,
        BotID           VARCHAR(24)   NOT NULL,
        ScoredAt        DATETIME2(0)  NOT NULL CONSTRAINT DF_DriftScores_ScoredAt DEFAULT (SYSUTCDATETIME()),
        WindowTrades    INT           NOT NULL,
        WindowComplete  BIT           NOT NULL,
        ShortfallPct    DECIMAL(10,4) NOT NULL,
        NoiseSD         DECIMAL(10,4) NOT NULL,
        ZScore          DECIMAL(8,4)  NOT NULL,
        Zone            VARCHAR(12)   NOT NULL,               -- NORMAL | THROTTLE | PAUSE | COLLECTING
        ActionTaken     VARCHAR(16)   NULL,
        CONSTRAINT PK_DriftScores PRIMARY KEY (ScoreID),
        CONSTRAINT FK_DriftScores_BotInstances FOREIGN KEY (BotID) REFERENCES dbo.BotInstances (BotID),
        CONSTRAINT CK_DriftScores_Zone CHECK (Zone IN ('NORMAL', 'THROTTLE', 'PAUSE', 'COLLECTING')),
        CONSTRAINT CK_DriftScores_Window CHECK (WindowTrades > 0)
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_DriftScores_Bot_Time' AND object_id = OBJECT_ID(N'dbo.DriftScores'))
    CREATE INDEX IX_DriftScores_Bot_Time ON dbo.DriftScores (BotID, ScoredAt DESC);
GO

/* ---------------------------------------------------------------------------
   5. PassportRuns - a persisted, reproducible Fit Passport verdict.
      Seed + NResamples + ObservationCount travel with the result so a verdict
      can be re-derived later (audit finding: no reproducibility metadata).
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.PassportRuns', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PassportRuns (
        PassportID          BIGINT        IDENTITY(1,1) NOT NULL,
        UserID              VARCHAR(20)   NOT NULL,
        StrategyID          VARCHAR(20)   NOT NULL,
        AsOfDate            DATE          NOT NULL,
        CapitalINR          DECIMAL(14,2) NOT NULL,
        AllocatedCapitalINR DECIMAL(14,2) NOT NULL,
        LotsEvaluated       INT           NOT NULL,
        HorizonDays         INT           NOT NULL,
        NResamples          INT           NOT NULL,
        Seed                BIGINT        NOT NULL,
        PDDrawdown25Pct     DECIMAL(5,4)  NOT NULL,           -- probability of breaching the 25% line
        MedianEquityINR     DECIMAL(14,2) NOT NULL,
        WorstDrawdownPct    DECIMAL(8,4)  NOT NULL,
        Verdict             VARCHAR(40)   NOT NULL,
        SafeLots            INT           NOT NULL,
        StopLevelINR        DECIMAL(14,2) NOT NULL,
        ObservationCount    INT           NOT NULL,           -- history depth the verdict rests on
        StatisticalWarning  VARCHAR(300)  NULL,               -- non-NULL when ObservationCount is too small
        ModelVersion        VARCHAR(20)   NOT NULL,
        CreatedAt           DATETIME2(0)  NOT NULL CONSTRAINT DF_PassportRuns_CreatedAt DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT PK_PassportRuns PRIMARY KEY (PassportID),
        CONSTRAINT FK_PassportRuns_Users FOREIGN KEY (UserID) REFERENCES dbo.Users (UserID),
        CONSTRAINT FK_PassportRuns_Strategies FOREIGN KEY (StrategyID) REFERENCES dbo.Strategies (StrategyID),
        CONSTRAINT CK_PassportRuns_Probability CHECK (PDDrawdown25Pct >= 0 AND PDDrawdown25Pct <= 1),
        CONSTRAINT CK_PassportRuns_Lots CHECK (LotsEvaluated >= 0 AND SafeLots >= 0)
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_PassportRuns_User_Strategy' AND object_id = OBJECT_ID(N'dbo.PassportRuns'))
    CREATE INDEX IX_PassportRuns_User_Strategy ON dbo.PassportRuns (UserID, StrategyID, CreatedAt DESC);
GO

/* ---------------------------------------------------------------------------
   6. PassportCaps - the enforced lot ceiling behind "Passport Size Cap".
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.PassportCaps', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PassportCaps (
        CapID           BIGINT        IDENTITY(1,1) NOT NULL,
        PassportID      BIGINT        NOT NULL,
        UserID          VARCHAR(20)   NOT NULL,
        StrategyID      VARCHAR(20)   NOT NULL,
        MaxLots         INT           NOT NULL,
        MaxAllocPct     DECIMAL(6,2)  NULL,                   -- optional cap as % of TotalCapitalINR
        EffectiveFrom   DATE          NOT NULL,
        Reason          VARCHAR(300)  NOT NULL,
        IsActive        BIT           NOT NULL CONSTRAINT DF_PassportCaps_IsActive DEFAULT (1),
        CreatedAt       DATETIME2(0)  NOT NULL CONSTRAINT DF_PassportCaps_CreatedAt DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT PK_PassportCaps PRIMARY KEY (CapID),
        CONSTRAINT FK_PassportCaps_PassportRuns FOREIGN KEY (PassportID) REFERENCES dbo.PassportRuns (PassportID),
        CONSTRAINT FK_PassportCaps_Users FOREIGN KEY (UserID) REFERENCES dbo.Users (UserID),
        CONSTRAINT FK_PassportCaps_Strategies FOREIGN KEY (StrategyID) REFERENCES dbo.Strategies (StrategyID),
        CONSTRAINT CK_PassportCaps_MaxLots CHECK (MaxLots >= 0)
    );
END
GO

/* Only one active cap per user+strategy. Filtered unique index keeps history. */
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_PassportCaps_Active' AND object_id = OBJECT_ID(N'dbo.PassportCaps'))
    CREATE UNIQUE INDEX UX_PassportCaps_Active ON dbo.PassportCaps (UserID, StrategyID) WHERE IsActive = 1;
GO

/* ---------------------------------------------------------------------------
   7. Incidents - what happened, when, why, and what Sentinel did about it.
      FactsJSON is the frozen input; ReportText may only restate those facts.
   ------------------------------------------------------------------------ */
IF OBJECT_ID(N'dbo.Incidents', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Incidents (
        IncidentID      BIGINT        IDENTITY(1,1) NOT NULL,
        BotID           VARCHAR(24)   NOT NULL,
        PassportID      BIGINT        NULL,
        OpenedAt        DATETIME2(0)  NOT NULL CONSTRAINT DF_Incidents_OpenedAt DEFAULT (SYSUTCDATETIME()),
        TriggerType     VARCHAR(24)   NOT NULL,               -- THROTTLE | PAUSE | MANUAL | REGIME_SHIFT
        ScoreAtTrigger  DECIMAL(8,4)  NOT NULL,
        ActionTaken     VARCHAR(24)   NOT NULL,
        WindowTrades    INT           NULL,
        BeforeMultiplier DECIMAL(5,2) NOT NULL,
        AfterMultiplier DECIMAL(5,2)  NOT NULL,
        FactsJSON       NVARCHAR(MAX) NOT NULL,
        ReportText      NVARCHAR(1000) NOT NULL,
        NotifiedVia     VARCHAR(20)   NULL,
        NotifyStatus    VARCHAR(20)   NULL,
        AcknowledgedAt  DATETIME2(0)  NULL,
        ResolvedAt      DATETIME2(0)  NULL,
        CONSTRAINT PK_Incidents PRIMARY KEY (IncidentID),
        CONSTRAINT FK_Incidents_BotInstances FOREIGN KEY (BotID) REFERENCES dbo.BotInstances (BotID),
        CONSTRAINT FK_Incidents_PassportRuns FOREIGN KEY (PassportID) REFERENCES dbo.PassportRuns (PassportID),
        CONSTRAINT CK_Incidents_Trigger CHECK (TriggerType IN ('THROTTLE', 'PAUSE', 'MANUAL', 'REGIME_SHIFT'))
    );
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Incidents_Bot_Open' AND object_id = OBJECT_ID(N'dbo.Incidents'))
    CREATE INDEX IX_Incidents_Bot_Open ON dbo.Incidents (BotID, OpenedAt DESC);
GO
