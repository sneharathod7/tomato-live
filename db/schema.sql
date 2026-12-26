-- Postgres holds everything that must be correct. The constraints here are the last
-- line of defence: a bug in the application cannot break the core promises.

CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           text PRIMARY KEY REFERENCES users (id),
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes integer NOT NULL DEFAULT 15,
  menu         jsonb   NOT NULL DEFAULT '[]',
  -- open_menu restaurants accept items that are not on the menu (test and demo data).
  open_menu    boolean NOT NULL DEFAULT false,
  -- Actors created together share a fleet, so parallel test runs prefer their own riders.
  fleet        text
);

CREATE TABLE IF NOT EXISTS riders (
  id       text PRIMARY KEY REFERENCES users (id),
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  -- Slots in use: orders being carried plus offers awaiting an answer.
  load     integer NOT NULL DEFAULT 0,
  fleet    text,
  CONSTRAINT rider_never_over_capacity CHECK (load BETWEEN 0 AND capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id                   text PRIMARY KEY,
  customer_id          text NOT NULL REFERENCES users (id),
  restaurant_id        text NOT NULL REFERENCES restaurants (id),
  rider_id             text REFERENCES riders (id),
  status               text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status       text NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_DUE')),
  items                jsonb   NOT NULL,
  total_paise          integer NOT NULL CHECK (total_paise > 0),
  drop_lat             double precision NOT NULL,
  drop_lng             double precision NOT NULL,
  idempotency_key      text NOT NULL,
  request_hash         text NOT NULL,
  promised_at          timestamptz NOT NULL,
  expected_pickup_secs integer,
  created_at           timestamptz NOT NULL DEFAULT now(),
  paid_at              timestamptz,
  accepted_at          timestamptz,
  ready_at             timestamptz,
  assigned_at          timestamptz,
  picked_up_at         timestamptz,
  delivered_at         timestamptz,
  cancelled_at         timestamptz,
  cancel_reason        text,
  CONSTRAINT one_order_per_idempotency_key UNIQUE (customer_id, idempotency_key),
  CONSTRAINT accepted_only_after_payment
    CHECK (status IN ('PLACED', 'CANCELLED') OR payment_status <> 'PENDING'),
  CONSTRAINT moving_orders_have_a_rider
    CHECK (status NOT IN ('PICKED_UP', 'DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_by_customer   ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_by_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_active_by_rider ON orders (rider_id)
  WHERE status IN ('READY', 'PICKED_UP');

CREATE TABLE IF NOT EXISTS offers (
  id           text PRIMARY KEY,
  order_id     text NOT NULL REFERENCES orders (id),
  rider_id     text NOT NULL REFERENCES riders (id),
  status       text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED', 'RELEASED')),
  round        integer NOT NULL,
  distance_m   integer NOT NULL,
  pickup_secs  integer NOT NULL,
  surge        real    NOT NULL DEFAULT 1,
  batched      boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
-- An order can have at most one live offer or accepted rider at any moment.
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer_per_order ON offers (order_id)
  WHERE status IN ('PENDING', 'ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_by_order ON offers (order_id);
CREATE INDEX IF NOT EXISTS offers_pending_by_rider ON offers (rider_id) WHERE status = 'PENDING';

-- The dispatch queue. One row per order needing dispatch, written in the same
-- transaction that marks the order READY, so a crash can never lose a job.
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  order_id   text PRIMARY KEY REFERENCES orders (id),
  state      text NOT NULL DEFAULT 'WAITING' CHECK (state IN ('WAITING', 'OFFERED', 'ASSIGNED', 'PARKED')),
  run_at     timestamptz NOT NULL DEFAULT now(),
  attempts   integer NOT NULL DEFAULT 0,
  round      integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dispatch_jobs_due ON dispatch_jobs (run_at);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    text NOT NULL REFERENCES orders (id),
  type        text NOT NULL,
  amount_paise integer NOT NULL,
  outcome     text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only history: who did what to an order, and when.
CREATE TABLE IF NOT EXISTS order_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id   text NOT NULL REFERENCES orders (id),
  type       text NOT NULL,
  actor      text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_by_order ON order_events (order_id, id);
