# Tomato Live

Order dispatch and live rider tracking for food delivery. When food is ready, the nearest free rider is offered the order within a second. No order ever goes to two riders, no rider is ever overloaded, and customers watch their rider move with a live ETA.

- **Live demo:** https://tomato-live-plji.onrender.com. Press "Start a dinner rush" on the home page.
- **API docs:** `/docs`
- **How it works:** [ARCHITECTURE.md](ARCHITECTURE.md)

Built for India AI Open 2026, Round 2, Software Engineer (Backend), Build level.

## Measured results

The brief's evaluation load, run with `npm run simulate -- --orders 300 --seconds 120`:

| | Full CPU | Capped at 0.1 CPU |
|---|---|---|
| Orders delivered | 300 / 300 | 300 / 300 |
| Double assignments | 0 | 0 |
| Riders over capacity | 0 | 0 |
| Ready to accepted, median | 0.4 s | 0.5 s |
| API latency, p50 / p95 | 1 / 4 ms | 2 / 134 ms |

Measured with the server, Postgres and Redis on one 2-core Linux machine, so network time is not included. The simulated riders ignore about 5% of offers, and those orders wait out the 30-second timeout before the next rider is asked.

The same load against the live free-tier deployment, over the internet from India: 300 / 300 delivered, 0 double assignments, 0 server errors in 16,161 requests, and a rider in 1.2 s (median) or 3.3 s (p95). API latency was 123 ms (p50) and 493 ms (p95).

## Run it

Needs Node 22+ and Docker.

```bash
docker compose up -d          # Postgres and Redis
cp .env.example .env          # Windows: copy .env.example .env
npm install
npm run dev                   # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm test` | All tests, including dispatch races |
| `npm run simulate` | 200 orders and 100 moving riders, checked from the outside. Add `-- --url https://...` for a deployment |
| `npm run bench:matching` | Batch matching compared with nearest-first |
| `npm run build && npm start` | Production build |

## Test logins

Password for all: `tomato-demo`. These accounts are public on purpose and hold only demo data.

| Role | Email |
|---|---|
| Customer | `customer@tomato.demo` |
| Restaurant | `restaurant@tomato.demo` |
| Rider | `rider@tomato.demo` |
| Admin | `admin@tomato.demo` |

## One order, start to finish

```bash
URL=http://localhost:3000
login() { curl -s $URL/api/auth/login -H 'content-type: application/json' -d "{\"email\":\"$1@tomato.demo\",\"password\":\"tomato-demo\"}" | sed 's/.*"token":"\([^"]*\)".*/\1/'; }
CUSTOMER=$(login customer); KITCHEN=$(login restaurant); RIDER=$(login rider)
post() { curl -s -X POST $URL$1 -H "authorization: Bearer $2" -H 'content-type: application/json' -H "idempotency-key: ${4:-demo-$RANDOM}" -d "$3"; echo; }

post /api/riders/rdr_demo/location $RIDER '{"lat":12.975,"lng":77.594}'
ORDER=$(post /api/orders $CUSTOMER '{"restaurant_id":"rst_demo","items":[{"item_id":"biryani","quantity":1}],"drop":{"lat":12.985,"lng":77.605}}' | sed 's/{"id":"\([^"]*\)".*/\1/')
post /api/payments/mock/pay $CUSTOMER "{\"order_id\":\"$ORDER\"}"
post /api/orders/$ORDER/status $KITCHEN '{"status":"ACCEPTED"}'
post /api/orders/$ORDER/status $KITCHEN '{"status":"READY"}'
sleep 1; curl -s $URL/api/riders/rdr_demo/offers -H "authorization: Bearer $RIDER"; echo
post /api/support/ask $CUSTOMER '{"question":"where is my order?"}'
curl -N $URL/api/orders/$ORDER/track -H "authorization: Bearer $CUSTOMER"     # live stream, Ctrl+C to stop
```

## Feature status

| | Feature | Status | Where |
|---|---|---|---|
| M1 | JWT auth, four roles, validation, one error format | Done | `src/auth`, `src/app.ts` |
| M2 | State machine, idempotent creation | Done | `src/orders` |
| M3 | Redis GEO locations, offline after 60 s | Done | `src/riders/locationStore.ts` |
| M4 | Nearest rider, 30 s offers, safe in parallel | Done | `src/dispatch` |
| M5 | SSE tracking with a live ETA | Done | `src/tracking` |
| M6 | Signed, idempotent payment webhook | Done | `src/payments` |
| M7 | Grounded support answers, delay reasons for ops | Done | `src/support` |
| G1 | Race tests | Done | `tests/dispatch.test.ts` |
| G2 | Simulator | Done | `scripts/simulate.ts` |
| Bonus | Batching, surge-aware assignment, rate limiting | Done | `src/dispatch`, `src/rateLimit.ts` |

Extras: `GET /api/ops/invariants` (admin) audits every order and rider for broken promises, live. `GET /api/ops/overview` and `/api/ops/delays` serve operations.

## Deploy

[`render.yaml`](render.yaml) sets up the app and Redis on Render. Postgres is on [Neon](https://neon.com), because Render's free database expires after 30 days.

1. Create a Neon project in Singapore and copy its connection string.
2. On Render: New, Blueprint, choose this repo. Fill in `DATABASE_URL`, `PAYMENT_WEBHOOK_SECRET` and, if you want a language model, `LLM_API_KEY`.
3. Free Render services sleep after 15 quiet minutes. Point an uptime monitor at `/health` every 5 minutes. That route touches no database, so Neon can still sleep.

## AI usage log

| Area | How AI was used | How it was checked |
|---|---|---|
| Design and code | Built with Claude (Anthropic), working from the contest brief. Claude proposed the design and wrote the code, tests and docs. I chose the stack and set the direction | Types, 65 automated tests, simulator |
| Race safety | Claude wrote the locking and its tests | Safety checks were removed on purpose to see whether tests failed. Two gaps showed up, late accepts and the slot re-check, and got their own tests |
| Slow assignment | A test that failed once in dozens of runs led to a review of the timing. It exposed a real bug: an order could wait up to 30 s if the free rider's row was locked for an instant | Reproduced by holding that lock on purpose, fixed, and covered by a test |
| Rate limiting | Claude's first version could be bypassed with made-up tokens or `X-Forwarded-For` | Found in review, fixed, and covered by a test |
| Matching | Claude adapted the idea from the FoodMatch paper | Benchmarked against nearest-first instead of assuming it was better |
| Support answers | A language model may phrase the reply at runtime | Every reply is checked against database facts and discarded if it disagrees |
| Where AI is not used | Order status, ETA, delay reasons and dispatch decisions are plain code | They must be repeatable and explainable |

