# Putting CATS online

The site needs two things from a host:

1. **Run the code from GitHub.** The included `Dockerfile` works on any host that supports Docker.
2. **A persistent disk (volume).** Every order, ticket, picture and expense lives in one database file. Without a volume it is **erased on every redeploy**.

Free plans usually lack a persistent disk, so expect a small monthly cost. Check the host's pricing page before you start.

The steps below use **Railway** because it deploys straight from your GitHub repo and has volumes. Its screens change from time to time, so button names may differ slightly.

> Use **one** Railway project for this repo. Two projects means two separate sites with two separate sets of orders.

## 1. Create the service

1. Sign up at railway.com using **Login with GitHub**.
2. Click **New Project, Deploy from GitHub repo** and pick `Concert-Automated-Ticketing-System-CATS-`. Allow Railway access to that repo when asked.
3. Railway finds the `Dockerfile` and starts building.

## 2. Attach the volume (do not skip)

1. In the project, right-click the service (or use **+ New, Volume**) and add a **Volume** to it.
2. Set the **mount path** to `/data`.

## 3. Add the settings

In the service, open **Variables** and add:

| Name | Value |
|---|---|
| `ADMIN_PASSWORD` | A strong password you choose, at least 10 characters. You log in as `admin` with it. |
| `PUBLIC_URL` | Your site's address from step 4, for example `https://cats-production.up.railway.app` (no slash at the end). |

You can add these later:

| Name | What it turns on |
|---|---|
| `PAYMONGO_SECRET_KEY`, `PAYMONGO_WEBHOOK_SECRET`, `PAYMONGO_METHODS` | Online payments, see step 6 |
| `RESEND_API_KEY`, `EMAIL_FROM` | Tickets by email, see step 7 |

Names, prices, GCash details, staff and wording are not here. Change those in the site itself, under **Set up**.

## 4. Get the public address

1. Open **Settings, Networking** and click **Generate Domain**. If it asks for a port, enter `3000`.
2. Copy the address into the `PUBLIC_URL` variable, then redeploy.
3. Optional: attach your own domain in the same section, for example `tickets.yourparish.ph`. If you do, update `PUBLIC_URL` to match.

## 5. Check that it works

- Open `/admin` and log in as `admin` with your `ADMIN_PASSWORD`. Follow the checklist on the dashboard.
- Buyers can't see anything until you tick **Open ticket sales** on the concert page.
- Place a test cash order, receive it under **Orders**, then **Refund** it so it doesn't count in the report.
- Redeploy once and confirm the test order is still there. That proves the volume is working.

At this point buyers can pay by GCash or bank transfer, or reserve and pay cash. No PayMongo account is needed for either.

## 6. Turn on PayMongo (when ready)

1. Add `PAYMONGO_SECRET_KEY` (start with `sk_test_...`). If your account can't use both GCash and Maya, also add `PAYMONGO_METHODS`, for example `gcash`.
2. Register the payment notice once from your own computer. In the project folder, put the same key and `PUBLIC_URL` in a `.env` file and run:

   ```bash
   npm run setup-webhook
   ```

   It prints a success line and writes `PAYMONGO_WEBHOOK_SECRET=whsk_...` into your local `.env`.
3. Copy that `PAYMONGO_WEBHOOK_SECRET` value into Railway's Variables. Railway redeploys automatically.
4. The dashboard now says "PayMongo is in test mode". Make a few test payments and one refund.
5. To go live, replace the key with `sk_live_...` (on your computer and on Railway), run step 2 again, and copy the new secret to Railway.

## 7. Send tickets by email (optional)

Buyers always see their tickets on the order page. If you also want to email them:

1. Create an account at [resend.com](https://resend.com) and verify a domain you own. The free plan has a daily limit, so check it against your expected sales.
2. Add `RESEND_API_KEY`, and `EMAIL_FROM`, for example `San Isidro Concert <tickets@yourparish.ph>`.

The order form then asks for an email address. It stays optional.

## Day to day

- **Backups:** download one under **Set up, Settings** after every sales day. The dashboard reminds you weekly. The site also keeps a daily copy for up to a week, but on the same volume.
- **Changing the admin password:** edit `ADMIN_PASSWORD` in Variables. Everyone logged in as `admin` is signed out.
- **Updating the site:** changes on the `main` branch go live automatically. GitHub also runs the tests on every change. To keep a failed one from going live, turn on **Wait for CI** in the Railway service settings.
- **Don't update during the concert.** The site is away for a moment while it restarts. The gate scanner keeps working, but sales pause.
- **Logs:** the service's **Deployments, Logs** tab shows errors and PayMongo problems.

## Coming from the earlier version

Deploy the new version to the same service with the same volume. It upgrades the records when it starts and saves a copy in `/data/backups` first. Then check three things:

1. **Set up, Staff:** every old login is now an admin. Change their roles.
2. **Set up, Settings:** your wording is kept, and you can now edit it.
3. **Report:** the totals should match your last printed report.

## Other hosts

Any host works if it can build the `Dockerfile`, mount a persistent volume at `/data` and set the variables above, for example Fly.io, Render (a paid instance with a disk) or a small VPS with Docker. The `/healthz` address returns `ok` for uptime checks.

If your host puts more than one proxy in front of the site (for example Cloudflare plus its own), set `TRUST_PROXY` to that number. The site uses it to tell visitors apart when it slows down password guessing.
