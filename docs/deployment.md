# Deploying to Render (free tier)

This guide puts Tomato online for learning, at no cost. A Render Blueprint (`render.yaml`) creates three free services in one region:

| Service        | What it is                                                          |
| -------------- | ------------------------------------------------------------------- |
| `tomato`       | The app, built from the [Dockerfile](../Dockerfile): API and worker |
| `tomato-db`    | Postgres 17                                                         |
| `tomato-redis` | Render Key Value (Valkey 8, compatible with Redis)                  |

The application code needs no changes. It reads `PORT`, serves `/health`, and runs migrations at startup.

Render's limits and prices below were checked in December 2026. See [Render's free tier page](https://render.com/docs/free) for current ones.

## Free tier limits

- **The app sleeps after 15 minutes without incoming requests** and takes about a minute to wake. Dispatch and offer expiry pause while it sleeps, then catch up.
- **Postgres expires 30 days after creation.** It is deleted 14 days later unless upgraded. There are no backups.
- **Key Value loses its data on restart.** This is fine, because rider pings rebuild it.
- **The app gets 0.1 CPU and 512 MB of RAM.** Expect slow starts, and a slower simulator run than on a laptop.
- **Each workspace can have one free Postgres and one free Key Value.** If either is taken, use a new workspace.

## 1. Add `render.yaml`

Create this file at the root of the repo:

```yaml
services:
    - type: web
      name: tomato
      runtime: docker
      plan: free
      region: singapore
      branch: prod
      healthCheckPath: /health
      envVars:
          - key: DATABASE_URL
            fromDatabase: { name: tomato-db, property: connectionString }
          - key: REDIS_URL
            fromService: { type: keyvalue, name: tomato-redis, property: connectionString }
          - { key: JWT_SECRET, generateValue: true }
          - { key: WEBHOOK_SECRET, value: whsec_aiopen_r2_test } # the graders sign with this
          - { key: EVAL_ENABLED, value: 'true' }
          - { key: DB_POOL_MAX, value: '10' }
          - { key: TRUST_PROXY_HOPS, value: '1' } # so rate limits count each visitor, not Render's proxy
          - { key: ADMIN_EMAIL, sync: false }
          - { key: ADMIN_PASSWORD, sync: false }
          - { key: GEMINI_API_KEY, sync: false }
          - { key: SUPPORT_MODEL, value: gemini-3.1-flash-lite } # shuts down 2027-05-07; then use gemini-3.5-flash-lite
          - { key: SUPPORT_TIMEOUT_MS, value: '20000' }
    - type: keyvalue
      name: tomato-redis
      plan: free
      region: singapore
      ipAllowList: [] # internal connections only
      maxmemoryPolicy: noeviction # the default could silently evict rider positions
databases:
    - name: tomato-db
      plan: free
      region: singapore
      postgresMajorVersion: '17' # same as compose.yaml
      ipAllowList: []
```

The file holds no secrets. Render generates the `generateValue` ones and asks for the `sync: false` ones.

This file has not been tried on Render yet. If Render rejects the `REDIS_URL` entry, remove it and set `REDIS_URL` by hand, using the internal URL on the Key Value page.

## 2. Push a commit that builds

Check the code and the production image first. The tests need the local stores running (`docker compose up -d postgres redis`).

```bash
pnpm typecheck
pnpm test
docker build .
```

If all three pass, commit everything the build needs, then update `prod`, the branch Render deploys from:

```bash
git switch abv/01/restaurant-module
git add src test scripts docs render.yaml
git status                       # check that nothing unexpected is staged
git commit -m "Add remaining modules and Render deployment"
git push origin abv/01/restaurant-module
git push origin abv/01/restaurant-module:prod
```

The last command only moves `prod` forward. If Git rejects it, `prod` has commits this branch lacks: merge them first, and do not force it.

## 3. Create the services

1. Sign up at [render.com](https://render.com) and connect GitHub.
2. Choose **New > Blueprint**, pick the repo, and select the `prod` branch.
3. Check that all three services say **Free**.
4. Enter `ADMIN_EMAIL` and a strong `ADMIN_PASSWORD`.
5. Enter a `GEMINI_API_KEY` if you have one. If not, and Render will not accept it blank, remove it from `render.yaml`. Support then uses template answers.
6. Apply, and wait for the first deploy to finish.

After this, every push to `prod` deploys automatically.

## 4. Check that it works

Replace `<app>` with the name in your Render URL.

1. Check the app and its two stores. Both checks should be `true`:

    ```bash
    curl https://<app>.onrender.com/health
    ```

2. Open `https://<app>.onrender.com/docs`.
3. In the app's logs, look for `Dispatch worker started` and no connection errors.
4. Run a small simulation. It signs webhooks with `whsec_aiopen_r2_test` by default:

    ```bash
    BASE_URL=https://<app>.onrender.com \
      pnpm simulate --orders 10 --riders 5 --timeout-seconds 300
    ```

    It should deliver every order and report 0 problems.

5. Leave the app idle for 20 minutes, then call `/health` again. It should wake and return 200.

Increase the simulation gradually. Timeouts under heavy load point to the small CPU. An order with two riders, or a rider over capacity, would be a real bug.

## 5. Lock it down

- **Turn off the test endpoint when you are not using it.** Set `EVAL_ENABLED` to `'false'` in `render.yaml` and push to `prod`. While it is on, anyone with the URL can create accounts and tokens. The simulator needs it on.
- **To rule out charges, do not add a payment method.** Without one, Render suspends free services at their limits instead of billing.

## Troubleshooting

| Problem                        | What to do                                                                 |
| ------------------------------ | -------------------------------------------------------------------------- |
| The build fails                | Run `docker build .` locally, and check that every module is committed     |
| The app exits at startup       | Read the log: a missing setting is named in the error                      |
| First request is slow or fails | The app was asleep. Wait a minute and retry                                |
| Out of memory, or very slow    | Lower `DB_POOL_MAX` and `DISPATCH_CONCURRENCY` (default 8)                 |
| A tracking stream drops        | Browser `EventSource` reconnects by itself and gets a fresh snapshot       |
| A deploy is bad                | Use **Rollback** on the app's page. This does not undo database migrations |

## Not covered

CI, a mock payment provider, backups and a custom domain.

For a graded deployment, keep `WEBHOOK_SECRET` as `whsec_aiopen_r2_test` and `EVAL_ENABLED` on, and preferably use a plan that does not sleep.
