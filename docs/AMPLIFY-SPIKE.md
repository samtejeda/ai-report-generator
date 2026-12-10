# AWS Amplify (Gen 3) spike: Sam's click-by-click guide

A **research spike**, not a decision. The question: could the new AWS Amplify ("Amplify Gen 3", CLI namespace `aws amplifygen3`, one service that hosts the app and runs a managed PostgreSQL database, sign-in and a data API) host this app and its database, in `us-east-2` (Ohio), on the free **Basic** plan? This guide has you create a **throwaway** Amplify app, run a short list of experiments, and bring back **evidence** (output you saw), not documentation. Nothing here changes `CLAUDE.md`, decision 22, or the ECS staging plan in `docs/AWS-STAGING-SETUP.md`; those stand until Sam decides otherwise.

**How to use it.** Do the steps in order. Each step ends with **You should see**; if you do not, stop there and tell platform-ops what you did see (error text is fine to share, a secret never is). Where the AWS documentation already predicts the answer, the step says **Docs predict** so your run can confirm or refute it. Every step can wait a day. Do the **answer sheet** (step 14) **before** the clean-up (step 15): deleting the app deletes the database and its logs.

**Rules (they come from `CLAUDE.md`; not optional):**
- **Synthetic data only, and almost no data at all.** The experiments below insert a few rows that say `synthetic`. No client, practice or real name goes in. Staging and this spike are not covered by any BAA.
- **Never type or paste a secret** (a password, a database token, an access key) into chat, a pull request, an issue or a file in this repository. The commands below print only non-secret facts. If a command ever prints something that looks like a token or password, do not copy it; tell platform-ops "a secret was printed" and why.
- **Ohio (`us-east-2`) only.** Your project is locked to it. If any page asks you to switch region, enable "advanced features", create an organization, upgrade the account or the Amplify plan, or add a payment method: **stop and report**. Read `docs/AWS-STAGING-SETUP.md`, step 1, for why. This guide never needs any of those.
- **The probe app is public while it exists.** Its address is long and random but not secret, and the three probe routes need no sign-in. They return only request headers (your own address), sleep, and the name of the database login role. Delete the apps the same day (step 15) unless you choose the optional 8-day check in step 13.
- **Do not connect the probe to the Neon project, to the ECS staging service, to Ollama or to any real setting.** Do not set any secret on the probe apps.
- **Commands run in AWS CloudShell** (terminal icon in the console's top bar, region **US East (Ohio)**, signed in as `aireport-admin`), as in `docs/AWS-STAGING-SETUP.md` step 1.3. **Curl tests of the public address run on your laptop** (so you see what a real visitor sees), and the guide says which.

**What is verified and what is not.** I (platform-ops) have no AWS access and **ran none of the AWS steps**. I downloaded every page of AWS's Amplify (Gen 3) User Guide (`docs.aws.amazon.com/amplify/latest/userguide`, 123 pages) and read closely the pages on the database, migrations, row-level security, extensions, connecting, capacity, pricing, quotas, Next.js and server-side rendering, security and compliance, rollback, logs and the configuration file; I also read the AWS CLI reference for the `amplifygen3` commands used here (the 2.43.6 pages), the AWS CLI change log, the CloudShell User Guide, the HIPAA Eligible Services page, the npm registry entries of three `@aws-amplifygen3` packages (and the type declarations of `db-js`), and our own code and migrations, all on **2026-12-10**. What the docs say is labeled **Docs predict**; none of it is evidence until you run the step. The three probe route files were syntax-checked with Node 24 and the two that need no AWS (`xff`, `sleep`) were called locally with test requests; **the SQL was not run anywhere** (no PostgreSQL was available to me) and nothing was run on Amplify. Console click paths may differ on your screen: trust the screen and keep the intent. The full list of unverified items is at the end.

---

## What the documentation already says (the bets your run will test)

| # | Question | What the docs say | If the docs are right, your run shows |
|---|---|---|---|
| 1 | `CREATE EXTENSION vector`? | Yes: `vector` (pgvector) is one of 26 allowed extensions on PostgreSQL 17, turned on by a migration with `create extension if not exists "vector" with schema extensions cascade;` | The extension installs, a `vector(768)` column and an `hnsw` index work |
| 2 | `CREATE ROLE ... LOGIN`, `GRANT`, RLS for a non-owner login? | **No.** `create role` fails with `42501`. The only login is the owner of your tables; it **bypasses row-level security "even on a table that sets `FORCE ROW LEVEL SECURITY`"** and "can't switch to another role". RLS applies only to the data API's roles (`anon`, `authenticated`) | `create role` refused; the login role has `rolbypassrls = true`; `set role` refused; a forced-RLS table shows every row. `GRANT` to the three built-in roles works |
| 3 | The 21 migrations unchanged? | Migrations are files named `<14-digit timestamp>_<description>.sql` in `migrations/`; every `deploy` applies new ones, each in its own transaction, recorded in `amplify.migrations`; a failure stops the deployment (`MIGRATION_FAILED`) and the site keeps serving the old version | Files 0000 to 0002 apply; **0003 fails on `CREATE ROLE app_runtime`** (and everything after it depends on that role) |
| 4 | How does a route connect? | No `DATABASE_URL`: the login password is a **short-lived AWS Sign-In token** (new connections for up to an hour); `@aws-amplifygen3/db-js` hands a node-postgres pool a **password callback** so each new connection gets a valid token. The database endpoint is public, TLS only (`sslmode=verify-full`) | The probe route connects with no password in any setting |
| 5 | Forwarded-for hops | Docs do not say | You measure it (step 5) |
| 6 | Route that sleeps 90 s | Server-side limit is **60 seconds per invocation, not configurable** ("Max timeout per hosting compute function invocation: 60 sec"); middleware 10 s. Docs do not say what the visitor sees | You see it (step 6) |
| 7 | HIPAA and BAA | The Amplify compliance page lists HIPAA among programs without naming components. AWS's HIPAA Eligible Services list (last updated 2026-12-09) names **"AWS Amplify Console"**, not "AWS Amplify" or "Amplify Gen 3". Docs say nothing about plans | AWS Support's written answer (step 12) |
| 8 | Idle cost | Basic is **$0 a month**. The database sleeps after 5 minutes without traffic and is not billed while asleep. **On Basic, Amplify pauses the backend after 7 days of inactivity** (it then serves nothing until `backend resume`) | The usage page and Cost Explorer (step 13) |

Also from the docs: Next.js 15.5.15 and later is supported, `proxy.ts` needs **16.2 or later** (we have 16.4.6), all server code runs on **Node 24**, and the build runs `npx @aws-amplifygen3/adapter-nextjs` in AWS (step 11 checks our app for real).

---

## 0. Before you start

You need: the CloudShell setup from `docs/AWS-STAGING-SETUP.md` step 1 (an IAM admin user with MFA; no access keys), a laptop terminal with `curl`, and a browser.

| Thing | Name |
|---|---|
| Region | `us-east-2` (Ohio) |
| Probe app (has the database) | `aireport-spike-probe` |
| Our-app test (no database) | `aireport-spike-app` |
| Environment used | `preview` (the default; Basic allows two: `preview` and `production`) |
| Working folder in CloudShell | `~/amplify-spike` (never inside this repository) |
| Temporary IAM role (step 7.4) | `spike-db-only` |

Plan limits on Basic that matter here (Docs predict, from AWS's "Pricing and spend limits" and "Quotas" pages): up to 25 apps, **2 backends per account** (the probe uses one), 2 environments per app, 1 concurrent deployment, 5 vCPU-hours and 400 GB-hours of compute a month **including builds**, 1 BCU of database capacity, 1 GB of database storage per branch, **no** point-in-time restore, **no** VPC connectivity.

---

## 1. CloudShell, the CLI and a `psql`

### 1.1 Settings for every new CloudShell session

CloudShell forgets shell settings when the session ends (about 20 to 30 minutes without typing). Paste this block at the start of every session (it is repeated where needed):

```sh
export AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2
export PATH=/home/cloudshell-user/usr/local/bin:$PATH      # harmless if you never install a newer CLI (1.2)
export ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
aws sts get-caller-identity --query Arn --output text      # must end :user/aireport-admin, never :root
```

### 1.2 Is `aws amplifygen3` in CloudShell?

```sh
aws --version
aws amplifygen3 help | head -40
uname -m
```

**Docs predict:** the `amplifygen3` commands arrived in **AWS CLI 2.43.0**; the newest CLI I could read (2.43.6) is what the command reference describes. CloudShell's own guide says its AWS CLI "is updated automatically with scheduled upgrades", but gives no version, so **I cannot say whether your CloudShell already has 2.43.x** (unverified).

**You should see:** `aws-cli/2.43.x` or higher, and a command list that includes `create`, `deploy`, `db`, `backend` and `app`. Record the version.

**If `aws amplifygen3` is not found** (`invalid choice`) **or the version is below 2.43.6**, install the current CLI into your home folder (this is AWS's own CloudShell procedure; it survives sessions because it lives in `$HOME`):

```sh
cd ~
# uname -m said x86_64 -> awscli-exe-linux-x86_64.zip ; said aarch64 -> awscli-exe-linux-aarch64.zip
curl -sS "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o awscliv2.zip
unzip -q awscliv2.zip
sudo ./aws/install --install-dir /home/cloudshell-user/usr/local/aws-cli --bin-dir /home/cloudshell-user/usr/local/bin
rm -rf awscliv2.zip aws
echo 'export PATH=/home/cloudshell-user/usr/local/bin:$PATH' >> ~/.bashrc
export PATH=/home/cloudshell-user/usr/local/bin:$PATH
aws --version
aws amplifygen3 help | head -40
```

**You should see:** `aws-cli/2.43.x` (or newer) and the command list. A copy you install yourself is **not** updated automatically; that is fine for a one-day spike. If it still fails, stop and report the exact message. (The release notes say 2.43.6 fixed database commands minting their token only in `us-east-2`; Ohio is `us-east-2`, so even an earlier 2.43 should work for you, but use the newest.)

No `aws login` is needed: CloudShell already runs with your console sign-in.

### 1.3 A `psql` 16 or newer

The `db` commands run `psql` from a container image **when Docker is running**, otherwise they need a `psql` 16 or newer you name yourself. Naming your own avoids any Docker image download:

```sh
psql --version
```

If it is missing or older than 16 (the AWS documentation gives this for Amazon Linux 2023; CloudShell's operating system is not stated in what I read, unverified):

```sh
sudo dnf install -y postgresql17
psql --version
```

Then, and in every session:

```sh
export AWS_AMPLIFY_PSQL_BIN="$(command -v psql)"     # the documented variable the db commands read (same as --psql)
```

**You should see:** `psql (PostgreSQL) 17.x` (16 or newer). If `dnf` cannot find `postgresql17`, stop and report the message.

### 1.4 Helpers (paste once per session, after you have done step 4)

These shorten every later command. `Q` runs one statement; `QF` runs a file and prints every result.

```sh
APP=aireport-spike-probe
Q()  { aws amplifygen3 db query "$1" --app "$APP" --env preview; }
QF() { aws amplifygen3 db query --file "$1" --all-results --output json --app "$APP" --env preview; }
```

---

## 2. Confirm the plan is Basic, and that nothing needs your approval

1. Console, region **US East (Ohio)**, open `https://us-east-2.console.aws.amazon.com/amplifygen3/home`.
2. Left menu **Amplify plan**, tab **Manage plan**.

**You should see:** **Basic** as the current plan (free, per AWS's "Pricing and spend limits" page: "Amplify subscribes your account to the free Basic plan by default"). Write down what the page says about the plan and the usage allowances.

**STOP and report** if the page asks you to subscribe, add a payment method, upgrade the account, enable an organization or change region. **Do not click Upgrade** (Pro is $20 a month; a paid plan is a paid service that is not in `CLAUDE.md`, so it needs Sam's decision first, and this spike is designed to need none).

---

## 3. Write the probe app (in CloudShell)

A tiny Next.js app, plain JavaScript, same Next, React and Node versions as ours (`next` 16.4.6, `react` 19.3.1). It has three routes: `xff` (echoes forwarded-address headers), `sleep` (waits a given number of seconds) and `db` (connects to the database the way server code would). Versions were read from the npm registry on 2026-12-10: `pg` 8.23.1 (about 114 million weekly downloads), `@aws-amplifygen3/db-js` 1.0.0 (about 15,000 weekly downloads, no install scripts, one dependency, `@aws-amplifygen3/auth-js`). They live only in this throwaway folder, never in the repository's `package.json`.

```sh
mkdir -p ~/amplify-spike/probe/app/api/probe/xff ~/amplify-spike/probe/app/api/probe/sleep ~/amplify-spike/probe/app/api/probe/db ~/amplify-spike/probe/migrations
cd ~/amplify-spike/probe

cat > package.json <<'EOF'
{
  "name": "aireport-spike-probe",
  "private": true,
  "scripts": { "build": "next build", "start": "next start" },
  "dependencies": {
    "@aws-amplifygen3/db-js": "1.0.0",
    "next": "16.4.6",
    "pg": "8.23.1",
    "react": "19.3.1",
    "react-dom": "19.3.1"
  }
}
EOF

cat > amplify.jsonc <<'EOF'
{
  "name": "aireport-spike-probe",
  "deploy": {
    "install": "npm install",
    "build": "npx @aws-amplifygen3/adapter-nextjs",
    "output_directory": ".amplify"
  },
  "backend": {}
}
EOF

cat > app/layout.js <<'EOF'
export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
EOF

cat > app/page.js <<'EOF'
export default function Page() {
  return <main><p>Amplify spike probe. Throwaway. Synthetic. No data.</p></main>;
}
EOF

cat > app/api/probe/xff/route.js <<'EOF'
export const dynamic = "force-dynamic";

// Headers whose VALUES are shown (addresses and protocol only; no cookies, no authorization).
const SHOW = [
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "x-forwarded-proto",
  "x-forwarded-host",
  "x-forwarded-port",
  "cloudfront-viewer-address",
  "via",
];

export async function GET(request) {
  const headers = request.headers;
  const shown = {};
  for (const name of SHOW) {
    const value = headers.get(name);
    if (value !== null) shown[name] = value;
  }
  const raw = headers.get("x-forwarded-for");
  return Response.json({
    xForwardedForRaw: raw,
    xForwardedForEntryCount: raw === null ? 0 : raw.split(",").length,
    shown,
    allHeaderNames: [...headers.keys()].sort(),
  });
}
EOF

cat > app/api/probe/sleep/route.js <<'EOF'
export const dynamic = "force-dynamic";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function GET(request) {
  const url = new URL(request.url);
  const seconds = Math.min(Math.max(Number(url.searchParams.get("s")) || 5, 5), 120);
  const mode = url.searchParams.get("mode") === "stream" ? "stream" : "buffered";
  const started = Date.now();
  const log = (message) =>
    console.log(
      JSON.stringify({ probe: "sleep", mode, seconds, elapsedSeconds: Math.round((Date.now() - started) / 1000), message }),
    );

  log("start");
  if (mode === "stream") {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      async start(controller) {
        for (let i = 5; i <= seconds; i += 5) {
          await wait(5000);
          log("tick");
          controller.enqueue(encoder.encode(`tick ${i}\n`));
        }
        log("done");
        controller.enqueue(encoder.encode("done\n"));
        controller.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  for (let i = 5; i <= seconds; i += 5) {
    await wait(5000);
    log("tick");
  }
  log("done");
  return Response.json({ slept: seconds, elapsedMs: Date.now() - started });
}
EOF

cat > app/api/probe/db/route.js <<'EOF'
import pg from "pg";
import { createDatabaseConnector } from "@aws-amplifygen3/db-js";

export const dynamic = "force-dynamic";

let pool;

export async function GET() {
  const started = Date.now();
  try {
    if (!pool) {
      const config = await createDatabaseConnector().pgConfig();
      pool = new pg.Pool({ ...config, max: 2 });
    }
    const afterConfig = Date.now();
    const { rows } = await pool.query(
      `select current_user as login_role, r.rolsuper as superuser, r.rolbypassrls as bypass_rls,
              r.rolcreaterole as create_role, current_setting('server_version') as server_version
         from pg_roles r where r.rolname = current_user`,
    );
    return Response.json({
      ok: true,
      ...rows[0],
      msConfig: afterConfig - started,
      msQuery: Date.now() - afterConfig,
      msTotal: Date.now() - started,
    });
  } catch (error) {
    console.error("probe db failed", error?.name, error?.code, error?.message);
    return Response.json(
      { ok: false, errorName: error?.name ?? null, errorCode: error?.code ?? null, msTotal: Date.now() - started },
      { status: 500 },
    );
  }
}
EOF

ls -R app migrations | head -30
```

**You should see:** `app/layout.js`, `app/page.js` and the three `route.js` files under `app/api/probe/`; `migrations` is empty for now. The `db` route returns **no host, no token and no password**, only the login role's name and three yes/no flags.

---

## 4. First deploy: creates the app, the backend and the database (empty)

```sh
cd ~/amplify-spike/probe
aws amplifygen3 deploy --env preview
```

This uploads the folder, builds it **in AWS** (your CloudShell does not build), creates the backend (a PostgreSQL 17 database on its own cluster) and prints a `Visit:` address. The first deployment to a backend branch waits as `Queued` while the database is created, so allow 5 to 15 minutes. If it fails, stop and send `aws amplifygen3 deployment get --id <the id it printed> --env preview` and `aws amplifygen3 logs get --log-type build --deployment-id <the id> --env preview` (build logs; they hold no secret).

**You should see:** `Deployment succeeded`, a line `Visit:  https://preview-xxxx--aireport-spike-probe....amplify.app/`, and a backend reported `READY`. Then check:

```sh
aws amplifygen3 app get --app aireport-spike-probe
aws amplifygen3 migration list --env preview     # no migrations yet
```

**You should see:** the app with its backend `READY`. Note the **build duration** and the **version of `@aws-amplifygen3/adapter-nextjs`** the build log shows (`logs get --log-type build --deployment-id <id> | head -60`).

On your **laptop** (the address is not secret; it is the one printed by `Visit:`):

```sh
export PROBE_URL="https://preview-xxxx--aireport-spike-probe....amplify.app"     # no trailing slash
curl -sS -o /dev/null -w 'home http=%{http_code}\n' "$PROBE_URL/"
```

**You should see:** `home http=200`. Run the helpers block from step 1.4 in CloudShell now.

---

## 5. Question 5: how many `x-forwarded-for` hops reach a route?

`TRUSTED_PROXY_HOPS` (`lib/auth/client-ip.ts`, `docs/RUNBOOK.md` "Client address and the forwarded header") is the number of addresses **our own** proxies add to the right end of `x-forwarded-for`; the app counts that many places from the right. Too low or too high fails closed (everyone shares one rate-limit bucket); a wrong value that points at a caller-supplied entry would be a bypass, so this has to be measured, not guessed.

On your **laptop** (`-4` forces IPv4 so your address is predictable):

```sh
MYIP="$(curl -4 -s https://checkip.amazonaws.com)"; echo "my address: $MYIP"
echo "--- A: no header sent";                    curl -4 -sS "$PROBE_URL/api/probe/xff"; echo
echo "--- B: one forged entry";                  curl -4 -sS -H "X-Forwarded-For: 198.51.100.7" "$PROBE_URL/api/probe/xff"; echo
echo "--- C: two forged entries";                curl -4 -sS -H "X-Forwarded-For: 198.51.100.7, 203.0.113.9" "$PROBE_URL/api/probe/xff"; echo
echo "--- D: two separate header lines";         curl -4 -sS -H "X-Forwarded-For: 198.51.100.7" -H "X-Forwarded-For: 203.0.113.9" "$PROBE_URL/api/probe/xff"; echo
```

Run the same A once from **CloudShell** too (a different public address, a second data point):

```sh
curl -4 -sS "$PROBE_URL/api/probe/xff"; echo ; curl -4 -s https://checkip.amazonaws.com
```

**How to read it** (`198.51.100.7` and `203.0.113.9` are documentation addresses, never real):

| What `xForwardedForRaw` shows | Meaning | `TRUSTED_PROXY_HOPS` |
|---|---|---|
| A: exactly `MYIP` (1 entry). B: only `MYIP` (the forged value is gone) | The platform **replaces** the header with the viewer's address | **1** |
| B: `198.51.100.7, MYIP` and C: `198.51.100.7, 203.0.113.9, MYIP` | One platform layer **appends** the viewer's address; the entry just left of it is the caller's claim | **1** |
| B: `198.51.100.7, MYIP, <another address>` | Two layers append; the **second from the right is the viewer** | **2** |
| `MYIP` is not at the position you counted, or D shows the header split in a way the app cannot count | Do not trust any value | **stop and report** (a code change would be needed) |
| `xForwardedForRaw` is `null` and the viewer's address is only in another header (look at `shown` and `allHeaderNames`) | The app would have to read a different header | **stop and report** (a code change would be needed) |

**You should see:** the table row that matches, the same answer for B, C and D, and `MYIP` at the counted position. Record the four raw values with your own address replaced by the text `MYIP` (never paste your real address anywhere public). Also record the **list `allHeaderNames`** from A.

---

## 6. Question 6: a route that sleeps 90 seconds

Everything here runs on your **laptop**. The route logs a line every 5 seconds, so step 6.4 can show whether the function kept running after the visitor was cut.

```sh
echo "--- control: 20 s, buffered"
curl -4 -sS -i --max-time 150 -w '\n--- http=%{http_code} total=%{time_total}s bytes=%{size_download}\n' "$PROBE_URL/api/probe/sleep?s=20&mode=buffered"

echo "--- 90 s, buffered (the body comes only at the end)"
curl -4 -sS -i --max-time 150 -w '\n--- http=%{http_code} total=%{time_total}s bytes=%{size_download}\n' "$PROBE_URL/api/probe/sleep?s=90&mode=buffered"; echo "curl exit=$?"

echo "--- 90 s, streamed (a line every 5 s; watch where it stops)"
curl -4 -sS -N -i --max-time 150 -w '\n--- http=%{http_code} total=%{time_total}s bytes=%{size_download}\n' "$PROBE_URL/api/probe/sleep?s=90&mode=stream"; echo "curl exit=$?"
```

Then, in a **browser**, open `$PROBE_URL/api/probe/sleep?s=90` (type the address) with the developer tools **Network** tab open, wait about 70 seconds, and write down what the page shows, the status code and the time in the Network tab.

**Docs predict:** the buffered 90 s request ends at about 60 seconds with an error status. The docs do not say which status or body; the closest hint is that a request past the **middleware** limit "gets a `500` with an empty body" and that the backend's data API answers `504` with `GATEWAY_TIMEOUT` after 60 seconds. **You should see:** the 20 s control returns `200` after about 20 s with `"slept":20`. For 90 s, record the **status line, the body text, `total=` and curl's exit code** (curl exit 18 means a partial transfer, 52 an empty reply, 56 a receive failure; 0 means a normal answer). For the streamed run record the **last `tick` line** before it stops. If the streamed run **does** reach `done` after 90 s, that is a major result (streaming is not cut): report it.

### 6.4 Did the function keep running after the visitor was cut? (CloudShell)

```sh
aws amplifygen3 logs get --env preview --since 30m --filter probe
```

**You should see** `start` and `tick` lines for each request. Record, for the 90 s runs, the **highest `elapsedSeconds`** you see before `done` (or the absence of `done`). This matters for us: `lib/reports/generation-limits.ts` has a 270 s run limit and a 360 s lease, so a function killed at 60 s would strand a report in `generating` until its lease expires. Real-mode generation (a model call can run up to 120 s, the route up to 300 s) cannot fit in 60 s on this platform unless it moves to the `jobs` table (CLAUDE.md "v2"); that is a design change, not a setting.

---

## 7. Question 4: how does a server route connect, and what would our code change?

### 7.1 From the deployed route (this is the real answer)

On your **laptop**:

```sh
curl -4 -sS -w '\nhttp=%{http_code} total=%{time_total}s\n' "$PROBE_URL/api/probe/db"
curl -4 -sS -w '\nhttp=%{http_code} total=%{time_total}s\n' "$PROBE_URL/api/probe/db"      # second call: pool already open
```

**Docs predict:** `{"ok":true,"login_role":"...","superuser":false,"bypass_rls":true,...}` with `server_version` 17.x. The route used **no password setting at all**: `createDatabaseConnector()` read `AMPLIFY_BACKEND_BRANCH_ARN`, `AMPLIFY_DATABASE_HOST/PORT/NAME` (set by Amplify) and signed an AWS Sign-In call with the environment's role (default "scoped" mode allows `signin:CreateOAuth2Token` and `amplifygen3:Connect` on the environment's branches). **Record:** `login_role` (a name, not a secret), `bypass_rls`, `msConfig` (token mint, first call only), `msQuery`, and both `total=` values. **If `ok` is false:** record `errorName` and `errorCode`, run `aws amplifygen3 logs get --env preview --since 15m --filter "probe db"` and send the lines.

### 7.2 From outside Amplify, with your own credentials (CloudShell)

This is what a migration run or a script on your laptop would do.

```sh
aws amplifygen3 db connect --print --app aireport-spike-probe --env preview     # connection details; the docs say it prints no token
aws amplifygen3 db token --output json --query 'keys(@)' --app aireport-spike-probe --env preview   # field NAMES only
Q "select now(), version()"
```

**You should see:** a host of the form `<branch-id>.db.amplify.app`, port 5432, `sslmode=verify-full`; a list of field names (never run `db token` without the `--query`, it prints the password-equivalent); and a row with the time and a PostgreSQL 17 version string. Record the host **pattern** (the part after the first dot) and the field names.

### 7.3 The token's lifetime (docs only; not measured)

**Docs predict:** the token opens **new** connections for up to an hour; "a session that's already open stays open for up to an hour after it connects"; `db-js` caches one token for all new connections and refreshes it 60 seconds before expiry. So a pool needs the **password callback**, not a fixed password. Whether a session survives past an hour is not stated precisely ("up to"); unverified, not worth an hour of your time now.

### 7.4 From a **role** with only the database permission (the nearest test of an ECS task role)

The ECS staging service has an execution role and no task role. Our code would need a task role that can sign in to the database. This step proves a role session (not your admin user) can do it from outside Amplify, with only these three permissions:

```sh
# the branch ARN: read it from the output (it starts arn:aws:amplifygen3:us-east-2: and ends /branch/<name>)
aws amplifygen3 branch list --env preview --output json | head -40
BRANCH_ARN="<paste the branch ARN here; it contains your account number, so keep it in your terminal only>"

cat > ~/amplify-spike/trust-spike-db.json <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow",
 "Principal":{"AWS":"arn:aws:iam::${ACCOUNT_ID}:user/aireport-admin"},"Action":"sts:AssumeRole"}]}
EOF
aws iam create-role --role-name spike-db-only --assume-role-policy-document file://$HOME/amplify-spike/trust-spike-db.json \
  --query 'Role.RoleName' --output text

cat > ~/amplify-spike/policy-spike-db.json <<EOF
{"Version":"2012-10-17","Statement":[
 {"Sid":"MintToken","Effect":"Allow","Action":"signin:CreateOAuth2Token","Resource":"*"},
 {"Sid":"ConnectOneBranch","Effect":"Allow","Action":["amplifygen3:Connect","amplifygen3:GetBranch"],"Resource":"${BRANCH_ARN}"}
]}
EOF
aws iam put-role-policy --role-name spike-db-only --policy-name db-connect --policy-document file://$HOME/amplify-spike/policy-spike-db.json
sleep 20      # IAM changes take a few seconds to spread

( read -r AK SK ST <<<"$(aws sts assume-role --role-arn "arn:aws:iam::${ACCOUNT_ID}:role/spike-db-only" \
      --role-session-name spike --query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text)"
  export AWS_ACCESS_KEY_ID="$AK" AWS_SECRET_ACCESS_KEY="$SK" AWS_SESSION_TOKEN="$ST"
  aws sts get-caller-identity --query Arn --output text | sed 's/[0-9]\{12\}/<account>/'
  aws amplifygen3 db query "select current_user, now()" --branch-arn "$BRANCH_ARN" )
```

**You should see:** `arn:aws:sts::<account>:assumed-role/spike-db-only/spike`, then a row with the login role and the time. That shows a **role session** can mint the token and connect from outside Amplify with just `signin:CreateOAuth2Token` and `amplifygen3:Connect`/`GetBranch` on that one branch. **STOP and report** an `AccessDenied` (send the message; it names the missing action, which is useful) or `IAM authentication failed`. What this does **not** prove: that the same works from inside an ECS task (credentials arrive by a different path) or that ECS can reach the endpoint (it is a public TLS endpoint, so a Fargate task with a public address should); both are unverified until tried.

### 7.5 Does the database wake from sleep, and how slowly?

**Docs predict:** after 5 minutes without traffic the database, auth and data API sleep; the next request wakes them "in seconds"; no compute is billed while asleep. Wait **at least 10 minutes** with no requests to the probe (do other steps meanwhile, but not the `db` route or any `Q` command), then on your laptop:

```sh
curl -4 -sS -w '\nhttp=%{http_code} total=%{time_total}s\n' "$PROBE_URL/api/probe/db"     # the cold request
curl -4 -sS -w '\nhttp=%{http_code} total=%{time_total}s\n' "$PROBE_URL/api/probe/db"     # the warm one
```

**You should see:** the cold `total=` larger than the warm one. Record both. (The compute function and the database are separate sleepers; the route's `pool` may also be gone, so this measures both together.)

### 7.6 What our code would change (read from our repository; not run)

A static `DATABASE_URL` and `AUTH_DATABASE_URL` cannot exist: Amplify "doesn't set one in a deployment" and the password is a token that changes. Today (`lib/db/index.ts`, `lib/db/auth-db.ts`) both pools are built from the URL with the Neon WebSocket driver (`@neondatabase/serverless`, `drizzle-orm/neon-serverless`). What would change:

1. **The driver.** Amplify's database speaks plain PostgreSQL over TCP, so the Neon WebSocket pool is replaced by node-postgres (`pg`) with `drizzle-orm/node-postgres`. `@neondatabase/serverless` appears in **22 files** (grep on 2026-12-10): the two pool files, `lib/db/tenant.ts`, the lint config, six scripts (`bootstrap-owner`, `seed-report-template`, `mfa-reset`, `db-status` and the CI helpers) and eleven test and harness files.
2. **The pool config** comes from `createDatabaseConnector().pgConfig()` (host, user, TLS verification on, and a **password callback**), not from a URL. New dependency `@aws-amplifygen3/db-js` (1.0.0, first release; about 15,000 weekly downloads); `pg` is a new direct dependency. Both go through the new-dependency checks in `ORCHESTRATION.md` when it is real work.
3. **`lib/env.ts`** drops `DATABASE_URL` and `AUTH_DATABASE_URL` and reads `AMPLIFY_BACKEND_BRANCH_ARN`, `AMPLIFY_DATABASE_HOST`, `AMPLIFY_DATABASE_PORT` and `AMPLIFY_DATABASE_NAME` (set by the platform; the `PROCESS_ENV_ALLOWED` lint rule applies as today). The second runtime role would also go away: the docs describe **one login per database branch**, so the `auth_runtime` separation (the auth tables reachable only by the auth role) could not be reproduced with two logins (Docs predict; question 2 tests it).
4. **Owner scripts and migrations** (`drizzle.config.ts`, `db:migrate`, `db:status`, `bootstrap-owner`, `mfa-reset`) would build their connection from `aws amplifygen3 db token` (which prints a one-hour password) instead of `DATABASE_URL_UNPOOLED`.
5. **From ECS** the same code runs only if the task has a **task role** with `signin:CreateOAuth2Token` and `amplifygen3:Connect` (step 7.4). Express Mode's create command takes `--task-role-arn` (read from the CLI reference); our current staging command passes none.
6. **Limits to remember:** 150 connections per branch at 1 BCU, 20 new direct connections a second per branch, failed logins from one address are rate-limited ("a client that keeps retrying a bad or expired credential can lock out other clients behind the same address").

---

## 8. Question 2: can we create roles, and does a non-owner login get row-level security?

`tenantDb` (`lib/db/tenant.ts`) sets `app.organization_id` in each transaction, and the policies in migration 0004 are written `TO app_runtime`, a role that migration 0003 creates and that the app joins through a login role (`app_login_staging`) made with `CREATE ROLE ... LOGIN ... IN ROLE app_runtime`. Everything below runs in CloudShell with the helpers from step 1.4. It touches only a scratch table.

### 8.1 Who are we, and what can we do?

```sh
Q "select current_user, session_user, r.rolsuper, r.rolcreaterole, r.rolbypassrls, r.rolcanlogin from pg_roles r where r.rolname = current_user"
Q "select rolname, rolcanlogin, rolbypassrls, rolsuper from pg_roles where rolname !~ '^pg_' order by rolname"
Q "select pg_has_role(current_user,'anon','member') as anon, pg_has_role(current_user,'authenticated','member') as authenticated, pg_has_role(current_user,'service_role','member') as service_role"
```

**Docs predict:** one login (named in the docs `amplify_admin`, and "a database user dedicated to that one branch" elsewhere; the two statements do not obviously agree, so **record the real name**), not a superuser, `rolbypassrls` **true**; the role list shows `anon`, `authenticated`, `service_role` and Amplify's own roles; membership results are probably `false` or `true` (record them). Put the login name in your shell (it is not a secret): `export LOGIN_ROLE=<the name>`.

### 8.2 Can we create roles?

```sh
Q "create role spike_group nologin"
Q "create role spike_login login password 'throwaway-fake-do-not-reuse'"
```

**Docs predict:** both fail with `ERROR: permission denied to create role` (SQLSTATE `42501`). **If either succeeds:** record it, then immediately run `Q "drop role spike_login"` and `Q "drop role spike_group"` and tell platform-ops (the docs would be wrong, which changes the answer).

### 8.3 Can we switch to a role whose rules do apply?

```sh
Q "set role authenticated; select current_user"
```

**Docs predict:** refused ("can't switch to another role"). If it works, record `current_user` and run step 8.4 once more with a `set role authenticated;` line added after `begin;` inside the file.

### 8.4 Does a forced-RLS table hide rows from our login?

```sh
cat > ~/amplify-spike/rls-test.sql <<'EOF'
create table public.spike_rls (
  id int generated always as identity primary key,
  organization_id uuid not null,
  note text
);
insert into public.spike_rls (organization_id, note) values
  ('11111111-1111-1111-1111-111111111111', 'synthetic practice A'),
  ('22222222-2222-2222-2222-222222222222', 'synthetic practice B');
alter table public.spike_rls enable row level security;
alter table public.spike_rls force row level security;
create policy tenant_isolation on public.spike_rls for all
  using (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid)
  with check (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid);

select 'no tenant setting' as case_name, count(*) as rows_visible from public.spike_rls;
select set_config('app.organization_id', '11111111-1111-1111-1111-111111111111', false);
select 'tenant A setting' as case_name, count(*) as rows_visible from public.spike_rls;

drop table public.spike_rls;
EOF
QF ~/amplify-spike/rls-test.sql
```

**How to read it:** if row-level security applied to our login you would see `0` (no setting fails closed) and then `1`. If it is bypassed you see `2` and `2`. If the file stops with an error, record it and run `Q "drop table if exists public.spike_rls"` so no scratch table is left behind. **Docs predict `2` and `2`** (a "direct connection is owner-level access ... bypasses row-level security, even on a table that sets FORCE ROW LEVEL SECURITY, so do not rely on a policy to limit what a direct connection reads or writes"). Record both counts.

### 8.5 What `GRANT` can do here

```sh
Q "create table public.spike_grant (id int)"
Q "grant select on public.spike_grant to authenticated"
Q "select grantee, privilege_type from information_schema.role_table_grants where table_name = 'spike_grant' order by 1,2"
Q "drop table public.spike_grant"
```

**Docs predict:** `GRANT` to the existing roles works. (Our migrations grant to `app_runtime` and `auth_runtime`, which cannot exist, so those lines are what fail in step 9.)

**What this means (for Sam and the supervising agent, not for you to decide):** if 8.2 to 8.4 come out as predicted, the app's database login is the table **owner**, with no row-level security applied to it, no per-table least-privilege grants, and no separate login for authentication. `CLAUDE.md` makes "Postgres row-level security is the second layer underneath" and the `app_runtime`/`auth_runtime` split non-negotiable security rules, so this would be a stop-and-ask item before any further work. The data API **does** apply row-level security, but only to `anon` and `authenticated` with per-user tokens from Amplify's own sign-in, which is a different tenant model (no `app.organization_id` setting) and would replace our own Better Auth sign-in; that is a redesign, not a configuration.

---

## 9. Questions 1 and 3: our 21 migrations, unchanged, through Amplify's own runner

Clone our repository (public; no sign-in needed) and copy the migrations **byte for byte** into the probe's `migrations/` folder, renamed only to Amplify's `<14-digit timestamp>_<description>.sql` form:

```sh
cd ~/amplify-spike
git clone --depth 1 https://github.com/samtejeda/ai-report-generator.git ourapp
ls ourapp/drizzle/0*.sql | wc -l                           # 21

cd ~/amplify-spike/probe
rm -f migrations/*
i=0
for f in ~/amplify-spike/ourapp/drizzle/0*.sql; do
  i=$((i+1))
  name="$(basename "$f" .sql)"; name="${name#[0-9][0-9][0-9][0-9]_}"
  cp "$f" "migrations/$((20261210000000 + i))_${name}.sql"
done
ls migrations | head -4; ls migrations | wc -l            # 21 files
cat migrations/*.sql | sha256sum; cat ~/amplify-spike/ourapp/drizzle/0*.sql | sha256sum     # the two hashes must be equal
```

**You should see:** `21`, then two **identical** hash lines (the files are unchanged). Now deploy; this is the real Amplify migration step:

```sh
aws amplifygen3 deploy --env preview
```

**Docs predict:** the deployment **fails** with `MIGRATION_FAILED` at the file that holds our `CREATE ROLE` (0003: `20261210000004_integrity_triggers_purge_and_grants.sql`, the 4th file), after files 0000 to 0002 applied (each file is its own transaction: 0003 is rolled back whole, and nothing after it runs). Read what actually happened:

```sh
aws amplifygen3 deployment get --id <the deployment id the deploy printed> --env preview
aws amplifygen3 logs get --log-type build --deployment-id <the deployment id> --env preview | grep -i migrate
aws amplifygen3 migration list --env preview
```

(These three run from `~/amplify-spike/probe`; commands without `--app` read the app name from `amplify.jsonc` in the current folder.)

**You should see (record exactly):** the **file name** that failed, the **PostgreSQL error text and SQLSTATE**, the line number if given, the list of files `applied`, and that the previous deployment still serves (`curl -4 -sS -o /dev/null -w '%{http_code}\n' "$PROBE_URL/"` still `200`). **If all 21 applied, STOP and report** (the docs would be wrong about `create role`); skip steps 9.2 and 10 and run the count query in 10.4 instead.

### 9.1 Question 1: did `CREATE EXTENSION IF NOT EXISTS vector;` (file 0000, which does **not** use the documented `with schema extensions` form) work as written?

```sh
Q "select e.extname, e.extversion, n.nspname as schema from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'vector'"
Q "select count(*) as rag_embeddings_columns from information_schema.columns where table_name = 'rag_embeddings' and column_name = 'embedding'"
Q "select indexdef from pg_indexes where indexname = 'rag_embeddings_embedding_hnsw_idx'"
```

**Docs predict:** the extension is present (the schema column shows where the bare form put it: `public` or `extensions`), `rag_embeddings.embedding` exists (migration 0002, `vector(768)`), and the `hnsw` index definition prints. **If file 0000 or 0002 failed**, record the error; the scratch variant in step 10 uses the documented form.

### 9.2 The same, hands-on: distances and an `hnsw` index like ours

```sh
cat > ~/amplify-spike/vector-test.sql <<'EOF'
create table public.spike_vec (id int primary key, embedding vector(768));
insert into public.spike_vec
  select g, (select array_agg((random() + g * 0)::real)::vector(768) from generate_series(1, 768))
  from generate_series(1, 50) g;
create index spike_vec_hnsw on public.spike_vec using hnsw (embedding vector_cosine_ops);
select count(*) as rows_inserted from public.spike_vec;
select a.id, round((a.embedding <=> b.embedding)::numeric, 4) as cosine_distance
  from public.spike_vec a, public.spike_vec b where b.id = 1 order by a.embedding <=> b.embedding limit 3;
set enable_seqscan = off;
explain select id from public.spike_vec order by embedding <=> (select embedding from public.spike_vec where id = 1) limit 3;
drop table public.spike_vec;
EOF
QF ~/amplify-spike/vector-test.sql
```

**You should see:** `rows_inserted` 50, three rows with a cosine distance (the first is `0.0000`), and an `EXPLAIN` plan that mentions `Index Scan using spike_vec_hnsw`. If `set enable_seqscan` is refused, ignore that one result and say so. That answers question 1 with evidence: **yes or no** to `CREATE EXTENSION vector`, a 768-dimension column, an `hnsw` index with `vector_cosine_ops`, and the `<=>` operator, plus which schema holds the extension. (Amplify's table lists `vector` only; the version is that of Aurora PostgreSQL 17, which the docs point to a separate release-notes page for and which I did not read.)

---

## 10. Question 3 continued: does everything except the roles apply? And how would Amplify's runner and Drizzle live together?

Only if step 9 stopped at a failing file. This step uses a **scratch copy** of the migrations with two edits, so it is **not** "unchanged" and must be reported as the experiment it is: (a) the extension line uses the documented form; (b) both `app_runtime` and `auth_runtime` are replaced by `service_role`, an existing role that only requests signed with AWS credentials can use, so nothing in the scratch tables is exposed through the public data API. It shows whether our triggers, `SECURITY DEFINER` functions, indexes and policies work, apart from role-dependent grants.

### 10.1 Which file to start from

From step 9 you know the failed file's position (the 4th file is our `0003`; the Nth file is our number `N-1`). Set `START` to **our** number of the failed file (for example `0003`).

### 10.2 Build the scratch copy

```sh
mkdir -p ~/amplify-spike/variant && cd ~/amplify-spike/variant && rm -f *.sql
for f in ~/amplify-spike/ourapp/drizzle/0*.sql; do
  sed -e 's/CREATE EXTENSION IF NOT EXISTS vector;/CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA extensions CASCADE;/' \
      -e 's/\bapp_runtime\b/service_role/g' -e 's/\bauth_runtime\b/service_role/g' "$f" > "$(basename "$f")"
done
diff -r ~/amplify-spike/ourapp/drizzle . | grep -E '^[<>] ' | wc -l          # how many lines differ (record it)
diff -r ~/amplify-spike/ourapp/drizzle . | grep -E '^[<>] ' | grep -vi "role\|vector" | head    # must print nothing
```

**You should see:** a number (a few dozen lines) and **no** output from the last command (no other line changed).

### 10.3 Apply them, one transaction per file (`backend seed` runs a whole file in one transaction)

```sh
START=0003            # set from step 10.1
cd ~/amplify-spike/variant
for f in $(ls 0*.sql | awk -v s="$START" '$0 >= s'); do
  echo "== $f"
  aws amplifygen3 backend seed --file "$f" --app aireport-spike-probe --env preview || { echo "FAILED at $f"; break; }
done
```

**You should see:** `Applied ...` for each file and no `FAILED`. Record the **first failing file and its error** if any (a file whose failure is not role-related is the interesting finding). Note `backend seed` does not record these in `amplify.migrations` (they are experiment data, not migration history).

### 10.4 Compare with the real schema (the same query on both databases)

Run this on the Amplify probe database, then in the **Neon staging project's SQL Editor** (the synthetic staging database from `docs/AWS-STAGING-SETUP.md` step 5, or any database you have run `npm run db:migrate` against) and compare the numbers and the eight-character hashes:

```sql
select
 (select count(*) from pg_tables where schemaname = 'public') as tables,
 (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity) as rls_tables,
 (select count(*) from pg_policies where schemaname = 'public') as policies,
 (select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname = 'public') as triggers,
 (select left(md5(string_agg(t.tgname, ',' order by t.tgname)), 8) from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname = 'public') as trigger_hash,
 (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.prosecdef and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) as definer_functions,
 (select left(md5(string_agg(p.proname, ',' order by p.proname)), 8) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')) as function_hash;
```

On the probe, run it as `Q "<the whole statement on one line>"` (or save it to a file and use `QF`). **You should see** identical numbers and hashes on both. A difference is a finding: record which column.

### 10.5 Two behaviors that must survive

```sh
Q "truncate public.audit_log"
Q "select app_current_org() is null as no_tenant_means_null"
```

**You should see:** the first fails with `TRUNCATE is not allowed on audit_log` (the append-only trigger works, even for the owner); the second `t`. Record both.

### 10.6 Amplify's migration table and Drizzle's bookkeeping

Our tooling (`npm run db:migrate`, `scripts/db-status.mjs`) keeps its record in a `drizzle` schema (`drizzle.__drizzle_migrations`); Amplify keeps its own in `amplify.migrations` and applies **only** the `migrations/` folder.

```sh
Q "create schema drizzle"
Q "create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)"
Q "insert into drizzle.__drizzle_migrations (hash, created_at) values ('synthetic', 0)"
Q "select count(*) from drizzle.__drizzle_migrations"
Q "drop schema drizzle cascade"
( cd ~/amplify-spike/probe && aws amplifygen3 migration list --env preview )
```

**You should see:** the schema and table are created (a schema named `drizzle` is not reserved; the docs reserve `amplify`, `auth`, `extensions`, `storage`, `realtime` "and a few others"), the count `1`, and the migration list unchanged. **I did not run `drizzle-kit migrate` itself against Amplify** (it needs the repository's `node_modules`, large for CloudShell's 1 GB); that is unverified.

**How the two would coexist (options, for Sam to choose later; nothing is decided here):**

| Option | How | What it costs |
|---|---|---|
| A. Amplify is the only runner | Keep `drizzle-kit generate` to **write** the SQL (the docs say to do exactly this and then copy the SQL into `migrations/`); copy each generated file in with a timestamp name; every `deploy` applies it | `db:migrate` and `db:status` no longer describe the real database; they need replacing with `aws amplifygen3 migration list`. A new file must sort **after** every applied one, and editing an applied file fails with `checksum_mismatch`. Migrations run **before the site is built**, in the same deployment (matches our "migrate before deploy, backward compatible" rule) |
| B. Drizzle stays the runner | `drizzle-kit migrate` against the connection URI that `db token` prints, run by hand or from CI | Amplify's docs warn "change your schema through deployments, not over a direct connection" and say deployments apply only `migrations/`; the token expires in an hour; two sources of truth if anyone also uses `migrations/` |

Either way the **`CREATE ROLE`/`GRANT`/`TO app_runtime` lines have to go** (question 2), which changes migrations 0003, 0004, 0006, 0008, 0009 and later: the "unchanged" answer is no.

---

## 11. Does our Next.js app (16.4.6, `proxy.ts`, Node 24) build and run on Amplify?

A second throwaway app with **no backend** (so it does not use the second of Basic's two backends). It deploys our real `main`; the only added files are `amplify.jsonc` (written by the CLI) and `.amplifyignore`, both **never committed**.

**Check the compute allowance first.** Basic includes only 5 vCPU-hours of compute a month, and **builds count against it**; at the limit Amplify "blocks new builds" until the month resets. Open `https://console.aws.amazon.com/amplifygen3/plan/usage` (the usage page the docs name). **If more than half of the compute allowance is already used, stop here, skip this step, and tell platform-ops** (our app's build is much bigger than the probe's, and how many vCPU-hours it takes is unknown to me). Do this step **after** steps 4 to 10, never before.

```sh
cd ~/amplify-spike/ourapp
git log --oneline -1                                   # record the commit
aws amplifygen3 create --name aireport-spike-app --yes
cat amplify.jsonc                                      # expect framework Next.js detected; install npm ci; build the adapter; output .amplify
printf '.git\n' > .amplifyignore
aws amplifygen3 var set DATABASE_URL "postgresql://u:p@h/d" --env preview     # placeholder, as in our CI build (the app name comes from amplify.jsonc)
aws amplifygen3 deploy --env preview --app aireport-spike-app
```

`aws amplifygen3 create` may rewrite `amplify.jsonc` and prints what it detected. The `DATABASE_URL` above is the same **placeholder** our CI build uses (`.github/workflows/ci.yml`); nothing connects to it. **Docs predict** (Next.js page and the 16.4 note): supported version range 15.5.15 and later; `proxy.ts` works on 16.2 and later, in its own compute function with a 10 s limit; "Current versions of `create-next-app` turn on Partial Prerendering with the `cacheComponents` and `partialPrefetching` options. Your app still deploys and works" (our `next.config.ts` sets both); `headers()` rules are read at the edge, and "If a `headers()` rule uses an invalid header name or a `has` or `missing` condition that Amplify can't apply, the build fails" (our config has a catch-all and a negative-lookahead `source`, no `has`). Unknown to me: whether `output: "standalone"` (set in `next.config.ts` for our container image) is ignored or breaks the adapter, and whether `lib/env.ts` or `instrumentation.ts` need anything at build.

**You should see:** `Deployment succeeded` with a `Visit:` address. If the build fails, send the output of `aws amplifygen3 logs get --log-type build --deployment-id <id> --env preview`, run from `~/amplify-spike/ourapp` (it holds no secret), and stop. Then, on your **laptop**, with `U` set to that address (no trailing slash):

```sh
export U="https://preview-xxxx--aireport-spike-app....amplify.app"
for p in /api/live /api/health /login /api/clients; do printf '%s  ' "$p"; curl -4 -sS -o /dev/null -w 'http=%{http_code}\n' "$U$p"; done
printf '/account  '; curl -4 -sS -o /dev/null -w 'http=%{http_code} redirect=%{redirect_url}\n' "$U/account"
curl -4 -sS "$U/api/live"; echo
echo "--- headers on /login"; curl -4 -sSI "$U/login" | grep -iE '^(HTTP|content-security-policy|strict-transport-security|x-frame-options|x-content-type-options|referrer-policy|permissions-policy|cache-control)'
echo "--- sign-in POST with a wrong password for a made-up address (no database is set, so a clean error is expected, not a hang)"
curl -4 -sS -o /dev/null -w 'http=%{http_code}\n' -X POST -H 'content-type: application/json' -H "origin: $U" \
  -d '{"email":"nobody@example.com","password":"wrong-synthetic-password"}' "$U/api/auth/sign-in/email"
```

**What the real app should answer** (from `scripts/ci/smoke.mjs` and `docs/RUNBOOK.md`; the CI smoke test uses a database, this one has none): `/api/live` 200 `{"status":"ok"}`; `/api/health` **503** (no database; a 500 would be a finding); `/login` 200; `/api/clients` 401; `/account` 307 to `/login` (this proves `proxy.ts` runs); the headers on `/login` include the Content-Security-Policy, Strict-Transport-Security, `X-Frame-Options: DENY` and `Cache-Control: private, no-store` that `next.config.ts` sets; the sign-in POST answers a clean 4xx or 5xx **without** the "Cannot read private member" error of #139 (record the code; with no `AUTH_DATABASE_URL` set the app's own message names the missing variable, and that is not a platform fault). Record every status and which headers were missing. **This is the "run it in a real server" check `ORCHESTRATION.md` asks for, on this platform; it is not the signed-in smoke test**, which needs a database and an authenticator code and is not part of this spike.

**What this cannot show:** real sign-in (needs a database role we may not be able to make), report generation (60-second limit, step 6), export (not tried; the `docx` package and a 6 MB request limit are not a concern but untested).

---

## 12. Question 7: which plan do the HIPAA and BAA terms cover? (an AWS Support question)

**What is known.** The AWS HIPAA Eligible Services Reference (`aws.amazon.com/compliance/hipaa-eligible-services-reference/`, last updated **2026-12-09**, read 2026-12-10) lists "**AWS Amplify Console**" and, separately, Aurora, RDS PostgreSQL, ECS, Fargate, ECR, ELB, CloudFront, CloudWatch Logs, Systems Manager and others. It does **not** list "AWS Amplify", "Amplify Hosting" or "Amplify Gen 3". The Amplify (Gen 3) User Guide says third-party auditors assess Amplify "as part of multiple AWS compliance programs. These include SOC, PCI, FedRAMP, HIPAA, and others" and that "the compliance programs listed above apply to this backend data together with the rest of your Amplify resources", but it names no plan and no component. Nothing I could read says whether the new service **is** the "AWS Amplify Console" on the list, nor whether Basic is covered. Also read from the docs: the backend's endpoints are "internet-reachable by design and cannot currently be confined to a VPC", customer-managed encryption keys are not supported, and Basic has no point-in-time restore and no VPC connectivity. **Do not infer coverage from any of this.** Only AWS's written answer counts, and wording about a BAA goes to the healthcare-privacy lawyer (`CLAUDE.md`, Compliance posture).

**The exact question to send** (Support Center, **Create case**; choose **Account and billing**, which `docs/AWS-STAGING-SETUP.md` notes is a free kind of case, or the compliance or general-information category if the form offers one; whether your account can open a technical case is unknown to me). Paste it as written; do not add your account number or any patient or practice detail (the case is already tied to your account):

> Subject: HIPAA eligibility and BAA coverage of the new AWS Amplify (service namespace amplifygen3), by plan
>
> We are evaluating the new AWS Amplify (documented in the "AWS Amplify User Guide" as Amplify Gen 3; CLI namespace `aws amplifygen3`; console path `/amplifygen3`), which provides hosting with server-side rendering, a managed PostgreSQL backend database, managed sign-in and a data API. We expect to put electronic protected health information in it only after we have accepted the AWS Business Associate Addendum in AWS Artifact. Today we use synthetic data only.
>
> The AWS HIPAA Eligible Services Reference (last updated December 9, 2026) lists "AWS Amplify Console" and does not list "AWS Amplify" or "Amplify Gen 3" by those names. The Amplify (Gen 3) User Guide's compliance page mentions HIPAA among the programs but names no component or plan. Please answer in writing:
>
> 1. Is the service with CLI namespace `amplifygen3` (the new AWS Amplify) a HIPAA Eligible Service under the AWS BAA? Is it the same service as "AWS Amplify Console" on the eligible-services list? If it is a different service, is it planned to be listed, and when?
> 2. Which parts are covered: hosting and server-side rendering compute, the CDN, the managed PostgreSQL database and its public PostgreSQL endpoint, managed sign-in, the data API, the build service, and the logs it writes to CloudWatch Logs?
> 3. **Does coverage depend on the Amplify plan (Basic, Pro, Pro Plus)? Is the free Basic plan covered, or only specific paid plans?**
> 4. Does AWS require any configuration for ePHI (for example backup retention, a customer-managed key, a VPC or private connectivity) that the service does not currently support?
> 5. Is the Ohio (us-east-2) Region covered?
> 6. Please cite the document (eligible-services list entry, AWS Artifact agreement text, or service terms) that your answer rests on.

**Where to record the answer.** Copy the **case ID** and AWS's **reply text** (leave out your account number, the branch ARN and any address) into a message to platform-ops; the supervising agent records it in `PROGRESS.md` under **Pre-launch checklist**, next to the AWS BAA line, and as a decision row if it changes the hosting plan. The repository is public, so the reply is summarized, not pasted with identifiers. **Until AWS answers in writing, treat the new Amplify as not covered by the BAA**, whatever plan it is on. This spike's own data is synthetic, so it is unaffected.

---

## 13. Question 8: what one idle month costs on Basic, and what pauses

**Docs predict** (AWS's "Pricing and spend limits", "Capacity" and "Database" pages):

| Item | Idle month on Basic |
|---|---|
| Plan price | **$0** ("Basic plans are free") |
| Hosting compute | No standing charge; you use allowance only when a request is served or a build runs (5 vCPU-hours and 400 GB-hours a month, shared with builds). Past it, "Amplify blocks new builds, and you can't create new apps" until the allowance resets. Overage is **not available** on Basic |
| Database compute | After 5 minutes without traffic the backend sleeps and "BCU-hours are not metered while your backend is idle". 100 BCU-hours a month per backend on Basic; past that Amplify pauses the backend until you run `backend resume` |
| Database storage | Metered "whether or not your app has traffic", even while paused: up to 2 GB-months for the account, 1 GB per branch (an empty database is far below it). Overage rate on paid plans is $0.125 per GB-month; on Basic the backend is paused at the limit |
| Logs | Runtime logs and access logs go to CloudWatch Logs **in your account, outside the plan**; the free tier is 5 GB a month and runtime logs "never expire" by default |
| Pauses | **Basic: after 7 days with no use of any branch, Amplify pauses the whole backend**; it serves no request, a request does not resume it, a deployment to it stops at once; `aws amplifygen3 backend resume --app <name>` resumes it "in a few minutes". You cannot pause it yourself |
| Not on Basic | Point-in-time restore, VPC connectivity, custom environments, gradual rollout, rate limiting and firewall rules, overage |

For scale: `docs/COSTS.md` estimates the ECS staging service at about $48 to $70 a month, fixed and always on (still an estimate until Cost Explorer shows a real day).

**Verify it** (not a promise; the figures below are what to read, not what I measured):

1. In CloudShell: `aws amplifygen3 app get --app aireport-spike-probe` shows `BCU-hours this month` and `Last used` under Database usage. Record them now (after the spike) and again tomorrow.
2. Console: `https://console.aws.amazon.com/amplifygen3/plan/usage` (the page the docs name) shows each allowance and how much of it your spike used (compute includes both builds). Record the percentages.
3. **The day after**, Console, **Billing and Cost Management, Cost Explorer**, group by **Service**, last 3 days. **You should see** `$0.00`, or only cents under CloudWatch. Record the daily total and which services appear.
4. **Optional, 8 days later (do this only if you skip step 15 for the probe app):** `aws amplifygen3 app get --app aireport-spike-probe` and `curl -4 -sS -w '\nhttp=%{http_code}\n' "$PROBE_URL/api/probe/db"`. **Docs predict:** the backend shows as paused, the route fails, and `aws amplifygen3 backend resume --app aireport-spike-probe` brings it back in a few minutes (time it). Leave the 8-day wait out if you would rather delete today; I do not know whether the 7 days count the probe's own requests, so do not poke it in between.

**What pauses when idle, in plain words (docs only until step 7.5 and the optional check):** the database sleeps after 5 minutes (a few seconds to wake, no charge while asleep); the website compute has nothing to pause (it exists only while serving a request); after 7 days of **no use at all** on Basic the **whole backend is paused** and needs a manual resume.

---

## 14. The answer sheet (fill in before you delete anything)

Send this to platform-ops. Replace your own address with `MYIP`; leave out account numbers, ARNs and any token or password.

```
CLI: aws-cli version =            amplifygen3 present in CloudShell as shipped? yes/no   installed newer copy? yes/no
Plan page said:                   (Basic?)   anything asked of me? (should be no)
First deploy: ok? build duration =        adapter-nextjs version in log =

Q5  A raw=            B raw=            C raw=            D raw=            CloudShell raw=
    allHeaderNames =
    TRUSTED_PROXY_HOPS that fits =          (or: stop, code change)
Q6  20 s control: http=   total=
    90 s buffered: status line =        body =        total=        curl exit=
    90 s streamed: last tick line =       total=        curl exit=
    browser sees (text, status, seconds) =
    log: highest elapsedSeconds before cut =        'done' logged? yes/no
Q4  db route ok? =   login_role =   bypass_rls =   msConfig =   msQuery =   cold total =   warm total =
    outside (7.2): ok? =   host pattern =   db token field names =
    role session (7.4): ok? =   error if any =
Q2  login role name =   superuser =   bypassrls =   create role refused? (message) =
    set role authenticated refused? =   forced-RLS counts (no setting / tenant A) =       /
    grant to authenticated worked? =
Q3  21 files unchanged hash equal? =   first failed file =   error + SQLSTATE =   files applied before it =
    site kept serving? =
Q1  vector extension present? =   schema =   column + hnsw index present? =   step 9.2 results =
Q3b scratch variant: lines differing =   first failing file (if any) =   10.4 numbers: probe =          Neon =
    truncate audit_log message =   drizzle schema test =
App our app: build ok? =   commit =   /api/live =  /api/health =  /login =  /api/clients =  /account =  headers missing =  sign-in POST code =
Q7  case ID =      sent on (date) =       (answer pasted to platform-ops when it arrives)
Q8  BCU-hours =   usage page % =   Cost Explorer day total =   (8-day check, if done) =
Anything that surprised you / any step that did not match:
```

---

## 15. Clean up (the same day)

Everything below runs in CloudShell. **Deleting an app is permanent**: it deletes both environments and, for the probe, the database (with its backups and sign-in users). Make sure step 14 is sent first.

```sh
aws amplifygen3 app delete --app aireport-spike-app --yes
aws amplifygen3 app delete --app aireport-spike-probe --yes

aws iam delete-role-policy --role-name spike-db-only --policy-name db-connect
aws iam delete-role --role-name spike-db-only
rm -rf ~/amplify-spike

aws amplifygen3 app list                                           # should list neither app (if the command name differs, run: aws amplifygen3 help)
aws logs describe-log-groups --log-group-name-prefix /aws/amplifygen3/ --query 'logGroups[].logGroupName' --output text
aws iam list-roles --query "Roles[?contains(RoleName,'mplify')].RoleName" --output text
```

**You should see:** neither app listed; the second-to-last command may list log groups the apps left behind (runtime logs "never expire" by default and cost a little): delete each with `aws logs delete-log-group --log-group-name <name>` (these are the spike's own log groups; delete nothing else). The last command lists IAM roles Amplify created for the apps: tell platform-ops the names rather than deleting them (Amplify may have removed them with the app, and a role that is still in use must not be removed by guess). Also confirm that **Billing and Cost Management** shows no new recurring item. Keep the Support case; it is the record for question 7.

---

## What this spike does **not** settle (so nobody reads more into it than it shows)

- It does not decide hosting. The ECS staging plan stands. The real findings are the answers above; the likely headline (to be confirmed by your run) is question 2 (no non-owner login, so no row-level security and no least-privilege grants for our connection) and question 6 (60 seconds against our 270 to 300 second generation route).
- It never touches real data, a BAA, the Neon project, the inference endpoint, or any real tenant setting.
- **Supply chain (audit 15), for whoever adopts it:** the build command is `npx @aws-amplifygen3/adapter-nextjs`, resolved **at build time inside AWS, outside our lockfile**, so our `npm ci`, `npm audit signatures`, install-script allowlist and dependency-review checks would not see it. It pulls `esbuild` and `@ast-grep/napi` (the adapter's own metadata; I did not read their install scripts). The adapter can be pinned in `amplify.jsonc` (`npx @aws-amplifygen3/adapter-nextjs@<version>`); record the version your build log shows. Amplify's "connect a Git repository" option deploys on every push, which is the opposite of decision 22 ("manual runs, never an auto-deploy of `main`"); the CLI's `deploy` from CI is the alternative.
- It changes no application code and adds no dependency to this repository.

## Unverified (what I could not check)

1. **Everything that needs the AWS account:** I ran none of the steps. Every **Docs predict** line is a reading of AWS documentation, not an observation.
2. **Whether CloudShell's built-in AWS CLI includes `amplifygen3`** (needs 2.43.0 or later), its CPU architecture, and whether `dnf install postgresql17` works there (the docs give that command for Amazon Linux 2023).
3. **Whether `aws amplifygen3 db` commands work with CloudShell's console-session credentials**, and whether Docker in CloudShell interferes (setting `AWS_AMPLIFY_PSQL_BIN` should bypass it, per `db query --psql`).
4. **The exact name of the database login** (docs say `amplify_admin` in one place and "a database user dedicated to that one branch" in another).
5. **Whether `CREATE EXTENSION IF NOT EXISTS vector;` without `with schema extensions` is accepted**, and which schema it lands in. Only the documented form is documented.
6. **Whether Amplify's migration runner gives our files any privilege that `db query` does not.** The docs treat both as the same owner login; step 9 finds out.
7. **The forwarded-address behaviour** (question 5) and **what a visitor sees at the 60-second cut** (question 6): the docs are silent on both.
8. **Whether a role session or an ECS task role can mint the database token** the way an IAM user can (step 7.4 tests a role session from CloudShell only). Whether a Fargate task's address can reach `*.db.amplify.app` (it is a public TLS endpoint; no test).
9. **`output: "standalone"`, `cacheComponents`/`partialPrefetching` and our `headers()` rules on the Amplify adapter.** The docs say Partial Prerendering "still deploys and works" and that invalid `headers()` rules fail the build; neither was run.
10. **Whether the `drizzle-kit migrate` command works against an Amplify connection** (not run; step 10.6 tests only the bookkeeping schema).
11. **HIPAA and BAA coverage, by service and by plan.** The eligible-services list names "AWS Amplify Console" only. Everything is pending AWS's written answer.
12. **Costs.** All numbers come from AWS's "Pricing and spend limits" and "Quotas" pages; the actual idle month is read from Cost Explorer. I did not read the `aws.amazon.com/amplify/pricing` page (the docs refer to it for current prices); the user guide's figures were taken as printed.
13. **The version and install scripts of the packages the adapter pulls in.** The `db-js` source typings were read; its runtime code was not audited. The `@aws-amplifygen3` packages are new (version 1.0.0 to 1.1.0); no maintainer-history check was done (new-dependency rule in `ORCHESTRATION.md` applies if any of this becomes real).
14. **Console labels** (Amplify plan page, Support Center form) are written from the documentation's wording; yours may differ.

## Sources (read 2026-12-10)

- AWS Amplify User Guide (Amplify Gen 3), `docs.aws.amazon.com/amplify/latest/userguide`: Getting started, Tutorial: Deploy a Next.js app, Core concepts, Gen 3 versus Amplify Hosting, Next.js, SSR supported features (runtime, Regions, middleware), Configuration file and reference, Environment variables, Permissions for your app, Amplify backend (how it works, Database, Connect to your database, Tables and migrations, Secure your data, Extensions, PostgreSQL differences, Capacity, Server-side logic), Integrations, Connect to private resources, Security (infrastructure security, data protection, backend IAM, compliance validation), Instant rollback, Monitoring (runtime logs), Pricing and spend limits, Quotas.
- AWS CLI reference, `amplifygen3` (`db query`, `db token`, `backend seed`, `deploy`, `app create`), `ecs create-express-gateway-service` (`--task-role-arn`), and the AWS CLI change log (2.43.0 introduced `amplifygen3`; 2.43.6 is the newest read).
- AWS CloudShell User Guide: compute environment, installing the AWS CLI into the home directory, persistent storage and inactivity limits.
- AWS HIPAA Eligible Services Reference (last updated 2026-12-09).
- npm registry metadata and the `@aws-amplifygen3/db-js` 1.0.0 type declarations (connector, `pgConfig`, token refresh).
- This repository: `lib/db/index.ts`, `lib/db/auth-db.ts`, `lib/db/tenant.ts`, `lib/auth/client-ip.ts`, `lib/env.ts`, `next.config.ts`, `package.json`, `drizzle/0000` to `0020`, `docs/RUNBOOK.md`, `docs/COSTS.md`, `docs/AWS-STAGING-SETUP.md`, `CLAUDE.md`.
