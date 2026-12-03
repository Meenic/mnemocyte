DO $$
DECLARE
	-- 0003's key index, in the schema of the memories table this
	-- installation resolves to; an index lives in its table's schema.
	old_index text := (
		SELECT format('%I.%I', n.nspname, 'mnemocyte_memories_scope_key_idx')
		FROM pg_catalog.pg_class c
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE c.oid = '"mnemocyte_memories"'::regclass
	);
BEGIN
	IF to_regclass(old_index) IS NOT NULL THEN
		EXECUTE 'DROP INDEX ' || old_index;
	END IF;
END
$$;
