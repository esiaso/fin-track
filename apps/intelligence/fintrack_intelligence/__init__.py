"""FinTrack finance intelligence engine.

Stateless: it has no database access and keeps nothing between requests. FinTrack's API sends figures it has already
tied to the ledger, with opaque identifiers instead of names, and checks every result before storing it.
"""

ENGINE_VERSION = "1.0.0"
