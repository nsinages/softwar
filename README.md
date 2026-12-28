# N-Signage — software.nsinages.in

Website for managing digital signage displays: customer accounts, adding displays, media,
uploads and display status. React (Vite) front end, serverless functions in `api/`, Supabase
PostgreSQL database, hosted on Vercel.

## Folders

| Folder | Contents |
|---|---|
| `src/` | React website (pages, components, styles) |
| `api/` | Vercel functions: `/api/auth`, `/api/devices`, `/api/transfer`, … |
| `shared/` | Code used by both the browser and the functions |
| `server/`, `discovery/` | Local-network mode (`npm start`, `npm run dev:lan`); `vite.config.js` also needs them to build |
| `supabase/migrations/` | Database schema |
| `scripts/` | Staff tools and the local `/api` for `npm run dev` |
| `public/` | Icons |

Media is never stored on the website: browsers send it directly to the displays.
The database holds only accounts, displays and metadata.

## Development

Needs Node.js 20.19 or later. Copy `.env.example` to `.env` and fill it in.
`DATABASE_URL` normally points at the live database, so changes made locally are real.

```bash
npm install
npm run dev        # http://localhost:5173, customer website with the real /api
npm run dev:lan    # local-network dashboard, no login
npm run lint
npm run build
```

## Deployment

Vercel builds and publishes every push to `main`.

1. Work on a branch; run `npm run lint` and `npm run build`.
2. Merge to `main`.
3. Check that https://software.nsinages.in/api/health returns `"ok":true`, then try login, displays and an upload.

**Vercel → Settings → Environment Variables (Production):** `DATABASE_URL`, `CRON_SECRET` and
`NSIGNAGE_TICKET_KEY` are required; `NSIGNAGE_P2P_ENABLED=true` turns on uploads from other networks.
The optional ones are in `.env.example`. Never add `SUPABASE_ADMIN_URL` to Vercel, and never start a
secret's name with `VITE_` (it would be published in the browser code).

**Rollback:** Vercel → Deployments → the previous Production deployment → ⋯ → Instant Rollback.
Then revert the faulty commit on `main`.

## Staff tools

```bash
npm run admin          # accounts and displays; lists its commands
npm run db:verify      # read-only database check
npm run upload:keygen  # new NSIGNAGE_TICKET_KEY
npm run db:migrate -- <file>   # applies one new migration, password unchanged
npm run db:setup       # applies the migrations AND changes the database password
```

After `npm run db:setup`, update `DATABASE_URL` in Vercel and redeploy, or the live website loses its database.

### Accounts and the admin dashboard

- Create an admin (staff computer only): `npm run admin -- create-admin <username>`. It prints a one-time
  key. On the website: **Forgot password?** → **I have a one-time key** → choose a password (14+ characters).
- Admins use the normal login page; `/admin` opens. There they create customer IDs (typed by hand, 6–24 letters and numbers, hard to guess), see customers and
  displays, disable accounts and reset logins.
- A customer creates one account at `/register` with the customer ID. The ID is permanent.
- Forgotten password: username + customer ID + number of displays. 3 tries in 24 hours. The number is easy
  to guess, so treat the customer ID as private: never print it on invoices or post it in group chats.

### Customer cannot reset the password with the customer ID

1. Verify them offline with at least two of: order number, device ID shown on the display,
   business details, call-back to the phone number on file.
2. Admin dashboard → **Reset login** (or `npm run admin -- reset-recovery <username>`). This signs them out everywhere.
3. Give them the one-time key by phone or in person. They use **Forgot password?** → **I have a one-time key**.
