# Concert Automated Ticketing System (CATS)

Ticket selling for a community or church concert, from the buyer's order to the signed financial report. Buyers use their phones, volunteers sell at the door and scan at the gate, and the report is worked out from the actual transactions.

## Run it on your computer

You need [Node.js](https://nodejs.org) 22.13 or newer.

```bash
npm install
```

```bash
npm start
```

- Buyers: http://localhost:3000
- Staff: http://localhost:3000/admin. The first login is in `data/admin-credentials.txt`, created the first time you start it.

The dashboard then shows a short checklist: name your site, fill in the concert, set the prices, choose how buyers can pay, add your staff, open ticket sales.

To put it online, follow [HOSTING.md](HOSTING.md).

## What it does

| Part | How it works |
|---|---|
| **Buying online** | Buyers pick tickets, enter a name and mobile number, and pay. Seats are held while they pay (20 minutes online, 48 hours for cash or transfer) and go back on sale by themselves. Overselling is blocked. |
| **Ways to pay** | Online with PayMongo, GCash or bank transfer that finance checks, or reserve online and pay cash. Turn each one on or off under **Set up, Settings**. |
| **Tickets** | One QR ticket per seat, ready as soon as the payment is confirmed. "Find my tickets" brings them back by order number and mobile number. |
| **Door sales** | Cashiers sell walk-ins on a phone. The screen shows the change to give. Complimentary tickets need a reason and count as ₱0. |
| **Gate** | Scans with the phone's camera. Each ticket admits one person once. It keeps working without internet and sends the scans later. |
| **Money** | Donations and sponsors, expenses with approval, a budget, and cash counts per cashier by bill and coin. |
| **Report** | Income statement with cross-checks, for printing and signing, or as an Excel workbook whose totals are live formulas. Closing the books locks every figure. |
| **Records** | The activity log shows who did what and when. Nobody can edit or delete its entries. |

## Who can do what

Give each volunteer their own login under **Set up, Staff**. The person who takes the money is not the person who confirms it.

| Role | Can do |
|---|---|
| **Admin** | Everything: set-up, staff, approvals, refunds, closing the books |
| **Finance** | Checks transfers, records income and expenses, receives counted cash, sees the report |
| **Cashier** | Sells tickets, receives cash for reservations, counts own cash |
| **Gate** | Scans tickets |

Each role has a one-page guide in the site itself: tap your name, then **How to use this**. Admins can print all four.

## Moving from the earlier version

Start the new version with the same `data` folder (or the same Railway volume). It upgrades the records by itself and first saves a copy in `data/backups`. Old orders, printed QR codes and logins keep working. Every existing login becomes an admin, so check **Set up, Staff** afterwards.

## Online payments (PayMongo)

Without keys, your own computer shows a pretend payment button for practice. It never appears on the hosted site.

1. Get your **secret key** from PayMongo (Dashboard, Developers, API keys). Start with the test key, `sk_test_...`.
2. Copy `.env.example` to `.env`. Fill in `PAYMONGO_SECRET_KEY` and `PUBLIC_URL` (the site's public https address).
3. Run `npm run setup-webhook` once. It tells PayMongo where to send payment notices and saves the signing secret in `.env`.
4. Restart the site. The dashboard says when PayMongo is in test mode.
5. When test payments work, replace the key with the live one, `sk_live_...`, and run step 3 again.

What happens in the difficult cases:

- **The notice from PayMongo doesn't arrive.** The site also asks PayMongo directly: when the buyer comes back, when they open their order, and before it releases the seats.
- **The payment arrives after the hold ended.** The buyer still gets tickets if seats are free. Otherwise the money goes back automatically.
- **The order was paid twice.** The extra payment goes back automatically.
- **The amount is wrong.** No ticket goes out, and the order appears under **Needs attention** on the dashboard.
- **Refund on an online order.** The tickets stop working first, then PayMongo sends the money back. If PayMongo doesn't answer, or the site restarts at that moment, the order appears under **Needs attention** so someone can check.

## Backups

- **Set up, Settings, Download backup** gives you one file with everything. Keep it outside the website, because it holds buyers' personal details.
- The site also saves a daily copy in `data/backups` and keeps them for up to a week. They are on the same disk, so they don't replace the download.
- To restore, stop the site, replace `data/tickets.db` with the backup file (renamed to `tickets.db`), delete `tickets.db-wal` and `tickets.db-shm` if they exist, and start again.
- Don't copy `tickets.db` while the site is running. The newest orders are not in that file yet.

## Tests

```bash
npm test
```

The tests start the real site on an empty temporary database, with a stand-in for PayMongo, and buy, refund, scan and count through it. GitHub runs them on every push.

## Files

| Where | What |
|---|---|
| `server.js` | Starts the site; rules that apply to every page |
| `lib/` | The business rules: orders, gate, money, cash counts, report, staff, database |
| `routes/` | The pages: buyers, payments, sales, gate, money, report, set-up |
| `views/` | Page frame, charts and icons |
| `public/` | Styles and the scripts that run on the phone |
| `test/` | Automated tests |
| `data/` | All records. Never put this folder on GitHub |

## Before you sell real tickets

- PayMongo and the e-ticket emails were tested against stand-ins, not real accounts. Make a few test-mode payments and one refund first.
- Try the gate scanner on the phones you will really use, in the light you will have.
- Read the privacy notice under **Set up, Settings**, and have whoever handles legal matters for you check it.
