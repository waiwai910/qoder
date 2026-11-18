CREATE TABLE app.users (
  id integer PRIMARY KEY,
  username text NOT NULL UNIQUE,
  nickname text,
  age_group text,
  city text,
  font_size integer,
  volume jsonb,
  emergency_contact_name text,
  emergency_contact_relation text,
  emergency_contact_phone text,
  emergency_contact_2_name text,
  emergency_contact_2_relation text,
  emergency_contact_2_phone text,
  is_demo boolean,
  demo_seed_ts bigint,
  created_at bigint
);

CREATE TABLE app.sessions (
  token text PRIMARY KEY,
  user_id integer,
  device_id text,
  created_at bigint
);

CREATE TABLE app.messages (
  id bigint PRIMARY KEY,
  user_id integer,
  role text,
  content text,
  emotion_level text,
  is_emergency boolean,
  ts bigint
);
CREATE INDEX messages_user_ts_idx ON app.messages (user_id, ts);

CREATE TABLE app.emergency_logs (
  id bigint PRIMARY KEY,
  user_id integer,
  trigger_word text,
  user_input text,
  contact_name text,
  contact_phone text,
  ts bigint
);

CREATE TABLE app.emotion_logs (
  id bigint PRIMARY KEY,
  user_id integer,
  level text,
  keywords jsonb,
  user_input text,
  ts bigint
);

CREATE TABLE app.analytics_events (
  id bigint PRIMARY KEY,
  user_id integer,
  kind text,
  username text,
  nickname text,
  text text,
  level text,
  keywords jsonb,
  causes jsonb,
  psychological_risk jsonb,
  shadow_prediction jsonb,
  trigger_word text,
  category text,
  contact_name text,
  contact_phone text,
  level_incident text,
  status text,
  notified_whom text,
  resolution_note text,
  acknowledged_by text,
  resolved_at bigint,
  updated_at bigint,
  risk_review jsonb,
  risk_reviews jsonb,
  source_reminder_id text,
  ts bigint
);
CREATE INDEX analytics_events_user_kind_ts_idx ON app.analytics_events (user_id, kind, ts);

CREATE TABLE app.reminders (
  id text PRIMARY KEY,
  user_id integer,
  title text,
  time_text text,
  kind text,
  important boolean,
  state text,
  state_ts bigint,
  created_by text,
  repeat_rule text,
  effective_from text,
  effective_until text,
  enabled boolean,
  snooze_count integer,
  snooze_until bigint,
  timeout_minutes integer,
  version integer,
  ts bigint
);
CREATE INDEX reminders_user_idx ON app.reminders (user_id);

CREATE TABLE app.bind_codes (
  code text PRIMARY KEY,
  elder_id integer,
  created_at bigint,
  expires_at bigint,
  used_at bigint,
  used_by_phone text
);

CREATE TABLE app.bindings (
  token text PRIMARY KEY,
  elder_id integer,
  phone text,
  nickname text,
  relation text,
  created_at bigint
);
CREATE INDEX bindings_elder_idx ON app.bindings (elder_id);

CREATE TABLE app.weekly_reports (
  elder_id integer NOT NULL,
  week_start text NOT NULL,
  report_text text,
  ai_generated boolean,
  facts jsonb,
  generated_at bigint,
  PRIMARY KEY (elder_id, week_start)
);
CREATE INDEX weekly_reports_elder_week_idx ON app.weekly_reports (elder_id, week_start);

CREATE TABLE app.locks (
  id text PRIMARY KEY,
  taken_at bigint,
  reason text
);
