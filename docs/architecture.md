# Architecture

Tomato is one Node.js service backed by Postgres and Redis. Every correctness rule lives in Postgres, and Redis holds only data that rider pings rebuild within seconds. This page describes the parts and how they fit together. For a walk through the code, see [how-it-works.md](how-it-works.md). For the trade-offs behind each choice, see the [README](../README.md#decisions-and-trade-offs).

## Components

```mermaid
flowchart LR
    C[Customer app] -->|orders, track SSE, support| API
    S[Restaurant app] -->|menu, status| API
    R[Rider app] -->|pings every 5 s, offers, status| API
    P[Payment provider] -->|signed webhook| API

    subgraph Service["Tomato service (NestJS)"]
        API[HTTP API<br/>auth, orders, payments,<br/>riders, tracking, support]
        W[Worker<br/>dispatch, offer expiry,<br/>2 s sweep]
    end

    API -->|transactions| PG[(Postgres<br/>source of truth<br/>+ pg-boss queue)]
    W -->|transactions| PG
    PG -.->|jobs via LISTEN/NOTIFY| W
    API -->|GEOADD, last seen, publish| RD[(Redis<br/>positions, pub/sub)]
    W -->|GEOSEARCH| RD
    RD -.->|order and rider updates| API
    API -->|support questions| GM[Gemini API]
```

| Part | Job | Code |
|---|---|---|
| HTTP API | Auth, orders, payments, location pings, offers, tracking streams, support | every module's controller |
| Worker | Takes dispatch and expiry jobs from the queue; the sweep retries and repairs | `src/dispatch/dispatch.worker.ts` |
| Postgres 17 | Orders, offers, rider load, payments, idempotency keys, event history, the job queue | `src/platform/schema.ts`, `drizzle/` |
| Redis 7 | Rider positions, last-seen times, live update messages | `src/riders/locations.service.ts`, `src/platform/redis.ts` |
| Gemini | Writes support answers using read-only tools | `src/support/gemini.agent.ts` |

## Processes and scaling

The same build runs in every process, and `ROLE` decides what each one does:

| `ROLE` | HTTP | Queue consumers and sweep |
|---|---|---|
| `all` (default) | yes | yes |
| `api` | yes | no |
| `worker` | yes, so hosts can health-check it | yes |

- **API processes** hold no state. Run as many as needed behind a load balancer. A tracking stream can connect to any of them, because updates reach every process through Redis pub/sub.
- **Worker processes** can also run several copies. pg-boss gives each job to one worker, and row locks keep two workers from acting on the same order. `DISPATCH_CONCURRENCY` (default 8) sets how many jobs one worker runs at once.
- **Load:** 50,000 orders a day is about 0.6 orders a second on average. Location pings are the busiest traffic. Each ping is one Redis round trip and writes nothing to Postgres.

## Sync and async work

An HTTP request never waits for dispatch. Anything that waits on time or on a rider runs in the worker.

| In the HTTP request | In the worker |
|---|---|
| Create an order; check its idempotency key | Find the nearest free rider and create the offer |
| Verify and apply a payment webhook | Expire an offer after 30 s and try the next rider |
| Change status; on READY, save the dispatch job in the same transaction | Every 2 s, retry orders with no rider and repair anything a lost job left behind |
| Accept an offer | Remove riders silent for 60 s from the position index |
| Store a location ping | |
| Stream tracking updates; answer support questions | |

## Data

### Postgres

| Table | Holds | Rule it enforces |
|---|---|---|
| `orders` | Status, total, rider, a timestamp per step, dispatch round | `orders_paid_before_accept`: an order can't be accepted before it's paid |
| `offers` | Each offer to a rider: `PENDING`, `ACCEPTED`, `EXPIRED` or `REVOKED`, with its expiry | `offers_one_live_per_order`: at most one pending or accepted offer per order |
| `riders` | `capacity` and `active_load` | `riders_load_within_capacity`: load stays between 0 and capacity |
| `order_events` | History that is only appended to | Feeds delay reasons |
| `idempotency_keys` | Customer, key, request hash, order | Unique per customer and key, so a retried create returns the same order |
| `payment_events` | Provider event ids | Primary key, so a webhook is applied once |
| `users`, `restaurants`, `menu_items`, `customers` | Accounts, locations, menus | |

pg-boss keeps its jobs in its own `pgboss` schema in the same database. The two queues are `dispatch-order` and `offer-expiry`. Schema changes go through reviewed SQL migrations in `drizzle/`, which run at startup unless `RUN_MIGRATIONS=false`.

### Redis

| Key | Type | Holds |
|---|---|---|
| `riders:geo` | GEO set | Each online rider's last position |
| `riders:seen` | Sorted set | When each rider last pinged |
| `order:<id>` | Pub/sub channel | Tells tracking streams that an order changed |
| `rider:<id>` | Pub/sub channel | Each rider's new positions, for the customers tracking them |

If Redis is wiped, nothing is lost for good. Positions return with the next pings, within about 5 seconds, and open tracking streams reconnect.

## Correctness guarantees

| Guarantee | How it's enforced |
|---|---|
| An order never has two riders | All offer and accept steps lock the order row first; the unique index `offers_one_live_per_order` backs this up |
| A rider never goes over capacity | A pending offer already takes a capacity slot; the check constraint `riders_load_within_capacity` backs this up |
| No deadlocks | Locks are always taken in one order: the order first, then the rider |
| A READY order is never forgotten | Its dispatch job commits in the same transaction as the status change; the sweep catches anything still unassigned |
| A retried request has no extra effect | Idempotency keys for creates, provider event ids for webhooks, and repeating the current status returns 200 with no side effects |
| Only legal status changes | One table in `src/orders/order-state.ts` lists every move and who may make it |
| Support never states a wrong status | Facts come from the database; an answer that disagrees is replaced by a template |

## Failures

| What fails | What happens |
|---|---|
| A worker crashes mid-job | The job's transaction rolls back. pg-boss retries the job, or the 2 s sweep picks up the order. In a test where the worker was killed with `kill -9`, every order was still delivered and the longest wait for an offer was 5.7 s |
| Redis restarts | Positions rebuild from the next pings. Dispatch finds no riders for a few seconds and the sweep retries |
| A rider stops pinging | After 60 s the rider is no longer offered orders. A pending offer expires after 30 s and goes to the next rider |
| A rider ignores an offer | It expires after 30 s, the slot is freed and the next rider is tried at once |
| No rider is in range | The sweep retries every 2 s. Once every rider has let the order lapse, a new round starts |
| Gemini errors or takes over 8 s | The template answer is returned, built from the same data |
| A webhook is retried or forged | A repeated event id returns 200 with no effect. A bad signature, or a timestamp over 300 s old, returns 401 |

## Security

- **Auth:** every route needs a JWT unless it's marked public. Roles and ownership are checked on each request. The admin account is seeded from the environment and can't be self-registered.
- **Tokens in URLs:** only the tracking route accepts `?token=`, because browser EventSource can't send headers. The app never logs it.
- **Webhooks:** HMAC-SHA256 over the raw body, compared in constant time.
- **Test hooks:** `/api/eval/actors` hands out tokens to anyone, so it returns 404 unless `EVAL_ENABLED=true`.
- **Rate limits:** every route allows 3,000 requests a minute per caller, far above normal use. Login allows 10 a minute per IP and email, register 20 per IP, and support 30 per caller. Health checks, the payment webhook and the test hook are never limited. Counts live in Redis, so all instances share them, and a 429 uses the usual error shape with `Retry-After`.
- **Support:** Gemini only sees what the four read-only tools return, and the server limits each tool to the caller's own orders.

## Configuration

Every setting is an environment variable read in `src/platform/config.ts`. See `.env.example` for the full list.

| Variable | Default | Controls |
|---|---|---|
| `ROLE` | `all` | Which work the process does |
| `LOG_LEVEL` | `log` | Quietest log level printed: `fatal`, `error`, `warn`, `log`, `debug` or `verbose` |
| `RATE_LIMIT_ENABLED` | `true` | Turns every rate limit on or off |
| `RATE_LIMIT_PER_MINUTE` | 3000 | Requests a minute per caller and route |
| `RATE_LIMIT_LOGIN_PER_MINUTE`, `RATE_LIMIT_REGISTER_PER_MINUTE`, `RATE_LIMIT_SUPPORT_PER_MINUTE` | 10, 20, 30 | The stricter limits |
| `TRUST_PROXY_HOPS` | 0 | Proxies in front of the app; set it behind a load balancer so limits count real client IPs |
| `LOG_FORMAT` | `text` | `json` prints one JSON object per line, for log collectors |
| `OFFER_TTL_SECONDS` | 30 | How long a rider has to accept |
| `DISPATCH_RADIUS_M` | 5000 | Furthest a rider can be from the restaurant |
| `RIDER_OFFLINE_SECONDS` | 60 | Silence before a rider counts as offline |
| `SWEEP_INTERVAL_MS` | 2000 | How often the sweep runs |
| `DISPATCH_CONCURRENCY` | 8 | Jobs one worker runs at once |
| `RIDER_SPEED_KMH` | 22 | Speed used for the ETA |
| `DB_POOL_MAX` | 20 | Database connections per process (the queue adds up to 7) |
| `SUPPORT_MODEL`, `SUPPORT_TIMEOUT_MS` | `gemini-3.1-flash-lite`, 8000 | The support model and its time limit |
