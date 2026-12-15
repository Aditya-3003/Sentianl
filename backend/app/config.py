"""Runtime configuration.

All values come from SENTINEL_-prefixed environment variables or a local .env
file. Nothing is hardcoded and no secret is ever logged: the password field is
a SecretStr, so accidental repr()/logging prints ``**********``.

The defaults are deliberately *safe to import* on a machine with no SQL Server
(see README: the app boots and reports unhealthy instead of crashing).
"""

from __future__ import annotations

from functools import lru_cache

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="SENTINEL_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # --- database ---------------------------------------------------------
    db_server: str = Field(default=r".\SQLEXPRESS", description="host\\instance or host,port")
    db_name: str = Field(default="RegimeLensDB")
    db_driver: str = Field(default="ODBC Driver 18 for SQL Server")
    db_user: str | None = Field(default=None, description="None => Windows integrated auth")
    db_password: SecretStr | None = Field(default=None)
    db_port: int = Field(default=1433)
    db_encrypt: bool = True
    db_trust_server_certificate: bool = True
    db_connect_timeout: int = 5

    # --- api --------------------------------------------------------------
    api_host: str = "127.0.0.1"
    api_port: int = 8000
    api_prefix: str = "/api/v1"
    cors_origins: str = (
        "http://127.0.0.1:8000,http://localhost:8000,"
        "http://127.0.0.1:8011,http://localhost:8011"
    )
    serve_frontend: bool = True

    # --- Fit Passport -----------------------------------------------------
    passport_n_resamples: int = 5000
    passport_horizon_days: int = 120
    passport_dd_limit: float = 0.25
    passport_strong_fit_max: float = 0.12
    passport_mismatch_min: float = 0.40
    passport_max_safe_lots: int = 50
    passport_min_observations: int = 250
    passport_model_version: str = "bootstrap-iid-v1"

    # --- Divergence Guard / Drift Score -----------------------------------
    guard_window_trades: int = 20
    guard_throttle_z: float = 1.8
    guard_pause_z: float = 2.8

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    def _effective_port(self) -> int | None:
        """Omit port when db_server names an instance (host\\instance) or port (host,port)."""
        if "\\" in self.db_server or "," in self.db_server:
            return None
        return self.db_port

    def connection_url(self) -> str:
        """Build the SQLAlchemy URL without embedding secrets in logs.

        Returned as a plain string because SQLAlchemy requires one; callers must
        never log it. ``masked_url()`` is the loggable form.
        """
        from sqlalchemy.engine import URL

        port = self._effective_port()
        if self.db_user:
            return str(
                URL.create(
                    "mssql+pyodbc",
                    username=self.db_user,
                    password=self.db_password.get_secret_value() if self.db_password else "",
                    host=self.db_server,
                    port=port,
                    database=self.db_name,
                    query={
                        "driver": self.db_driver,
                        "Encrypt": "yes" if self.db_encrypt else "no",
                        "TrustServerCertificate": "yes" if self.db_trust_server_certificate else "no",
                        "Connection Timeout": str(self.db_connect_timeout),
                    },
                )
            )
        return str(
            URL.create(
                "mssql+pyodbc",
                host=self.db_server,
                port=port,
                database=self.db_name,
                query={
                    "driver": self.db_driver,
                    "Trusted_Connection": "yes",
                    "Encrypt": "yes" if self.db_encrypt else "no",
                    "TrustServerCertificate": "yes" if self.db_trust_server_certificate else "no",
                    "Connection Timeout": str(self.db_connect_timeout),
                },
            )
        )

    def masked_url(self) -> str:
        """Loggable connection description: no user, no password."""
        auth = "integrated" if not self.db_user else f"user={self.db_user}"
        port = self._effective_port()
        host = f"{self.db_server}:{port}" if port is not None else self.db_server
        return f"mssql+pyodbc://{host}/{self.db_name} ({auth})"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
