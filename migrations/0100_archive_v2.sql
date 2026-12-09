-- v3 (9 Dec 2026): the v2 tables become a read-only archive (prefix v2_). Owner: old data is archived, new data uses the new format.
ALTER TABLE users RENAME TO v2_users;
ALTER TABLE updates RENAME TO v2_updates;
ALTER TABLE texts RENAME TO v2_texts;
ALTER TABLE settings RENAME TO v2_settings;
ALTER TABLE guide_pages RENAME TO v2_guide_pages;
ALTER TABLE survey_questions RENAME TO v2_survey_questions;
ALTER TABLE surveys RENAME TO v2_surveys;
ALTER TABLE survey_answers RENAME TO v2_survey_answers;
ALTER TABLE tickets RENAME TO v2_tickets;
ALTER TABLE ticket_messages RENAME TO v2_ticket_messages;
ALTER TABLE files RENAME TO v2_files;
ALTER TABLE owner_msgs RENAME TO v2_owner_msgs;
ALTER TABLE outbox RENAME TO v2_outbox;
ALTER TABLE incidents RENAME TO v2_incidents;
ALTER TABLE legacy_survey_answers RENAME TO v2_legacy_survey_answers;
ALTER TABLE legacy_rewards RENAME TO v2_legacy_rewards;
ALTER TABLE legacy_messages RENAME TO v2_legacy_messages;
