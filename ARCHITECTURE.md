# Architecture

Tomato Live gives each ready order to a nearby rider within seconds, and shows the customer where that rider is. This document explains how it stays correct when many things happen at once, and what I traded away to keep it simple.

## The whole system

```mermaid
flowchart LR
  C[Customer app] & K[Restaurant app] & R[Rider app] --> API
  P[Payment provider] -- signed webhook --> API
  subgraph app [One deployable, ROLE=all]
    API[HTTP API]
    SSE[Live tracking, SSE]
    W[Dispatch worker]
  end
  API -- orders, offers, jobs --> PG[(Postgres)]
  API -- rider pings --> RD[(Redis)]
  W -- claims jobs --> PG
  W -- who is nearby? --> RD
  RD -- pub/sub --> SSE & W
  SSE --> C
```

**Postgres holds everything that must be correct. Redis holds everything that may be lost.** If Redis restarts, riders ping again within 5 seconds and the map rebuilds itself. No order, offer, payment or job depends on it.

`ROLE=api` and `ROLE=worker` run the same code as separate processes, when one is no longer enough.

| Module | Job |
|---|---|
| `src/orders` | State machine, idempotent creation, the only code that changes a status |
| `src/payments` | Webhook signature, exactly-once processing, mock provider |
| `src/riders` | Location pings and the live index in Redis |
| `src/dispatch` | Queue worker, matching, surge, accepting and declining offers |
| `src/tracking` | ETA and the event stream |
| `src/support` | Order tools, delay analysis, the assistant and its fact check |
| `src/ops` | Self-audit, overview, delay report |

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : cooks
  riders ||--o{ orders : carries
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o| dispatch_jobs : "waits in"
  orders ||--o{ payment_events : "paid by"
  orders ||--o{ order_events : history
```

The core promises are constraints in [`db/schema.sql`](db/schema.sql), so a bug in the application cannot break them:

| Promise | Constraint |
|---|---|
| One rider per order | `one_live_offer_per_order`: unique index on `offers(order_id)` where the offer is pending or accepted |
| Riders never over capacity | `CHECK (load BETWEEN 0 AND capacity)` on `riders` |
| No duplicate orders | `UNIQUE (customer_id, idempotency_key)` |
| Accepted only after payment | `CHECK` on `orders` |

`riders.load` counts orders being carried **plus offers awaiting an answer**. Making an offer reserves the slot, so an accept can never fail for lack of capacity.

## How an order finds a rider

```mermaid
sequenceDiagram
  participant K as Restaurant
  participant A as API
  participant PG as Postgres
  participant W as Worker
  participant R as Rider
  K->>A: status = READY
  A->>PG: one transaction: status + dispatch job
  A-->>K: 200, at once
  A-)W: wake up
  W->>PG: claim jobs (FOR UPDATE SKIP LOCKED)
  W->>W: find riders, match, reserve slots
  W->>PG: save offer, job due again in 30 s
  R->>A: accept
  A->>PG: lock order, check offer is live, assign
  Note over W,PG: No answer in 30 s? The job comes due,<br/>the offer expires, the next rider is asked.
```

**The queue is a Postgres table.** READY and its job are written in one transaction, so neither can exist without the other. With a separate broker, a crash between the two writes would lose the order. The cost is throughput, which Postgres reaches well beyond 50,000 orders a day, or about 0.6 a second on average.

**One job row per order, for its whole time in dispatch.** Its state says what the due time means:

| State | When it comes due |
|---|---|
| `WAITING` | Try to match again (2, 3, 5, 10, 20, then every 30 s) |
| `OFFERED` | The offer has timed out: expire it and ask the next rider |
| `ASSIGNED` | Check the rider is still alive. Silent for 10 minutes before pickup: reassign |
| `PARKED` | Never. After 30 minutes without a rider it stops polling and waits to be woken |

Waiting orders are also retried the moment a slot frees up or a rider comes online. If a rider was free but their row was locked at that instant, the order is due again at once. An order is never dropped.

### Why two riders can never get one order

1. Accepting locks the order row. An accept, a timeout and a cancellation on the same order take turns.
2. Only a pending, unexpired offer can be accepted, judged by the database's clock and not the server's.
3. If both checks were somehow wrong, the unique index refuses the second row.

Deadlocks are avoided by one rule: always lock order, then offer, then rider. The worker takes orders and new riders with `SKIP LOCKED`, so it never waits for a row a request is holding.

### What happens when a rider accepts after the timeout

They get `409 OFFER_EXPIRED`. That holds even in the gap before the worker has noticed the timeout, because the accept compares `expires_at` with the database clock itself. If accept and timeout arrive together, whichever locks the order first wins, and the other sees the result.

### Which rider

Orders that become ready within 150 ms are matched together. The cost of giving an order to a rider is how much later everyone on that route eats, plus half the rider's extra travel time, minus how long the order has already waited. The Hungarian algorithm then finds the cheapest overall assignment.

- **One order, free riders:** the cost ranks purely by distance, so the nearest rider gets it.
- **Batching:** a rider already collecting from the same kitchen adds little, so they win naturally. Two orders ready together are paired if sharing costs neither customer more than 4 minutes.
- **Surge:** waiting orders divided by free slots within 3 km. Above 1, dispatch searches wider, batches more readily, and offers show riders a higher payout.

The window and the cost function are adapted from *FoodMatch* (Joshi et al., [arXiv:2008.12905](https://arxiv.org/abs/2008.12905)), which studied real food-delivery data from Indian cities. I kept its core idea and left out road-network search and reshuffling of assigned orders.

Is it worth it over simply taking the nearest rider each time? `npm run bench:matching`, 200 random snapshots per row:

| Orders / riders | Nearest-first, mean | Matched, mean | Saved | p95 before → after |
|---|---|---|---|---|
| 1 / 20 | 700 m | 700 m | 0% | 1513 → 1513 m |
| 10 / 20 | 912 m | 855 m | 6% | 1975 → 1824 m |
| 20 / 20 | 1514 m | 1210 m | 20% | 4342 → 2887 m |
| 100 / 100 | 816 m | 597 m | 27% | 2913 → 1489 m |

It changes nothing when riders are plentiful and helps most in a rush, above all for the unluckiest customers.

## Rider locations

A ping is one Redis pipeline: update the geo index, the last-seen time and the last position, and publish to anyone watching. Each ping overwrites the last, so storage does not grow with traffic, and Postgres sees none of it.

- **Offline:** a rider unseen for 60 seconds is filtered out of every search. A sweep every 15 seconds removes them from the index.
- **Scale:** one process handled about 7,700 pings a second on one core of my test machine, or roughly 38,000 riders. Past that, run more API processes, then split the index by city.

## Live tracking

Every event carries the complete view of the order, so a client replaces what it had and never merges. A reconnect needs no replay.

- A status change makes the session re-read the order from Postgres.
- A rider ping recomputes the ETA in memory, with no query.
- Every 15 seconds it refreshes anyway, so a lost pub/sub message repairs itself.

The ETA walks the rider's actual route, including any other order on board, using the same model that dispatch uses for cost. Distances are straight lines times 1.3, at 21.6 km/h, plus a minute per stop.

**SSE over WebSocket:** data flows one way, SSE is plain HTTP, and browsers reconnect by themselves.

## Payments

The signature covers the exact bytes received and is checked before the body is parsed. The timestamp is part of what is signed, so an old webhook cannot be refreshed. Beyond 5 minutes it is refused.

The brief asks for replays to be rejected and for processing to be idempotent. I read these as two cases: a **stale** replay gets 401, and a **repeated event id** within the window gets 200 with `duplicate: true` and changes nothing, because real providers retry until they see a 2xx. A payment for a cancelled or already-paid order is recorded as a refund due.

## AI support

The model never decides what is true.

1. It can only call two tools, and the server fixes which order they read. A prompt cannot reach someone else's order.
2. Its reply is checked: any number that is not in the tool results, or any claim that contradicts the real status, discards the reply.
3. If it is discarded, slow or not configured, plain code writes the answer from the same facts.
4. The `status` field always comes from the database.

Delay reasons are arithmetic on timestamps, not AI: each stage's actual time against its expected time, with the largest overrun as the cause. Ops needs the same answer every time.

## Failure cases

| If this fails | Then |
|---|---|
| Worker crashes mid-run | Its transaction rolls back and Postgres releases the jobs |
| Redis is down | Pings return 503 and dispatch pauses. Orders and payments continue, and nothing is lost |
| A pub/sub message is lost | Dispatch retries on its timer, tracking refreshes within 15 s |
| Rider's phone dies | Offers move on after 30 s. An accepted order is reassigned after 10 minutes |
| Language model is down | Rule-based answers |

## Trade-offs, and what I would do next

- **Straight-line distance.** Rivers and one-way streets are invisible. Next: a routing engine such as OSRM behind the same `travelSeconds` function.
- **Position history is not kept.** Good for storage, bad for disputes. Next: sample a point a minute for active orders.
- **Fixed speeds.** Next: learn speed by area and hour from completed trips.
- **The simple grounding check.** It works on English phrases and digits. Next: have the model return structured claims and compare those.
- **Free hosting.** The worker makes no queries while idle, so the database can sleep and stay inside its free allowance.

## Choices the brief left open

- **Order body:** `restaurant_id`, `items`, and `drop {lat, lng}`, with common aliases accepted. Menu prices always win. Only test restaurants accept items that are not on a menu.
- **Accepting:** the restaurant accepts, and only once payment has succeeded. Payment alone does not accept the order.
- **Repeating a status** returns 409 with the current and allowed statuses.
- **Test actors:** riders get a provisional position until their first real ping, and always rank behind riders who have pinged. Actors created together prefer each other, so test runs do not disturb one another.
