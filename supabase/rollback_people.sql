-- Rollback for Smith Adding People (spec v11) Slice 1 migration v2.
-- Targets the active search_path schema (run `set search_path to smith;` on live deploy).
-- Safe, idempotent, reverse-dependency order. Leaves all existing Smith tables untouched.

drop table if exists smith_people_settings cascade;
drop table if exists smith_person_access_windows cascade;
drop table if exists smith_thread_people cascade;
drop table if exists smith_person_invites cascade;
drop table if exists smith_person_sessions cascade;
drop table if exists smith_people cascade;
