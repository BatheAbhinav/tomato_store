# How the code works

This guide follows an order through the code, from the first request to delivery. Read the [README](../README.md) first for setup, the API and the reasons behind the main choices.

**Short on time?** Read [Dispatch](#4-dispatch) and these three files. They hold the hardest logic:

- `src/orders/order-state.ts`: which status changes are legal, and who may make them
- `src/dispatch/offer-ledger.ts`: the locking and capacity steps everything else relies on
- `src/dispatch/dispatch.service.ts`: how a rider is chosen

## Where things are

| Folder | What it does |
|---|---|
| `src/platform/` | Shared parts: config, database schema, Redis, job queue, errors, distance maths |
| `src/auth/` | Registration, login, JWTs, and the guard that protects every route |
| `src/restaurants/` | Menus |
| `src/orders/` | Creating orders, changing status, ETA |
| `src/payments/` | The signed payment webhook |
| `src/riders/` | Location pings and who is online |
| `src/dispatch/` | Offers, the background worker, and accepting |
| `src/tracking/` | The live stream customers watch |
| `src/support/` | Gemini, the fallback answers, and delay reasons |
| `src/eval/` | Test accounts, only when `EVAL_ENABLED=true` |

Small modules keep their controller inside the `*.module.ts` file. Larger logic lives in `*.service.ts`.

## What is stored where

**Postgres** holds everything that must be correct. The tables are in `src/platform/schema.ts`; the ones that matter most are:

- `orders`: the current status, the assigned rider, and a timestamp for each step
- `offers`: each time an order was offered to a rider, and how that ended
- `riders`: `capacity`, and `active_load`, the number of slots in use
- `order_events`: a history that is only ever added to
- `idempotency_keys` and `payment_events`: what stops a retry from taking effect twice

The job queue (pg-boss) lives in the same database, in its own schema.

**Redis** holds only what can be rebuilt: rider positions, when each rider was last seen, and the messages that feed live tracking.

## 1. Startup and requests

`src/main.ts` reads the config, runs database migrations, then starts the app. Missing settings stop it immediately with a clear message.

Every request then passes through the same steps, set up in `src/app.setup.ts`:

1. `requestId` gives the request an id, which is returned in the response and in any error.
2. `AuthGuard` checks the JWT and role. Routes are private unless marked `@Public()`.
3. `ValidationPipe` checks the body against its DTO class.
4. The controller calls a service.
5. If anything throws, `ErrorFilter` turns it into the standard error format. Unexpected errors are logged, and the caller sees only a generic message.

## 2. Creating and paying for an order

**Creating** happens in `OrdersService.create`, in one transaction. It first inserts the customer's `Idempotency-Key`. If the same request arrives twice at once, the second insert waits for the first to commit, finds the key taken, and returns the original order. A hash of the request catches a key reused for something different.

Prices are read from the menu and copied onto the order, so a later price change does not affect it.

**Paying** happens in `src/payments/webhook.controller.ts`:

1. `SignatureGuard` checks the signature against the raw bytes received, before the body is validated.
2. The order row is locked.
3. If this event id has been seen, nothing changes and the reply is still a 200.
4. If the amount differs from the total, the request is rejected and the event id is not stored, so a corrected event can use it.
5. Otherwise the order is marked paid. It stays `PLACED` until the restaurant accepts.

## 3. Changing status

`OrdersService.updateStatus` handles every change. It locks the order row, then asks `checkTransition` in `order-state.ts` whether the move is allowed. The rules are one table:

```ts
PLACED:    { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant', 'admin'] },
ACCEPTED:  { READY: ['restaurant'],    CANCELLED: ['customer', 'restaurant', 'admin'] },
READY:     { PICKED_UP: ['rider'],     CANCELLED: ['restaurant', 'admin'] },
PICKED_UP: { DELIVERED: ['rider'] },
```

Three moves do extra work in the same transaction:

- **READY** adds a dispatch job.
- **DELIVERED** frees the rider's slot.
- **CANCELLED** withdraws any live offer, frees the slot, and flags a refund if the order was paid.

After the commit, a Redis message tells open tracking streams to look again.

## 4. Dispatch

```mermaid
sequenceDiagram
    participant S as Restaurant
    participant A as API
    participant P as Postgres
    participant W as Worker
    participant G as Redis
    participant R as Rider
    S->>A: status READY
    A->>P: save status + dispatch job (one transaction)
    P-->>W: job available
    W->>G: riders within 5 km, nearest first
    W->>P: lock order, take a slot, create offer
    R->>A: GET offers
    A-->>R: the offer
    alt accepted within 30 s
        R->>A: accept
        A->>P: lock order, set rider
    else no answer
        W->>P: expire offer, free slot, queue next attempt
    end
```

### Choosing a rider

`DispatchService.dispatch` does this for one order:

1. Stop if the order is no longer READY, already has a rider, or has a live offer.
2. Get online riders in the radius from `LocationsService.nearby`, nearest first.
3. Drop riders who are full, and those who let this order lapse in the current round.
4. Try each remaining rider in turn until an offer is made.

The first three steps read without locks, so their answers may already be out of date. That is fine: `offer()` checks everything again under the lock before it writes.

### Why two riders can never get one order

The helpers in `offer-ledger.ts` follow three rules:

- **Lock the order first.** Dispatch, accept, expiry, cancellation and delivery all lock the order row, so only one of them can act on an order at a time.
- **Take a slot when offering, not when accepting.** `reserveRiderSlot` adds one to `active_load` only if there is room. Accepting never changes the load, so it cannot overfill a rider.
- **Order, then rider.** Locks are always taken in that order, so two transactions cannot block each other forever.

If a bug broke these rules, Postgres would still refuse the write. The `offers_one_live_per_order` index allows one pending or accepted offer per order, and the `riders_load_within_capacity` check limits the load.

### Accepting

`OffersService.accept` locks the order and checks that the offer is still pending and in time. The database clock decides, so servers with slightly different clocks cannot disagree. A repeated accept returns 200. A late one returns 409.

### When an offer lapses, or a job is lost

Creating an offer also schedules a job for the moment it expires. `expire` marks the offer, frees the slot and queues another dispatch, all in one transaction.

`DispatchWorker` also runs `sweep` every 2 seconds. It is both the retry loop and the safety net:

- removes silent riders from the map
- expires overdue offers whose job never ran
- dispatches READY orders that have no live offer, such as when nobody was free earlier

When every available rider has let an order lapse, `dispatch_round` goes up by one and they can all be offered it again.

## 5. Rider locations

`LocationsService.ping` sends four Redis commands in one round trip: update the position, record the time, store the last location for an hour, and publish it. Postgres is not involved, so frequent pings stay cheap.

A rider counts as online if their last ping is under 60 seconds old. This is checked whenever riders are looked up, so it does not depend on the sweep having run.

## 6. Live tracking

`TrackingService.stream` listens to two Redis channels: one for the order and, once a rider is assigned, one for that rider.

- It subscribes before its first read, so a change cannot slip between the two.
- Order messages say only that something changed. The stream then reads the order from Postgres, so it never shows a status that was not saved.
- Updates go through a small internal queue, so events always arrive in order.
- Every 15 seconds it reads the order again, which covers a missed Redis message.

Because messages travel through Redis, a rider can ping one server while the customer is connected to another.

The ETA comes from `etaSeconds` in `src/orders/timing.ts`. It adds up what is left: cooking time, the trip to the restaurant, and the trip to the customer.

## 7. Support and delay reasons

`SupportService.ask` works in three stages:

1. **Ask Gemini.** `GeminiAgent` sends the question with four read-only tools and runs whichever ones Gemini calls. Gemini must call a tool on every turn, and gives its reply by calling `give_answer`. The signed-in user is passed in by the server, not by Gemini, so a cleverly worded question cannot reach someone else's order.
2. **Check the answer.** `findProblem` compares it with the order's real status. It rejects answers that claim another status, contradict it in their wording, describe a different order, or were given without calling a tool.
3. **Fall back if needed.** If a check fails, or Gemini is missing, slow or returns an error, `templateAnswer` builds a reply from the same data.

The wording check in `answer.ts` matches common phrases such as "has been delivered". It is a second line of defence and will not catch every possible phrasing. The `facts` field in the response always comes from the database.

Delay reasons do not use Gemini. `classifyDelay` in `delay.ts` compares how long each stage took with how long it was allowed, and blames the one that overran most. The allowances are in `timing.ts`. They also add up to the delivery time promised to the customer.

## Common changes

| To change | Edit |
|---|---|
| Offer time, radius, offline limit, rider speed | Environment variables; see `.env.example` |
| Who can cancel, or a new status | `TRANSITIONS` in `order-state.ts`. A new status also needs a migration, and entries in `timing.ts` and `answer.ts` |
| How riders are ranked | `DispatchService.dispatch` |
| What counts as late | `ALLOWANCE_SECONDS` in `timing.ts` |
| What Gemini can look up | `TOOLS` and `run` in `gemini.agent.ts`, plus a method in `support.tools.ts` |
| The database | `schema.ts`, then `pnpm db:generate --name <change>`; read the SQL before committing it |

Any new code that assigns a rider or ends an offer should use the helpers in `offer-ledger.ts` and lock the order first.

## Tests

Tests are in `test/` and use real Postgres and Redis. `test/harness.ts` starts the app and provides helpers such as `h.accepted()` and `h.violations()`.

| File | Covers |
|---|---|
| `unit.test.ts` | State table, signatures, delay rules, ETA, wording check |
| `orders.test.ts` | Auth, errors, idempotency, payments, status changes |
| `dispatch.test.ts`, `availability.test.ts` | Nearest rider, expiry, radius, silent riders, cancellation |
| `races.test.ts` | Parallel dispatch and accepts across two app instances |
| `recovery.test.ts` | Dispatch still working when every queued job is lost |
| `tracking.test.ts` | The live stream and who can open it |
| `support.test.ts` | The Gemini tool loop, against a stand-in for the API |
