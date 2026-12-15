/* ============================================================================
   011_instruments_placeholder.sql
   Reference rows for dbo.Instruments, matching the two assets the EXISTING
   Strategies table already references (BTCUSD, ETHUSD).

   HONESTY CONTRACT
   ---------------------------------------------------------------------------
   These contract specifications are PLACEHOLDERS. I could not verify them
   against Delta Exchange / NSE contract files from this machine, so every row
   is written with IsPlaceholder = 1 and a Source string that says so. Any
   Passport verdict that depends on these numbers must be read as indicative,
   not as a sizing recommendation. Replacing them with verified specs is a
   one-row UPDATE per instrument and requires no code change.

   Idempotent: rows are inserted only when the Symbol is absent.
   ========================================================================== */

IF NOT EXISTS (SELECT 1 FROM dbo.Instruments WHERE Symbol = 'BTCUSD')
    INSERT INTO dbo.Instruments
        (Symbol, DisplayName, Segment, ContractSize, ContractUnit, TickSize, MarginPct, IsPlaceholder, Source)
    VALUES
        ('BTCUSD', 'Bitcoin Perpetual', 'PERP', 1.00000000, 'USD', 0.50000000, 10.00, 1,
         'PLACEHOLDER - not verified against a Delta Exchange contract file. Replace before live sizing.');
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Instruments WHERE Symbol = 'ETHUSD')
    INSERT INTO dbo.Instruments
        (Symbol, DisplayName, Segment, ContractSize, ContractUnit, TickSize, MarginPct, IsPlaceholder, Source)
    VALUES
        ('ETHUSD', 'Ether Perpetual', 'PERP', 1.00000000, 'USD', 0.01000000, 10.00, 1,
         'PLACEHOLDER - not verified against a Delta Exchange contract file. Replace before live sizing.');
GO
