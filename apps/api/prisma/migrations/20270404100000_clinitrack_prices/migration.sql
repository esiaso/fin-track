-- CliniTrack owns the price list: FinTrack keeps a copy (source CLINITRACK), and sends the changes its Tariff Committee
-- approves to CliniTrack, which applies them.

ALTER TABLE "trf_services" ADD COLUMN "prices_as_of" TIMESTAMPTZ(6);

ALTER TABLE "trf_prices" ALTER COLUMN "change_request_id" DROP NOT NULL;
ALTER TABLE "trf_prices" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'FINTRACK';
ALTER TABLE "trf_prices" ADD COLUMN "ended" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "trf_prices" ADD CONSTRAINT "trf_prices_source_check" CHECK (("source" = 'FINTRACK' AND "change_request_id" IS NOT NULL AND NOT "ended") OR "source" = 'CLINITRACK');

-- What CliniTrack did with an approved change: PENDING until it answers, then ACCEPTED or REFUSED. Null: approved
-- while no CliniTrack was connected.
ALTER TABLE "trf_change_requests" ADD COLUMN "clinitrack_status" TEXT;
ALTER TABLE "trf_change_requests" ADD COLUMN "clinitrack_note" TEXT;
ALTER TABLE "trf_change_requests" ADD CONSTRAINT "trf_change_requests_clinitrack_status_check" CHECK ("clinitrack_status" IN ('PENDING', 'ACCEPTED', 'REFUSED'));
CREATE INDEX "trf_change_requests_clinitrack_pending_idx" ON "trf_change_requests"("decided_at") WHERE "clinitrack_status" = 'PENDING';

-- A decided request stays frozen, except for its publication (once) and, until CliniTrack accepts it, CliniTrack's answer.
CREATE OR REPLACE FUNCTION ft_trf_change_requests_guard() RETURNS trigger AS $$
DECLARE open_fields text[] := ARRAY['published_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: change requests are never deleted';
  END IF;
  IF OLD.status IN ('APPROVED', 'REJECTED', 'WITHDRAWN') THEN
    IF OLD.status = 'APPROVED' AND OLD.clinitrack_status IN ('PENDING', 'REFUSED') AND NEW.clinitrack_status IS NOT NULL THEN
      open_fields := ARRAY['published_at', 'clinitrack_status', 'clinitrack_note', 'applied_from'];
    END IF;
    IF OLD.published_at IS NULL AND (NEW.published_at IS NOT NULL OR array_length(open_fields, 1) > 1)
       AND (to_jsonb(NEW) - open_fields) = (to_jsonb(OLD) - open_fields) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'FT_TARIFF_HISTORY_IMMUTABLE: change request % is decided and cannot change', OLD.request_no;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
