-- Add handwritten signature image columns to claims
ALTER TABLE claims ADD COLUMN accountant_signature TEXT DEFAULT '';
ALTER TABLE claims ADD COLUMN director_signature TEXT DEFAULT '';
ALTER TABLE claims ADD COLUMN minister_signature TEXT DEFAULT '';
