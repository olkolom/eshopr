# eshopr

Primatrend staff use this Czech-language web app to process online orders, prepare products for stores, record sales and returns, and export shipping and refund files. It runs on Bun with Express, server-rendered EJS views, and MongoDB.

## Where to make changes

- `index.js` starts the server and handles Google OAuth, sessions, routing, and downloads. Follow each route's query parameters back to the corresponding EJS form or link.
- `getorders.js` synchronizes orders from the shop API, matches items against inventory, builds order and product lists, and records sales and returns. Its `init()` selects the `pmg` collections `orders`, `variants`, `sales`, and `returns`, plus `gls.points`. Express stores sessions in `pmg.sessions`.
- `views/` contains page templates. Shared markup and order and product tables live in `views/partials/`. Edit styles in `public/default.css`. Keep user-facing text in Czech.

After Google sign-in at `/auth`, a session without data redirects to `/refresh`. This calls `getOrdersData()`, writes order changes to MongoDB, and caches the resulting lists and user store assignments in `req.session.data`. When changing a list field, check its producer, route handlers, and templates together. Refresh the session before checking updated data.

## Local setup

Run from the repository root so Express resolves the views and static assets. Use `bun install --frozen-lockfile` to install dependencies and `bun index.js` to start the configured app. Bun is required for `Bun.s3` reads.

- Provide an ignored `users.json` with an `allowedUsers` array of Google email addresses and a top-level key for each email mapping to its array of store IDs. Match the ID types used by the inventory data.
- Configure `PORT`, `MONGO_URI`, `ESHOP_URI`, and `SESSION_SECRET` in the local environment or `.env`. Leave `URL` unset for local HTTP. Defining it enables secure cookies and trust in one proxy hop.
- Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URL` for the `/auth` callback. `ADMIN_USERS` is a comma-separated list of emails without spaces and controls refund administration separately from sign-in.
- Configure `FIRM_NAME`, `FIRM_ACCOUNT`, `FIRM_BANK`, and `FIRM_WEB` for exports. Bun's S3 client needs access to `actionarts`, `actionarts20`, and `specialarts` for refresh and `cardtrans.csv` for card refund processing.

## Verification and data safety

Run `bun --no-env-file test refunds.test.js` for the return form, validation, and refund routing tests. The test script in `package.json` deliberately exits with an error. For a syntax check without starting the server, run `node --check index.js && node --check getorders.js`.

Use isolated services and synthetic data for manual testing. Even signing in can trigger a database sync. GET requests to `/sell` and `/retsave` record transactions, and `/abo?save=true` marks returns paid. Verify affected views and database records after refresh. For export changes, check column order, delimiters, amount signs, and admin access where applicable.

Keep secrets, user mappings, and customer data out of commits and test fixtures. The `/ppl` route writes customer details to `public/ppl.csv`, which Express serves without authentication. Use synthetic addresses and remove generated test exports after verification.
