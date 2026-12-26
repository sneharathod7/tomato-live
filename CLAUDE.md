# CLAUDE.md: Tomato Live

Backend for food-order dispatch and live rider tracking. India AI Open, Round 2, Software Engineer (Backend), Build level.
Source: the Round 2 dashboard and rules page, read 26 Dec 2026. Paths, field names, headers and statuses below are exact. Do not rename them.

## Goal

A city-scale service (about 50,000 orders a day). When food is ready, the nearest free rider gets the order within seconds.

Must always hold:
- An order never has two riders.
- A rider never holds more orders than their capacity.
- A customer can watch their rider move live, with an ETA.

The API is what gets tested. A frontend is optional.

## Hard constraints

- Solo work. Any stack, any AI tool. Sneha must be able to explain every line.
- Fresh public GitHub repo, created after 21 Dec 2026, 00:00 IST. Commit history is read: commit in real, small steps.
- No secrets in the repo or its history.
- Live link must work in an incognito window, without help, until 31 Jan 2027.
- Mandatory items score only if they work on the live link.
- Deadline: dashboard says Sun 27 Dec, 11:59 PM IST; rules page says 26 Dec, 11:59 PM. See Open questions.
- Repo and live links lock on submission.

## Architecture the brief expects

1. Order API
2. Async dispatch worker fed by a queue. Dispatch never runs inside an HTTP request.
3. Rider location ingestion, one ping per rider every 5 seconds
4. Realtime gateway, WebSocket or SSE

One deployable with clear module boundaries is acceptable.

## API contract

| Method and path | Notes |
|---|---|
| `POST /api/orders` | Requires `Idempotency-Key` header |
| `GET /api/orders/:id` | Order JSON includes `id`, `status`, `total` |
| `POST /api/orders/:id/status` | Legal transitions only |
| `GET /api/orders/:id/track` | SSE (or a WebSocket channel documented in the README) |
| `POST /api/riders/:id/location` | Rider ping |
| `GET /api/riders/:id/offers` | Test hook, shape below |
| `POST /api/riders/:id/offers/:offerId/accept` | Rider accepts an offer |
| `POST /api/payments/webhook` | Signed, shape below |
| `POST /api/support/ask` | AI support |
| `POST /api/eval/actors` | Test hook, shape below |
| `GET /docs` | OpenAPI docs |

### Test hooks

`POST /api/eval/actors`, enabled by an env flag that must be ON in the deployment.

Request:
```
{"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
```
Response:
```
{"riders": [{"id", "token", "capacity"}], "restaurants": [{"id", "token"}], "customers": [{"id", "token"}]}
```

`GET /api/riders/:id/offers` response, for that rider only:
```
{"offers": [{"offer_id", "order_id"}]}
```

`POST /api/payments/webhook`
```
Body:   {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}
Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```
The deployment must use the test webhook secret given in the brief. Set it in the host's env settings; keep the value out of this repo.

## Requirements

### Mandatory
- **M1 Auth:** JWT with roles customer, restaurant, rider, admin. Input validation. One error format everywhere.
- **M2 Orders:** `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus cancellation rules. Illegal moves rejected. Creation is idempotent.
- **M3 Locations:** efficient storage for frequent pings (Redis GEO, PostGIS or similar). 60 seconds of silence means offline.
- **M4 Dispatch:** on READY, offer to the nearest available rider within a radius. No accept in 30 seconds: offer to the next rider. Correct under parallel dispatch.
- **M5 Tracking:** customer subscribes to their own order and receives status, rider location and a changing ETA.
- **M6 Payments:** mock provider, signed webhook. Verify signature, process idempotently, allow acceptance only after payment succeeds.
- **M7 AI support:** answers "where is my order?" and "why is it late?" through tool calls on real order data. Never invents a status. Also classifies delay reasons for ops.

### Good to have
- **G1:** integration tests for dispatch races
- **G2:** simulator script with 200 orders and 100 moving riders

### Bonus
- Batch 2 orders on one route to one rider
- Surge-aware assignment
- Rate limiting

## Scoring

| Area | Checked | Points |
|---|---|---|
| Dispatch under concurrency | Their simulator: 100 riders, 300 orders in 2 minutes, zero double assignment | 20 |
| State machine and idempotency | Illegal transitions rejected, no duplicate orders | 15 |
| Realtime tracking and ETA | Events arrive, ETA is sensible | 15 |
| API design and auth | Roles, validation, errors, docs | 10 |
| Location store | Efficient writes, nearest-rider queries, offline detection | 10 |
| Payment webhook | Forged and replayed webhooks rejected | 10 |
| AI support | Grounded answers, no invented status | 10 |
| Engineering | Tests, deployment, docs | 10 |
| **Core total** | | **100** |
| Bonus | Any bonus feature working live | up to +30, total capped at 100 |

Final score is 50% project and 50% AI walkthrough (15 to 20 minutes, camera and mic on, one attempt).

## Walkthrough topics

Named in the brief:
1. How is double assignment prevented?
2. What happens when a rider accepts after the timeout?
3. How do location writes scale?

Named in the rules: code structure, what broke and how it was fixed, where AI helped, where its output was checked, where it was not used.

## Deliverables

- [ ] Public GitHub repo
- [ ] Live URL
- [ ] `README.md`: setup, `.env.example`, test logins, feature status, AI usage log
- [ ] `ARCHITECTURE.md`: diagram, data model, trade-offs
- [ ] OpenAPI at `/docs`
- [ ] "What you built, in 3 lines" for the form, 600 characters maximum

## Open questions

These are gaps in the brief, noted by Claude. The brief does not answer them.

1. **Deadline:** the two pages disagree by a day.
2. **`POST /api/orders` body is unspecified**, and the actors hook returns no menu items. Validation must not reject a reasonable test payload; publish the schema in `/docs`.
3. **Location ping body is unspecified.** `{"lat", "lng"}` matches the `near` object.
4. **Who moves an order to ACCEPTED?** Either the restaurant after payment, or the webhook itself. Tests could assume either.
5. **"Replayed webhooks rejected" and "process idempotently" pull apart.** A stale timestamp and a repeated event `id` may need different responses.
6. **Load exceeds capacity:** 100 riders at capacity 2 hold 200 orders, but the simulator sends 300. Orders without a rider must wait and be retried, never dropped.
7. **Free hosting that sleeps** would stop the dispatch worker and fail the live link.
8. The checklist mentions required "tool names", but the brief names no tools. The FAQ mentions free tiers "listed in the brief", but none are listed.

## Working rules for Claude

- Agree the design with Sneha before writing product code.
- Explain each module as it is built, in terms she can repeat in the walkthrough.
- Priority: mandatory items live first, then G1 and G2, then bonus.
- Deploy early and test against the live URL, not only locally.
- Log AI use, and what was checked by hand, in the README as work happens.
