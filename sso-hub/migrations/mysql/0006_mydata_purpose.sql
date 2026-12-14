-- The phone tap can now carry the My Data backup purpose ('mydata'). Replaces the purpose check with one that allows it.
ALTER TABLE proxy_taps
  DROP CONSTRAINT ck_proxy_taps_purpose,
  ADD CONSTRAINT ck_proxy_taps_purpose CHECK (purpose IN ('backup', 'vault', 'mydata'));
