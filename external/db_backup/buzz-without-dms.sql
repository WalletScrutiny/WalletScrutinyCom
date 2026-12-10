-- Removes the DMs from a copy of the Buzz relay's database.
--
-- backup.sh runs this in its scratch copy (never in the live database) before
-- it dumps that copy, so the dump that leaves the machine holds the channels,
-- private ones too, but no DMs. Checked with relay 0.3.0.
--
-- What it relies on: a message is a row of "events", and a DM conversation is
-- a channel with channel_type 'dm'. Removed are
--   * every event filed under a DM channel or tagged with one (d and h tags);
--   * the DM commands (kinds 41000 to 41999, the relay's range for DMs: open
--     a DM with someone, add a member, hide a DM);
--   * events filed under no channel that point to a removed event (e and q
--     tags): reactions, edits, deletions;
--   * every row of any other table that names a removed event or a DM channel
--     by its id (threads, mentions, reactions, read markers, members ...);
--   * the DM channels themselves.
-- After a restore the relay is as if those DMs had never been opened; people
-- open them again and start empty. A conversation that is only emptied, with
-- its channel left in place, cannot be found by the apps any more.
--
-- Not removed: the audit log's lines about DMs (who wrote an event in which
-- DM channel and when, never the text; the log is a hash chain), and
-- encrypted Nostr messages (kind 1059), which the relay cannot read.
--
-- If rows of a DM are referenced from a table in a way this cannot follow, it
-- stops with an error and backup.sh stores no dump.
\set ON_ERROR_STOP on
BEGIN;

CREATE TEMP TABLE dm_channels ON COMMIT DROP AS
  SELECT id FROM channels WHERE channel_type = 'dm';
CREATE UNIQUE INDEX ON dm_channels (id);

CREATE TEMP TABLE dm_events (id bytea PRIMARY KEY) ON COMMIT DROP;
INSERT INTO dm_events
  SELECT DISTINCT e.id FROM events e
  WHERE e.channel_id IN (SELECT id FROM dm_channels)
     OR e.d_tag IN (SELECT id::text FROM dm_channels)
     OR e.kind BETWEEN 41000 AND 41999;

-- Events that only point to a DM. Repeated, because an event can point to one
-- that was found in the round before.
DO $$
DECLARE added bigint; round int := 0;
BEGIN
  LOOP
    INSERT INTO dm_events
      SELECT DISTINCT e.id FROM events e
      WHERE jsonb_typeof(e.tags) = 'array'
        AND NOT EXISTS (SELECT 1 FROM dm_events d WHERE d.id = e.id)
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.tags) t
          WHERE jsonb_typeof(t) = 'array' AND (
            (t->>0 IN ('h', 'd') AND t->>1 IN (SELECT id::text FROM dm_channels))
            OR (e.channel_id IS NULL AND t->>0 IN ('e', 'q')
                AND t->>1 IN (SELECT encode(id, 'hex') FROM dm_events))));
    GET DIAGNOSTICS added = ROW_COUNT;
    round := round + 1;
    EXIT WHEN added = 0 OR round >= 20;
  END LOOP;
END $$;

SELECT format('%s DM conversations, %s events', (SELECT count(*) FROM dm_channels), (SELECT count(*) FROM dm_events));

DELETE FROM events e USING dm_events d WHERE e.id = d.id;

-- Rows of the other tables that name a removed event (any bytea column) or a
-- DM channel (any uuid column). Every table is looked at, so one that a later
-- relay version adds is covered too. A table that others point to cannot be
-- cleaned before them, so a refused delete is tried again in the next round.
CREATE TEMP TABLE todo ON COMMIT DROP AS
  SELECT c.relname AS tab, a.attname AS col, a.atttypid = 'uuid'::regtype AS by_channel, false AS done
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
    AND a.attgenerated = '' AND c.relname NOT IN ('events', 'channels')
    AND a.atttypid IN ('bytea'::regtype, 'uuid'::regtype);

DO $$
DECLARE r record; progress boolean;
BEGIN
  LOOP
    progress := false;
    FOR r IN SELECT tab, col, by_channel FROM todo WHERE NOT done ORDER BY tab, col LOOP
      BEGIN
        IF r.by_channel THEN
          EXECUTE format('DELETE FROM public.%I t USING dm_channels d WHERE t.%I = d.id', r.tab, r.col);
        ELSE
          EXECUTE format('DELETE FROM public.%I t USING dm_events d WHERE t.%I = d.id', r.tab, r.col);
        END IF;
        UPDATE todo SET done = true WHERE tab = r.tab AND col = r.col;
        progress := true;
      EXCEPTION WHEN foreign_key_violation THEN
        NULL;
      END;
    END LOOP;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM todo WHERE NOT done);
    IF NOT progress THEN
      RAISE EXCEPTION 'rows that belong to DMs are still referenced from other tables: %',
        (SELECT string_agg(tab || '.' || col, ', ' ORDER BY tab, col) FROM todo WHERE NOT done);
    END IF;
  END LOOP;
END $$;

DELETE FROM channels c USING dm_channels d WHERE c.id = d.id;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM channels WHERE channel_type = 'dm')
     OR EXISTS (SELECT 1 FROM events e JOIN dm_channels d ON d.id = e.channel_id) THEN
    RAISE EXCEPTION 'DM channels or their events are left in the copy';
  END IF;
END $$;

COMMIT;
