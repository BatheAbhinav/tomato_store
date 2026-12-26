# Tomato

Backend for a food delivery service: orders, payments, rider dispatch, live tracking and support. It is built for 50,000 orders a day in one city. When food is ready, the nearest free rider gets an offer within milliseconds. No order can have two riders, and no rider can exceed their capacity.

NestJS and TypeScript, Postgres (Drizzle), Redis, pg-boss, Gemini.

## Run it

```bash
docker compose up --build        # API on http://localhost:3000, docs on /docs
```

For development (Node 24+, pnpm):

```bash
docker compose up -d postgres redis
cp .env.example .env
pnpm install && pnpm dev
pnpm test                        # needs the two stores above
pnpm simulate                    # 200 orders, 100 moving riders, against BASE_URL (default localhost:3000)
```

Migrations run at startup. Every setting is an environment variable, listed in [.env.example](.env.example).

### Deploying

Any host that runs a container with Postgres 15+ and Redis 6.2+ will do. The process must stay on, because it also runs the dispatch worker. Set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` and `WEBHOOK_SECRET`. For the graded deployment, also set `WEBHOOK_SECRET=whsec_aiopen_r2_test` and `EVAL_ENABLED=true`.

`EVAL_ENABLED` exposes `POST /api/eval/actors`, which gives anyone working tokens. Leave it off anywhere real.

To scale, run more copies, or split them with `ROLE=api` and `ROLE=worker`. Each process uses up to `DB_POOL_MAX` + 7 Postgres connections.

## API

Full reference at `/docs`; OpenAPI JSON at `/docs/openapi.json`.

| Endpoint                                      | Who                 | Purpose                                 |
| --------------------------------------------- | ------------------- | --------------------------------------- |
| `POST /api/auth/register`, `/login`           | anyone              | Get a JWT                               |
| `GET /api/restaurants/:id/menu`               | any role            | Item ids and prices                     |
| `POST /api/orders`                            | customer            | Place an order; needs `Idempotency-Key` |
| `GET /api/orders/:id`                         | participants, admin | Read an order                           |
| `POST /api/orders/:id/status`                 | see below           | Move an order on                        |
| `GET /api/orders/:id/track`                   | participants, admin | Live tracking (SSE)                     |
| `POST /api/payments/webhook`                  | signed              | Payment result                          |
| `POST /api/riders/:id/location`               | that rider          | Ping, every 5 seconds                   |
| `GET /api/riders/:id/offers`                  | that rider          | Live offers                             |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider          | Take an offer                           |
| `POST /api/support/ask`                       | any role            | "Where is my order?"                    |
| `GET /api/ops/delays`                         | admin               | Delay reasons                           |

Placing an order:

```bash
curl -X POST localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Idempotency-Key: $(uuidgen)" -H 'Content-Type: application/json' \
  -d '{"restaurant_id": "<id>", "items": [{"menu_item_id": "<id from the menu>", "quantity": 2}], "dropoff": {"lat": 12.98, "lng": 77.6}}'
```

`dropoff` defaults to the customer's saved location. Money is in integer minor units (paise), and the server works out `total` from the menu. The webhook `amount` must equal `total`.

Every error looks like `{"error": {"code", "message", "details", "request_id"}}`.

### Order states

```
PLACED ──► ACCEPTED ──► READY ──► PICKED_UP ──► DELIVERED
   │           │          │
   └───────────┴──────────┴──► CANCELLED
```

- The restaurant moves an order to ACCEPTED and READY; the assigned rider to PICKED_UP and DELIVERED.
- Payment marks the order paid but leaves it PLACED. The restaurant then accepts it. Accepting an unpaid order is a 409 `PAYMENT_REQUIRED`.
- Customers can cancel until ACCEPTED, restaurants and admins until READY. A paid order that is cancelled becomes `REFUND_DUE`.
- An illegal move is a 409. Repeating the current status is a 200 with no effect, so retries are safe.

### Live tracking

`GET /api/orders/:id/track` is a Server-Sent Events stream. Send the JWT as a bearer header, or as `?token=` from a browser:

```js
const stream = new EventSource(`/api/orders/${id}/track?token=${jwt}`);
for (const type of ['snapshot', 'status', 'location'])
    stream.addEventListener(type, (e) => render(JSON.parse(e.data)));
stream.addEventListener('end', () => stream.close());
```

| Event       | When                                                      |
| ----------- | --------------------------------------------------------- |
| `snapshot`  | Once, on connect                                          |
| `status`    | Status, payment or rider changed                          |
| `location`  | Each rider ping                                           |
| `heartbeat` | Every 15 seconds                                          |
| `end`       | Delivered or cancelled; the server then closes the stream |

All but `heartbeat` carry `{order_id, status, payment_status, rider: {id, location} | null, eta_seconds, eta_at}`.

## How it works

For the parts, data, guarantees and failure handling, see [docs/architecture.md](docs/architecture.md). For a walk through the code, see [docs/how-it-works.md](docs/how-it-works.md).

One deployable with a module per folder in `src/`. Postgres is the source of truth. Redis holds rider positions and carries live updates; if it is wiped, pings rebuild it within about 5 seconds.

### Dispatch

1. Marking an order READY saves the status and a dispatch job in one transaction.
2. The worker asks Redis for online riders within 5 km, nearest first, and skips any who are full or have already let this order lapse.
3. In one transaction it locks the order, takes one of the rider's capacity slots, and creates an offer that lasts 30 seconds.
4. If the rider accepts, the order is theirs. If not, the slot is freed and the next rider is tried at once.
5. A sweep every 2 seconds retries orders that found nobody and repairs anything a lost job left behind. Once every available rider has let an order lapse, a new round begins.

What keeps it safe when everything happens at once:

- Every decision about an order is made holding that order's row lock.
- A pending offer already uses a capacity slot, so accepting can never overfill a rider.
- Locks are always taken order first, then rider, so transactions cannot deadlock.
- Postgres enforces both rules itself: a unique index allows one live offer per order, and a check constraint keeps each rider's load within capacity.

### Support

`POST /api/support/ask` lets Gemini call four read-only tools, each limited by the server to the caller's own orders. Its answer is then checked against the database. If it names the wrong status, skips the tools, fails or takes over 8 seconds, the caller gets a template answer built from the same data. `source` says which one was used, and `facts` always comes from the database.

Delay reasons come from fixed rules over recorded timestamps: the stage that overran its allowance the most is the reason.

### Decisions and trade-offs

| Choice                               | Why                                                                                   | Cost                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| pg-boss, not RabbitMQ                | The job commits with the order, so a crash cannot lose it; no outbox or extra service | Queue load lands on Postgres. Peak volume here is a few orders a second            |
| Offers go to one rider at a time     | Makes "never two riders" simple to guarantee                                          | An ignored offer costs 30 seconds                                                  |
| Pings write only to Redis            | One round trip each, however many riders                                              | No stored location history                                                         |
| SSE, not WebSocket                   | Tracking is one-way, and SSE is plain HTTP                                            | Browsers must pass the token in the URL. This app never logs it, but a proxy might |
| Straight-line distance x 1.3 for ETA | No maps provider needed                                                               | Ignores traffic and real roads                                                     |

### Not included

- Refunds are flagged as `REFUND_DUE`, not sent.
- If a rider goes silent after accepting, the order is reported as `RIDER_OFFLINE` but not reassigned automatically.
- Rate limits are per caller and per route, counted in Redis. If Redis is down they are paused rather than blocking everyone.

## Tests

`pnpm test` runs against real Postgres and Redis, with a separate database per file. `test/races.test.ts` runs two app instances and covers 50 orders becoming READY at once for 10 riders, 20 parallel accepts of one offer, and accepts racing both cancellation and expiry. After every dispatch test, the database is checked for orders with two riders and riders over capacity.
