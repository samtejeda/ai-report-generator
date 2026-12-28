# Costs: what we know, what drives it, what is still a guess

Living document. Update it whenever a plan, a builder or Sam finds a real price, and after every billing check. The repo is public: this file holds **unit prices and assumptions only**. **Sam keeps his actual monthly totals privately (decided 2026-12-03), so the log at the bottom stays empty on purpose.** Never put account ids, invoice numbers or card details here.

**Verified** means read from the vendor's own page or bill (say which and when). **Estimate** means from memory or a planning pass: treat it as a guess until checked.

## Prices and what drives them

| Item | Provider | Price | What drives the bill | Source, date | Status |
|---|---|---|---|---|---|
| Production database (Neon Scale, the plan with HIPAA) | Neon | $0.222 per compute-unit-hour, $0.35 per GB-month; typical **$31/month** for the page's "Intermittent load, 1 GB" setting; the "high load, 100 GB" preset is **3,000 CU-hours + 100 GB = $701** | Compute-hours (a database that sleeps costs little; one kept awake costs about 4 CU around the clock at the high preset), then storage. A maximum-CU limit caps compute. | Neon pricing page, Sam's screenshots, 2026-12-03 | Verified (page); the $31 is the page's assumption, not a quote |
| Staging database | Neon Free | $0 | Free plan limits | decision 22 | Estimate |
| CI database branches | Neon Free | $0; 10 branches per project including the root, 100 CU-hours a month, 1 GB | Branches alive at once (two per run), CU-hours | Neon docs read by platform-ops 2026-12-02 | Verified (docs); the compute limit on Free is unconfirmed |
| Spending alerts | Neon | Not available on the Free plan | n/a | Neon plans table, 2026-12-02 | Verified (docs) |
| Staging app (Fargate 0.5 vCPU / 1 GB, load balancer, public IPv4 x4, logs, ECR) | AWS | measured **about $0.067/hour, about $49/month** always on: Fargate about $0.025/hour (about $18/month), load balancer about $0.0225/hour (about $16), public IPv4 x4 about $0.02/hour (about $15); logs, ECR, SSM and data transfer showed $0 across about 133 running hours (about 5.5 days), with almost no traffic | **Fixed** hourly charges, not users. Stopping the task saves only Fargate (about $18); deleting the service stops most of the rest (whether the Express Mode load balancer goes with it is unverified). | Cost Explorer by service, read twice (2026-12-21 at about 87 running hours, 2026-12-23 at about 133); each of the three lines matches its unit price to within a cent | Verified (run rate, twice). Traffic was almost zero, so the usage-based lines (load balancer capacity units, data transfer) are untested under load; the service was deleted 2026-12-23 |
| Production app | AWS | about $45 to $55/month at about 5 users | Task size and count, load balancer, IPs | decision 22 | Estimate |
| Production database if RDS | AWS | roughly $50 to $100/month for a small always-on instance with a standby, backups and storage | Always on, billed every hour; a stopped instance restarts itself after 7 days | general knowledge, 2026-12-03 | Estimate, unverified. Aurora Serverless v2 may pause to zero (unverified): price and time a real resume in the RDS spike. |
| Model: a cloud LLM per token | provider TBD | Haiku about $6/month, Sonnet about $120/month at about 5 users | Tokens per report, reports per day | decision 22 | Estimate; not planned (a deliberate per-tenant switch, never a silent fallback) |
| Model: rented GPU | TBD | $35 to $235/month | Hours rented, size | decision 22 | Estimate |
| Model: hardware on the practice's side | n/a | $1,300 to $2,000 once | One time | decision 22 | Estimate |
| Tailscale (if a sidecar is chosen) | Tailscale | $0 on Personal, which its pricing page says is for non-commercial use; a paid plan was read as about $8 per user per month | Human users | platform-ops 2026-12-03 | Unanswered: does Personal cover a company? Ask Vista or Tailscale. |
| Cloudflare Tunnel (if chosen) | Cloudflare | Tunnel free; Access believed free for small teams; a domain about $10 to $15 a year | n/a | platform-ops 2026-12-03 | Unverified (the pricing page did not load) |
| Email | Resend | not priced yet | Emails sent | n/a | Open |
| Error tracking, monitoring, domain, backups beyond the database | TBD | not priced yet | n/a | n/a | Open |

## What is not known yet (the largest unknowns first)

1. **Which model path** (practice hardware, rented GPU, cloud model): it is the biggest swing, and the local model is still being tested; the methodology does not exist yet.
2. **Real AWS numbers beyond staging**: the staging run rate is measured (see the table); recheck after the test week for logs, ECR and data transfer, and after the service is deleted to confirm the load balancer and IPs stop billing. Production sizing is still open.
3. **Neon versus RDS** for production, and the Neon BAA (the page lists HIPAA, not BAA by name).
4. **Per-practice cost at scale**: the cost of one more practice (database compute and storage, tokens or GPU share, email, support) and the price that covers it. Not worked out yet; do it once item 1 is firmer.

## Rules of thumb already learned

- The staging and CI bills are mostly **fixed**, not per user. Production database cost follows load: a health check that touches the database keeps it awake and the bill up (the load balancer checks `/api/live` for that reason).
- Put a maximum on database compute and a budget alert on AWS before relying on either.
- "Off" is not free: pause saves only compute; delete the service to stop most of the AWS charge.

## Log of real figures

Kept empty on purpose: Sam records real figures privately (decided 2026-12-03). If a real price is found that is not a bill (for example a vendor page), put it in the table above with its source and date instead.

| Date | System | Amount | Note |
|---|---|---|---|
