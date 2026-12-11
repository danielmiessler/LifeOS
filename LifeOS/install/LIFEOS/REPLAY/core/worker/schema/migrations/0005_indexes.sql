-- Replay core index, schema v4.1 (Replay ISA ISC-317): drop two indexes no query uses, add one the window reads need.
-- D1 bills every index entry as a row written, so each indexed row cost 9 writes (primary key plus 8 indexes).
-- rows_class: class is the third field of the chain and every read pairs it with stream, which rows_stream serves.
-- rows_writer: no reader filters by writer alone.
-- rows_stream_ts: seeks the time window for one stream when a query filters by stream and timestamp.
-- Net: one fewer index write per inserted row.
-- A definition change only: no row is rewritten, and every index is rebuildable from the table. Safe to rerun.
-- Run on every month database through Airlock (`d1 query <id> --sql`), then core/tools/optimize.ts.

DROP INDEX IF EXISTS rows_class;
DROP INDEX IF EXISTS rows_writer;
CREATE INDEX IF NOT EXISTS rows_stream_ts ON rows (shard, stream, ts_ms, ingest_offset);
