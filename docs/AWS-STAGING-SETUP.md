# AWS staging setup: Sam's click-by-click guide

For PROGRESS decision 22: a public **staging** copy of the app (a container on ECS Express Mode in `us-east-2`, Ohio, the only region this AWS project uses), **synthetic data only**, deployed by hand from GitHub Actions. This guide is what only Sam can do in the AWS, Neon and GitHub consoles. It ends with the service running on a `*.on.aws` address and the deploy workflow (`deploy-staging`, PR B) able to replace the image. The order matters: the push-only image run (step 7) comes **before** the service is created (step 8), and it needs PR B merged first.

**How to use it.** Do the steps in order. Each step ends with **You should see**; if you do not see it, stop there and tell platform-ops what you did see (the error text is fine to share, a secret never is). Nothing here is a hurry: every step can wait a day.

**Rules for this guide (they come from `CLAUDE.md`, they are not optional):**
- **Never type a secret or a password into chat, a pull request, an issue, or a file in this repository.** You type values into the AWS and Neon consoles, or into your own terminal with the hidden-input form in "How to paste commands" below (the characters are not shown and not saved in shell history), or you let a command generate them (step 5.7) so no human ever types or copies them.
- **Never use the AWS root account again after step 1.** Root keeps its MFA and stays locked away. Create no access keys for root.
- **Never put the Neon owner connection string (`DATABASE_URL_UNPOOLED`) in AWS or GitHub.** It lives on your laptop only, for migrations and `bootstrap-owner`.
- **Synthetic data only.** Staging is not covered by any BAA. No real client, no real practice, no real name goes in.
- **Region: Ohio (`us-east-2`) only.** Your project is locked to it. Do not switch the console to another region: the console says other regions need "advanced features", which cannot be undone (see the note at the top of step 1). Every AWS command below is for Ohio.
- **AWS commands run in AWS CloudShell** (the terminal icon in the console's top bar, with the region set to **US East (Ohio)**), not on your laptop, so no access key or profile ever exists on your laptop. The Neon and `npm` commands in step 5 still run in your own terminal on your laptop, because the repository is there.

**What is verified and what is not.** I (platform-ops) have no AWS access and **ran none of the AWS or Neon steps**. The role-creation commands, the `create`, `update` and `delete` options and the Express defaults below were read from AWS's own documentation on 2026-12-03 (links in "Sources" at the end). Console click paths are written from how the console is normally laid out and **may differ on your screen**: when a label differs, trust the screen and keep the intent. The full list of what is unverified is at the end. The one thing I did run: a value set in your shell beats the same name in `.env.local` when you run `npm run db:migrate` (checked with Node 24 on 2026-12-03), which step 5 relies on.

---

## 0. Before you start

You need: this repository checked out on your laptop (for step 5 only), Node 24, a phone with an authenticator app, and a password manager. **You do not install the AWS CLI**: CloudShell has it ready (its user guide lists the AWS CLI among its pre-installed software; I did not see your screen).

Pick the names once and keep them (the guide uses these everywhere):

| Thing | Name |
|---|---|
| Region | `us-east-2` (Ohio) |
| Where AWS commands run | AWS CloudShell, region US East (Ohio), signed in as your IAM admin user |
| IAM admin user | `aireport-admin` |
| ECR repository | `aireport-staging` |
| Express service | `aireport-staging` |
| GitHub repository | `samtejeda/ai-report-generator` |
| GitHub environment | `staging` |
| SSM parameter prefix | `/aireport/staging/` |
| Neon project | `aireport-staging` |

### How to paste commands (read this once)

- **Your laptop shell is zsh and CloudShell is bash.** The blocks below work in both, because they use `printf 'prompt: '; read -rs NAME` and **not** `read -p`. In zsh `read -p` means something else entirely: it fails with `no coprocess` and leaves the variable **empty**, and the command after it then runs with nothing.
- **A `read` line pasted together with the lines after it swallows them.** The shell hands `read` the next pasted line as the answer, so the real value is never asked for and the rest of the block runs wrong (with zsh we saw `read` take the next line `X=2` as the value and leave `X` empty). So every block that holds a `read` is **one parenthesized block**, `( ... )`: paste **only that block**, wait for its prompt, type or paste the value, press Enter, and only then paste the next thing. Never paste a `read` block and the command after it together.
- **A single value that is not a secret** (a host name, a tag): put it on one line in single quotes, `NAME='value'`, and nothing after it on that line. Quotes keep `?`, `&` and `$` in it from being read by the shell. Do not use this for a password or a URL that holds one (it would be saved in history).
- **CloudShell closes when idle** (AWS: 20 to 30 minutes of inactivity). A closed CloudShell **forgets every variable and every running block**; only the files in your home folder stay. Do each CloudShell block from start to finish in one sitting, in one tab, and expect to repeat the three `export` lines of step 1.3 in a new session.

### If a step says the service is blocked (your plan)

You said the account may be on the AWS Free plan or may already be paid, and that you found no upgrade button. **Assume nothing.** If any command or console page answers that the service, feature or action is not available, not allowed, or needs a paid plan or a subscription:

1. **Stop.** Do not try to work around it (a different region, which is exactly the irreversible "advanced features" switch; a different service; a second account).
2. Copy the error text (it holds no secret; check that no key or account number you want private is in it) and tell platform-ops which step it was.
3. To find out how to upgrade: open the AWS console, search **Billing and Cost Management**, and look for **Account plan** (or **Free tier** and then a banner about the plan). I cannot confirm which label your account shows. If there is nothing, open **Support Center, Create case, Account and billing** and ask: "Which plan is this account on, and how do I upgrade to a paid plan so ECS, load balancers and ECR are available?" A billing case is free.
4. Keep your $75 budget alert and spend limit whatever you decide. Tell platform-ops what you decide, because decision 22 and `docs/COSTS.md` assume a paid-style bill of about $48 to $70 a month for staging (**fixed, always on, unverified until Cost Explorer shows a real day**).

---

## 1. An admin login, so root is never used again

> **Read this before you click anything in this step.** Your console says that using **other regions** needs **"advanced features"**, and (as you described it to me; I have not seen the screen and cannot quote it) that turning them on is **irreversible, deletes your spend limit, and turns the account into a multi-account organization**. **Do not click that.** This whole guide is written for Ohio (`us-east-2`) so you never need it. The same rule applies to anything labeled **Enable**, **Upgrade**, **Get started** or **Create organization** next to **IAM Identity Center** or **AWS Organizations**: this step does not use either. If any screen in this guide asks you to turn on an organization feature, **stop and tell platform-ops**. Read the wording of any confirmation box yourself; if it mentions your spend limit, an organization or "cannot be undone", the answer is Cancel.

**Choice (changed 2026-12-03): an IAM admin user with MFA, console only, not Identity Center.** Why: IAM Identity Center may create an AWS Organization behind the scenes and so may trigger the irreversible activation above (I could not verify that, and the downside cannot be undone); an IAM user needs neither. What it costs: nothing. The usual downside of an IAM user is a long-lived access key on your laptop; **you will create none**, because every command runs in CloudShell with the credentials of your console sign-in. (Identity Center stays a possible later move when a second person at Vista needs access and your account is ready for an organization; that is a separate decision, not part of this guide.)

### 1.1 Create the admin user (as root, for the last time)

1. Sign in as **root**. Top right region selector: choose **US East (Ohio) us-east-2** and keep it for the rest of this guide.
2. Search **IAM**, left menu **Users**, **Create user**.
3. User name `aireport-admin`. Tick **Provide user access to the AWS Management Console**. If it asks which kind of user, choose **I want to create an IAM user** (not Identity Center, even if the screen recommends it). Choose **Custom password**, type a long password from your password manager (typing it into the console is fine; never into chat), and **untick** "Users must create a new password at next sign-in". Next.
4. **Set permissions**: **Attach policies directly**, search `AdministratorAccess`, tick it (the AWS managed one). Next, **Create user**.
5. **You should see:** the user in the list. On the success screen copy the **Console sign-in URL** (`https://<12 digits>.signin.aws.amazon.com/console`) into your password manager. **Do not create an access key** for this user, now or later: skip any "Create access key" button.

### 1.2 Turn on MFA for that user (before anything else)

1. Sign out of root. Open the sign-in URL from 1.1 in a private window, choose **IAM user**, and sign in as `aireport-admin`.
2. Top right account name, **Security credentials**, **Multi-factor authentication (MFA)**, **Assign MFA device**. Name `aireport-admin-phone`, **Authenticator app**, scan the QR code, enter two consecutive codes. **Add MFA**.
3. Sign out and sign in again.
4. **You should see:** after the password, a prompt for the six-digit code, then the console with **Ohio** in the region selector and the account name `aireport-admin @ <account>` top right. In **Security credentials** the MFA device is listed and **Access keys** is empty.

### 1.3 Open CloudShell and set it up

1. In the console top bar click the **CloudShell** icon (a `>_` terminal) while the region is **US East (Ohio)**. The first start takes a minute.
2. Run these once per CloudShell session (a new session or a new tab forgets them):

```sh
export AWS_REGION=us-east-2 AWS_DEFAULT_REGION=us-east-2
export ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
echo "$ACCOUNT_ID"                                  # 12 digits; not a secret, but keep it out of the repository
aws sts get-caller-identity --query Arn --output text
aws configure list | grep -i region                  # region  us-east-2
```

3. **You should see:** 12 digits, then an Arn ending `:user/aireport-admin`, then `us-east-2` on the region line. If the Arn ends with `:root`, you signed in as root: sign out and use the IAM user. CloudShell keeps files in your home folder (1 GB per region, per its user guide), which is where step 3.3 and step 8.2 write their small JSON files; **never paste a secret into CloudShell**.

### 1.4 Lock root away

1. Sign in once more as root only to check, then never again: top right account name, **Security credentials**. **You should see:** **Access keys: none**, and an **MFA device** listed. If an access key exists, **delete** it.
2. Keep the root password and MFA in the password manager. Do not sign in as root for any step below.

---

## 2. The ECR repository (and the first test of whether your plan allows what we need)

**Run in CloudShell** (Ohio; if it is a new session, repeat the three `export` lines from 1.3 first). Create the repository. **This is the first real test:** if it is refused, read "If a step says the service is blocked" above before going on.

```sh
aws ecr create-repository \
  --repository-name aireport-staging \
  --image-tag-mutability IMMUTABLE \
  --image-scanning-configuration scanOnPush=true \
  --encryption-configuration encryptionType=AES256
```

- **IMMUTABLE** tags: the deploy workflow tags every image with its git SHA, and a tag can never be moved to different content.
- **scanOnPush**: ECR's basic scan runs on every push; the deploy workflow (PR B) will wait for it.

Keep storage small (an image is about 100 MB; this keeps the last 10):

```sh
aws ecr put-lifecycle-policy --repository-name aireport-staging --lifecycle-policy-text \
'{"rules":[{"rulePriority":1,"description":"keep the last 10 images","selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":10},"action":{"type":"expire"}}]}'
```

**You should see:** the first command prints JSON with `"repositoryUri": "<ACCOUNT_ID>.dkr.ecr.us-east-2.amazonaws.com/aireport-staging"`, `"imageTagMutability": "IMMUTABLE"` and `"scanOnPush": true`. The second prints the policy back. Console check: **ECR, Private repositories** lists `aireport-staging`. Write the URI down (not secret).

---

## 3. GitHub OIDC provider and the deploy role (this repository, the `staging` environment only)

GitHub Actions will prove who it is to AWS with a short-lived token. There is **no AWS access key anywhere in GitHub**. **Run every command in this step in CloudShell** (Ohio; repeat the `export` lines from 1.3 if the session is new). IAM roles and the OIDC provider are account-wide, not per region, but the ARNs in the policy below name Ohio.

### 3.1 The identity provider (once per account)

```sh
aws iam create-open-id-connect-provider \
  --url https://token.actions.githubusercontent.com \
  --client-id-list sts.amazonaws.com
```

**You should see:** JSON with `OpenIDConnectProviderArn` ending `oidc-provider/token.actions.githubusercontent.com`. (Console: **IAM, Identity providers**. If the command insists on a `--thumbprint-list`, stop and tell platform-ops: I believe AWS no longer checks it for GitHub's provider, but I could not confirm that for your CLI version, and I will not give you a value from memory for a trust setting.)

### 3.2 The two roles the Express service itself needs

Express Mode needs a **task execution role** (pulls the image, reads the SSM parameters, writes logs) and an **infrastructure role** (builds the load balancer and scaling for you). These commands are the ones in AWS's own Express Mode guide; the only addition is the inline policy that lets the execution role read **only** our parameters.

```sh
aws iam create-role --role-name ecsTaskExecutionRole --assume-role-policy-document '{
  "Version":"2012-10-17",
  "Statement":[{"Effect":"Allow","Principal":{"Service":"ecs-tasks.amazonaws.com"},"Action":"sts:AssumeRole"}]
}'

aws iam create-role --role-name ecsInfrastructureRoleForExpressServices --assume-role-policy-document '{
  "Version":"2012-10-17",
  "Statement":[{"Sid":"AllowAccessInfrastructureForECSExpressServices","Effect":"Allow","Principal":{"Service":"ecs.amazonaws.com"},"Action":"sts:AssumeRole"}]
}'

aws iam attach-role-policy --role-name ecsTaskExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy

aws iam attach-role-policy --role-name ecsInfrastructureRoleForExpressServices \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSInfrastructureRoleforExpressGatewayServices

aws iam put-role-policy --role-name ecsTaskExecutionRole --policy-name read-staging-parameters --policy-document "{
  \"Version\":\"2012-10-17\",
  \"Statement\":[{\"Sid\":\"ReadOnlyTheStagingParameters\",\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameters\",
    \"Resource\":\"arn:aws:ssm:us-east-2:${ACCOUNT_ID}:parameter/aireport/staging/*\"}]
}"
```

**You should see:** each `create-role` prints a JSON `Role` block; the `attach` and `put` commands print nothing (that is success). Console check: **IAM, Roles** lists both roles. (If a SecureString parameter is later refused with a decrypt error, the cause is a customer-managed KMS key; we use the default key, so it should not happen. Tell platform-ops if it does.)

### 3.3 The deploy role GitHub will assume

The trust policy is the whole security of this step: it names this repository **and** the `staging` environment, so a workflow on another branch, another repository or another environment cannot get the role.

**Which subject GitHub sends: the ID-based one.** This repository uses GitHub's immutable, ID-based OIDC subject (`use_immutable_subject` is `true`), so the token's `sub` is `repo:<owner>@<owner id>/<repo>@<repo id>:environment:staging`, **not** the name form `repo:<owner>/<repo>:environment:staging`. A trust policy written with the name form never matches, and the first deploy fails at "Configure AWS credentials" with `Not authorized to perform sts:AssumeRoleWithWebIdentity` (the same message as for a wrong role ARN, a wrong `aud`, or a run that is not in the `staging` environment; if the ARN and the environment are right, the subject is the next thing to compare). The IDs are numbers, they are public, and they are not secrets, but they are not written in this repository: you read them yourself.

**Read the two IDs on your laptop** (the repository is public, so no sign-in is needed for the first command; the second needs `gh` signed in as a repository admin and is the exact value GitHub will send, use it to double-check):

```sh
curl -s https://api.github.com/repos/samtejeda/ai-report-generator | python3 -c 'import json,sys; r=json.load(sys.stdin); print("OWNER_ID="+str(r["owner"]["id"])); print("REPO_ID="+str(r["id"]))'
# or, with gh:  gh api repos/samtejeda/ai-report-generator --jq '.owner.id, .id'
gh api repos/samtejeda/ai-report-generator/actions/oidc/customization/sub --jq '.use_immutable_subject, .sub_claim_prefix'
#   prints  true  and  repo:samtejeda@<owner id>/ai-report-generator@<repo id>
```

**You should see:** two numbers, and `true` with a prefix that has those same two numbers in it. Then, in **CloudShell** (not on your laptop), set them once per session next to the `export` lines of step 1.3, typing the numbers you just read (placeholders below, never the real numbers in a file in this repository):

```sh
export OWNER_ID=<the owner id you read>  REPO_ID=<the repository id you read>
```

```sh
mkdir -p ~/aireport-aws && cd ~/aireport-aws     # in CloudShell, never inside the repository

cat > trust-staging.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:samtejeda@${OWNER_ID}/ai-report-generator@${REPO_ID}:environment:staging"
      }
    }
  }]
}
EOF

aws iam create-role --role-name aireport-staging-deploy \
  --assume-role-policy-document file://trust-staging.json \
  --max-session-duration 3600 \
  --description "GitHub Actions deploy to staging: this repo, environment staging only"
```

**If the role already exists with the name-form subject** (the first push-only run on 2026-12-14 hit exactly this), correct only the trust policy; the permissions below are untouched:

```sh
aws iam update-assume-role-policy --role-name aireport-staging-deploy --policy-document file://trust-staging.json
```

Now its permissions. **Least privilege, written from the action names in AWS's documentation, not yet run.** It can push to one repository, read and update one service, pass the two roles, and read what the deploy check needs. It **cannot** read the SSM parameters, create roles, touch other services, or see the database.

```sh
cat > deploy-policy.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "EcrLogin", "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
    { "Sid": "EcrOneRepository", "Effect": "Allow",
      "Action": [ "ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart",
                  "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer",
                  "ecr:DescribeImages", "ecr:DescribeImageScanFindings" ],
      "Resource": "arn:aws:ecr:us-east-2:${ACCOUNT_ID}:repository/aireport-staging" },
    { "Sid": "EcsOneService", "Effect": "Allow",
      "Action": [ "ecs:UpdateExpressGatewayService", "ecs:DescribeExpressGatewayService", "ecs:DescribeServices" ],
      "Resource": "arn:aws:ecs:us-east-2:${ACCOUNT_ID}:service/default/aireport-staging*" },
    { "Sid": "EcsTaskDefinitions", "Effect": "Allow",
      "Action": [ "ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition" ], "Resource": "*" },
    { "Sid": "PassOnlyTheTwoEcsRoles", "Effect": "Allow", "Action": "iam:PassRole",
      "Resource": [ "arn:aws:iam::${ACCOUNT_ID}:role/ecsTaskExecutionRole",
                    "arn:aws:iam::${ACCOUNT_ID}:role/ecsInfrastructureRoleForExpressServices" ],
      "Condition": { "StringEquals": { "iam:PassedToService": [ "ecs.amazonaws.com", "ecs-tasks.amazonaws.com" ] } } },
    { "Sid": "ReadForTheDeployCheck", "Effect": "Allow",
      "Action": [ "ecs:ListTasks", "ecs:DescribeTasks", "elasticloadbalancing:DescribeLoadBalancers",
                  "elasticloadbalancing:DescribeTargetGroups", "elasticloadbalancing:DescribeTargetHealth",
                  "elasticloadbalancing:DescribeListeners", "cloudwatch:DescribeAlarms",
                  "application-autoscaling:DescribeScalableTargets", "application-autoscaling:DescribeScalingPolicies" ],
      "Resource": "*" }
  ]
}
EOF

aws iam put-role-policy --role-name aireport-staging-deploy --policy-name deploy-staging --policy-document file://deploy-policy.json
aws iam get-role --role-name aireport-staging-deploy --query 'Role.[RoleName,Arn]' --output text
```

**You should see:** the last command prints `aireport-staging-deploy` and an ARN `arn:aws:iam::<ACCOUNT_ID>:role/aireport-staging-deploy`. Write that ARN down for step 6 (not secret). Console check: **IAM, Roles, aireport-staging-deploy, Trust relationships** shows the line `repo:samtejeda@<owner id>/ai-report-generator@<repo id>:environment:staging` (with your two numbers), and **Permissions** shows one inline policy `deploy-staging`.

**If the first deploy (PR B) fails with `AccessDenied`**, the error names the missing action. Send it to platform-ops; it is added by name to the one statement it belongs to. **Never** widen anything to `"Action": "*"` or `"Resource": "*"` to make it pass. The `ReadForTheDeployCheck` group is my best guess of what monitoring a deploy reads and is the part most likely to need one correction.

---

## 4. SSM Parameter Store: the runtime variables (names only; you type the values)

The container reads these at start, through the execution role from 3.2. **Only these four go in SSM.** The other three runtime settings are not secret and go in the service definition in step 7 (`INFERENCE_MODE=stub`, `EMAIL_TRANSPORT=disabled`, `TRUSTED_PROXY_HOPS=1`).

| Parameter name | Type | What it is | When you create it |
|---|---|---|---|
| `/aireport/staging/BETTER_AUTH_SECRET` | SecureString | 32+ random characters that sign session cookies; **a new value, not the dev one** | now (4.1) |
| `/aireport/staging/BETTER_AUTH_URL` | SecureString | the public origin, `https://<service address>`; unknown until step 8, so a placeholder now | now (4.2), real value in step 8.4 |
| `/aireport/staging/DATABASE_URL` | SecureString | Neon **pooled** URL, login role `app_login_staging` | at the end of step 5 (5.7) |
| `/aireport/staging/AUTH_DATABASE_URL` | SecureString | Neon **pooled** URL, login role `auth_login_staging` | at the end of step 5 (5.7) |

**Not stored anywhere in AWS or GitHub:** `DATABASE_URL_UNPOOLED` (the Neon owner credential).

### 4.1 `BETTER_AUTH_SECRET`

1. In your **laptop** terminal, put a fresh random value on your clipboard without showing it: `openssl rand -base64 32 | pbcopy`
2. AWS console (signed in as `aireport-admin`, region **US East (Ohio)**): search **Systems Manager**, left menu **Parameter Store**, **Create parameter**.
3. **Name** `/aireport/staging/BETTER_AUTH_SECRET`. **Tier** Standard. **Type** **SecureString**. **KMS key source** *My current account*, key `alias/aws/ssm` (the default). **Value**: paste (⌘V). **Create parameter**.
4. Empty the clipboard: `pbcopy < /dev/null`.

### 4.2 `BETTER_AUTH_URL` (placeholder)

Same screen: name `/aireport/staging/BETTER_AUTH_URL`, SecureString, value `https://placeholder.invalid`. Step 8.4 replaces it with the real address.

**You should see:** **Parameter Store, My parameters** lists the parameter(s) with type **SecureString** and a version of 1. Do **not** click "Show decrypted value" on a screen others can see. CLI check (names only, no values): `aws ssm describe-parameters --parameter-filters "Key=Path,Values=/aireport/staging" --query 'Parameters[].[Name,Type]' --output text`.

---

## 5. The Neon staging project (Free plan): migrate, the two login roles, the first owner

A **new, separate** Neon project, never a branch of dev. Neon's Free plan has no spending alerts and is not covered by a BAA; fine for synthetic data.

### 5.1 Create the project

1. Neon console, **New project**. Name `aireport-staging`, **Postgres 18** (the dev project is on 18), region **AWS US East 2 (Ohio)** (`aws-us-east-2`, the same region as the app, so the app and its database sit together).
2. **You should see:** the project dashboard with a default branch `main`, a database `neondb`, and a role `neondb_owner`. **Do not copy any connection string into chat or a file.**

### 5.2 Get the two host names (not the passwords yet) and check the pooled one

**Copy each host from the Neon dialog. Never type or build a host from the region.** On the dashboard click **Connect**; the host is shown with **Connection pooling** switched **off** (direct, for the owner) and with it switched **on** (pooled, for the app). A real host carries a cluster segment between the endpoint and the region: ours looks like `ep-<name>-pooler.c-8.us-east-2.aws.neon.tech`, **not** `ep-<name>-pooler.us-east-2.aws.neon.tech`. Do not type the region-only form on this project: it is the mistake this step is here to prevent (on staging, 2026-12, the app got `28P01` "password authentication failed" for **every** role, even a brand-new throwaway one, because the host was wrong, not the password). Note the endpoint name `ep-<name>` (not a secret; `npm run db:status` prints it so you can confirm which database you are touching).

**Check the pooled host now, from your laptop, with the app's own driver** (the repository's `@neondatabase/serverless`, the same package and WebSocket path the app uses; **not `psql`**: a `psql` run in CloudShell could not be used to test Neon logins (observed on staging, cause not established), so a failure there proves nothing). In **Connect**, switch **Connection pooling on**, role `neondb_owner`, and copy the whole connection string. Then, in the repository folder, paste this **one block** and, at the prompt, paste the string (nothing is shown):

```sh
cd ~/path/to/ai-report-generator
( printf 'staging OWNER url, POOLING ON, copied from Connect: '; read -rs URL_UNDER_TEST; echo
  export URL_UNDER_TEST
  node --input-type=module <<'EOF'
import { Pool } from "@neondatabase/serverless";
const pool = new Pool({ connectionString: process.env.URL_UNDER_TEST });
pool.on("error", () => {}); // without a listener a failed connect throws and prints the connection settings, password included
try {
  const r = await pool.query("select current_user as role");
  console.log("OK, connected as", r.rows[0].role);
} catch (e) {
  console.log("FAILED, SQLSTATE", /^[0-9A-Z]{5}$/.test(String(e?.code)) ? e.code : "unknown");
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
EOF
)
```

**You should see:** `OK, connected as neondb_owner`. It prints a SQLSTATE code only, never the message, the host or the password. **If you see `FAILED, SQLSTATE 28P01`** the pooled **host** is the first suspect (every role fails the same way, including the owner you just copied from the dialog): compare the host character by character with the Connect dialog, then check that you switched pooling **on**. Do not go on until this prints `OK`.

### 5.3 Run the migrations on staging, from your laptop

The command asks for the **owner** URL without echoing it, uses it for these commands only (the parentheses keep it out of your shell afterwards), and **a value in the shell beats `.env.local`**, so the dev database in `.env.local` is not touched. Copy the owner URL from **Connect** with pooling off, role `neondb_owner` (paste only the one block, as in "How to paste commands").

```sh
cd ~/path/to/ai-report-generator
( printf 'staging OWNER url (direct host, neondb_owner): '; read -rs DATABASE_URL_UNPOOLED; echo
  export DATABASE_URL_UNPOOLED
  npm run db:status        # first line MISSING: this is a new empty database. CHECK the printed endpoint name is the staging one (ep-<name> from 5.2), NOT dev.
  npm run db:migrate
  npm run db:status        # first line OK
)
```

**You should see:** the first `db:status` says `MISSING` and names the staging endpoint; after `db:migrate` the second says `OK`. If the endpoint name is the **dev** one, **stop**: nothing was migrated yet by that line, and you should not run the next one. If `db:status` says `BLOCKED` or `DRIFT`, stop and tell platform-ops.

### 5.4 Create the two login roles (SQL, never the Neon Roles page)

The app connects as a login role that belongs to a least-privilege group role the migrations created (`docs/RUNBOOK.md`: "Database roles and the app login", "Authentication role and login"). **Roles made on Neon's Roles page are `neon_superuser` members and would bypass the grants; make them with SQL.** Here the roles are created **without a password**; step 5.7 sets the passwords from a command, so nobody types or retypes one.

1. Neon console, **SQL Editor** (connected to `neondb` on the staging project). Run (an "already exists" error means you did this before: go on):

```sql
CREATE ROLE app_login_staging  LOGIN IN ROLE app_runtime;
CREATE ROLE auth_login_staging LOGIN IN ROLE auth_runtime;
```

2. Check (this prints no password):

```sql
select rolname,
       pg_has_role(rolname, 'neon_superuser', 'member') as is_superuser_member,
       pg_has_role(rolname, 'app_runtime', 'member')    as app_runtime,
       pg_has_role(rolname, 'auth_runtime', 'member')   as auth_runtime
from pg_roles where rolname in ('app_login_staging','auth_login_staging') order by rolname;
```

**You should see:** two rows; `is_superuser_member` is **false** on both; `app_login_staging` is true under `app_runtime` and false under `auth_runtime`; `auth_login_staging` the reverse. If either `is_superuser_member` is true, **stop** and tell platform-ops. The roles cannot sign in yet (no password): that is step 5.7.

### 5.5 The first owner (a synthetic practice)

Staging has no sign-up; the practice and its first owner come from `scripts/bootstrap-owner.mjs`. Use an email you control (it is stored in the staging database; staging holds synthetic data only, so a throwaway alias such as `you+aireport-staging@your-domain` is better than your main address) and a practice name that is obviously fake.

```sh
( printf 'staging OWNER url (direct host, neondb_owner): '; read -rs DATABASE_URL_UNPOOLED; echo
  export DATABASE_URL_UNPOOLED
  node scripts/bootstrap-owner.mjs --org "Staging practice (synthetic)" --email "<your alias>" --name "Staging Owner"            # dry run
)
```

Read the host it prints: it must be the **staging** endpoint. Then repeat the same block with `--apply` added at the end of the `node` line.

**You should see:** the dry run lists what it would create and refuses nothing; with `--apply` it prints a **one-time password once**. Put it in your password manager now; it is not shown again. (The first sign-in sends you to set up an authenticator app, and you then change the password on `/account`; the one-time password is a recovery of last resort.)

Optional but useful so staging shows the report screens: run the same block with `node scripts/seed-report-template.mjs --org "Staging practice (synthetic)"` first as a dry run and then with `--apply`. It creates the six-section layout and a **placeholder** methodology prompt with no methodology text.

### 5.6 What staging does not have, on purpose

The practice's `inference_endpoint` is **unset**, so "Generate" answers `409 inference_not_configured` and nothing is sent anywhere. Do not set one; how staging reaches a model is still undecided (PROGRESS, tunnel plan; Tailscale is an option under evaluation).

### 5.7 Set the two passwords, test the two URLs, store them in SSM (one CloudShell block)

This is the last bit of step 4, and the one place where passwords and URLs exist. Everything happens in **one CloudShell tab, in one sitting**: the passwords are generated in the shell, set in Neon from a line the shell prints, tested with the app's driver, and stored with `aws ssm put-parameter --overwrite`. Nobody types a password or a URL, and nothing goes through the clipboard except the printed SQL lines and the host. **CloudShell closes when idle** (20 to 30 minutes) and then forgets the passwords it generated: if that happens, start this step again from 5.7.1 (the block generates new passwords and sets them over the old ones; it is safe to repeat).

**5.7.1 Once: the check script (no secret in it).** The driver is installed from the npm registry at exactly the version in this repository's `package-lock.json` (1.2.2: no dependencies, no install script), with scripts off:

```sh
mkdir -p ~/aireport-aws/neon-test && cd ~/aireport-aws/neon-test
npm init -y > /dev/null
npm install --ignore-scripts --no-audit --no-fund --save-exact @neondatabase/serverless@1.2.2
node -e 'console.log("node", process.version, "| WebSocket:", typeof WebSocket)'
```

**You should see:** `WebSocket: function` (Node 22 or newer; it is the built-in WebSocket the app also relies on). If it says `undefined`, this CloudShell's Node is too old to run the check: use the laptop check of 5.2 for the host and rely on step 8.3 for the rest, and tell platform-ops. Then create the script:

```sh
cat > ~/aireport-aws/neon-test/check.mjs <<'EOF'
import { Pool } from "@neondatabase/serverless";
const pool = new Pool({ connectionString: process.env.URL_UNDER_TEST });
pool.on("error", () => {}); // without a listener a failed connect throws and prints the connection settings, password included
try {
  const r = await pool.query("select current_user as role");
  console.log("OK, connected as", r.rows[0].role);
} catch (e) {
  console.log("FAILED, SQLSTATE", /^[0-9A-Z]{5}$/.test(String(e?.code)) ? e.code : "unknown");
  process.exitCode = 1;
} finally {
  await pool.end().catch(() => {});
}
EOF
```

**5.7.2 The block.** Open the Neon **SQL Editor** in another browser tab first. Paste this **one block** into CloudShell (the `export` lines of step 1.3 must be set in this session) and follow its prompts:

```sh
(
  set -u
  APP_PW="$(openssl rand -hex 24)"; AUTH_PW="$(openssl rand -hex 24)"
  echo "1) In the Neon SQL Editor (staging project, database neondb) run these two lines, then come back:"
  echo
  echo "ALTER ROLE app_login_staging  PASSWORD '${APP_PW}';"
  echo "ALTER ROLE auth_login_staging PASSWORD '${AUTH_PW}';"
  echo
  printf '2) Press Enter when Neon says both ran: '; read -r _
  printf '3) The POOLED host, copied from the Neon Connect dialog with pooling ON (the host only, nothing else): '; read -r HOST
  case "$HOST" in
    ep-*-pooler.*.aws.neon.tech) ;;
    *) echo "STOP: that is not a pooled Neon host (ep-...-pooler....aws.neon.tech). Copy it from the Connect dialog."; exit 1 ;;
  esac
  case "$HOST" in *.c-[0-9]*.*) ;; *) echo "NOTE: this host has no cluster segment (like c-8). Real hosts here have one: compare with the dialog before you go on." ;; esac
  APP_URL="postgresql://app_login_staging:${APP_PW}@${HOST}/neondb?sslmode=require"
  AUTH_URL="postgresql://auth_login_staging:${AUTH_PW}@${HOST}/neondb?sslmode=require"
  cd ~/aireport-aws/neon-test
  echo "4) Testing both logins with the app's driver:"
  URL_UNDER_TEST="$APP_URL"  node check.mjs || { echo "STOP: the app login failed; nothing was stored."; exit 1; }
  URL_UNDER_TEST="$AUTH_URL" node check.mjs || { echo "STOP: the auth login failed; nothing was stored."; exit 1; }
  put() { f="$(mktemp)"; printf '%s' "$2" > "$f"; aws ssm put-parameter --name "$1" --type SecureString --overwrite --value "file://$f" --query Version --output text; rm -f "$f"; }
  echo "5) Storing in SSM (the number is the parameter version):"
  put /aireport/staging/DATABASE_URL "$APP_URL"
  put /aireport/staging/AUTH_DATABASE_URL "$AUTH_URL"
  echo
  echo "6) NOW save these two passwords in your password manager (entry: staging login roles). They are shown above, in the two ALTER lines, and nowhere else:"
  echo "   app_login_staging and auth_login_staging"
)
```

**You should see:** `OK, connected as app_login_staging`, then `OK, connected as auth_login_staging`, then two version numbers (1 on a first run, higher on a repeat). **If a test says `FAILED, SQLSTATE 28P01`** nothing is stored. The same code for **both** roles means the **host** is wrong (compare it with the Connect dialog; pooling must be on); for one role only, the `ALTER ROLE` line for that role did not run in Neon. `FAILED, SQLSTATE unknown` is something else (the host is not reachable, or the block ran in a Node that cannot open a WebSocket): tell platform-ops. Do not use `psql` from CloudShell to test: it could not be used to test Neon logins on staging (cause not established), and its failure proves nothing.

**5.7.3 Check what is stored (names, versions and types only, never values):**

```sh
aws ssm get-parameters --names /aireport/staging/DATABASE_URL /aireport/staging/AUTH_DATABASE_URL /aireport/staging/BETTER_AUTH_SECRET /aireport/staging/BETTER_AUTH_URL --query 'Parameters[].[Name,Type,Version]' --output text
```

**You should see:** four lines, each `SecureString`. A running service reads the new values only when its task starts: restart it as in 8.4 (`stop-task`). Neither password is in any file or message; they are in your password manager and in Neon.

---

## 6. The GitHub `staging` environment

Settings you click in the GitHub repository (**Settings, Environments**). I cannot and will not change repository settings; this is yours.

1. **New environment**, name exactly `staging`, **Configure environment**.
2. **Required reviewers**: add yourself. **Leave "Prevent self-review" off** (you are the only reviewer; with it on you could never deploy). Save protection rules.
3. **Deployment branches and tags**, choose **Selected branches and tags**, add `main`. Only a workflow run from `main` can use this environment, and the AWS trust policy only accepts this environment, so only `main` can deploy.
4. **Environment variables** (not secrets; none of these is secret; PR B reads them and may rename them, in which case platform-ops tells you before it matters):

| Variable | Value |
|---|---|
| `AWS_REGION` | `us-east-2` |
| `AWS_DEPLOY_ROLE_ARN` | the ARN from 3.3 |
| `ECR_REPOSITORY` | `aireport-staging` |
| `ECS_SERVICE_ARN` | filled in after step 8.2 |

5. **Environment secrets: add none.** There is no AWS key, no database URL and no Neon key in the `staging` environment. (The CI Neon secrets stay repository-level, for CI only.)

**You should see:** the environment page listing `staging` with a required reviewer, `Deployment branches: main`, and four variables (the last one empty until step 8.2).

---

## 7. The first image: the push-only run (CI builds it, not your laptop)

The Express service needs an image to exist before it can be created, and the deploy workflow cannot update a service that does not exist yet. So the **first image is built and pushed by GitHub Actions** with `mode = push_only` (build as amd64, audit, smoke-test, push to ECR, wait for the ECR scan; **it never touches the service**). After that, every image comes from the same workflow.

**Do not build the image on your Mac.** Your Mac is arm64 and Fargate here runs amd64, so a laptop build pushes an image that will not start, and your Docker disk is full anyway. **If you ever do build locally, it must be `docker buildx build --platform linux/amd64 ...`.**

**Needs first:** steps 2, 3 and 6 done, and the deploy workflow (`.github/workflows/deploy-staging.yml`, PR #195) **merged to `main`**. The `staging` environment accepts only `main`, so the workflow cannot run from a branch. If PR B is not merged yet, stop here and ask platform-ops where it stands.

1. GitHub, repository **Actions**, left list **deploy-staging**, **Run workflow**. **Branch: `main`.** **mode: `push_only`.** Run.
2. The run stops at "Review deployments" (the `staging` environment's required reviewer is you): open the run, **Review deployments**, tick `staging`, **Approve and deploy**. (The build, the audit and the smoke test run **before** this prompt; only the push waits for you.)
3. Wait about 5 to 10 minutes.

**You should see:** the run green; on the run's **Summary** page the lines `mode: push_only`, `image tag: sha-<12 characters>`, `image digest: sha256:<64 hex>`, `pushed by this run: true`, `scan: COMPLETE; critical=0 high=n medium=n low=n other=n`, and `service: not touched`. Console check: **ECR, aireport-staging** lists the image with that tag. In **CloudShell** you can read the same facts:

```sh
aws ecr describe-images --repository-name aireport-staging --query 'sort_by(imageDetails,&imagePushedAt)[-1].[imageTags[0],imageDigest]' --output text
```

**The image must be a single plain manifest.** ECR's basic scan cannot scan an image *index* (what Docker pushes when attestations are on, as they are by default on the GitHub runner). The workflow builds with `--provenance=false --sbom=false` and **stops before the push** if the image is not one plain manifest (`image manifest type: manifest` in the log). If you ever see `scan: UNAVAILABLE (AWS error: ScanNotFoundException)` the image was probably an index; the tag then holds it for good (ECR tags are immutable), so merge a newer commit to `main` and run again, or delete that one image in CloudShell (`aws ecr batch-delete-image --repository-name aireport-staging --image-ids imageTag=<tag>`). Details: `docs/RUNBOOK.md`, "Deploy to AWS staging".

Keep the **tag** (`sha-...`) for step 8.2. A scan with `CRITICAL` findings makes the run fail **after** the push (the image stays in ECR, nothing is deployed); do not create the service with it, and send platform-ops the counts (not the package details, which are public anyway).

---

## 8. Create the Express service (once)

The image from step 7 is in ECR, so the service can be created now. **Run every command in this step in CloudShell** (Ohio; the `export` lines from 1.3 first, because `ACCOUNT_ID` is used below). After this, every image change goes through the deploy workflow (`mode = deploy`), never by hand.

### 8.1 Check the network assumptions

Express Mode puts the load balancer in your **default VPC** and needs at least two public subnets in two availability zones.

```sh
aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[].VpcId' --output text
aws ec2 describe-subnets --filters Name=default-for-az,Values=true --query 'Subnets[].[AvailabilityZone,SubnetId]' --output text
```

**You should see:** one VPC id and at least two subnets in different zones. If the first prints nothing, there is no default VPC: stop and tell platform-ops (do not create network resources by hand).

### 8.2 The service definition and the create command

```sh
mkdir -p ~/aireport-aws && cd ~/aireport-aws
ECR_URI="${ACCOUNT_ID}.dkr.ecr.us-east-2.amazonaws.com/aireport-staging"
TAG="sha-<the 12 characters from step 7>"
DIGEST="$(aws ecr describe-images --repository-name aireport-staging --image-ids imageTag="${TAG}" --query 'imageDetails[0].imageDigest' --output text)"

cat > primary-container.json <<EOF
{
  "image": "${ECR_URI}@${DIGEST}",
  "containerPort": 3000,
  "environment": [
    { "name": "INFERENCE_MODE", "value": "stub" },
    { "name": "EMAIL_TRANSPORT", "value": "disabled" },
    { "name": "TRUSTED_PROXY_HOPS", "value": "1" }
  ],
  "secrets": [
    { "name": "DATABASE_URL",        "valueFrom": "arn:aws:ssm:us-east-2:${ACCOUNT_ID}:parameter/aireport/staging/DATABASE_URL" },
    { "name": "AUTH_DATABASE_URL",   "valueFrom": "arn:aws:ssm:us-east-2:${ACCOUNT_ID}:parameter/aireport/staging/AUTH_DATABASE_URL" },
    { "name": "BETTER_AUTH_SECRET",  "valueFrom": "arn:aws:ssm:us-east-2:${ACCOUNT_ID}:parameter/aireport/staging/BETTER_AUTH_SECRET" },
    { "name": "BETTER_AUTH_URL",     "valueFrom": "arn:aws:ssm:us-east-2:${ACCOUNT_ID}:parameter/aireport/staging/BETTER_AUTH_URL" }
  ]
}
EOF

aws ecs create-express-gateway-service \
  --service-name aireport-staging \
  --execution-role-arn  "arn:aws:iam::${ACCOUNT_ID}:role/ecsTaskExecutionRole" \
  --infrastructure-role-arn "arn:aws:iam::${ACCOUNT_ID}:role/ecsInfrastructureRoleForExpressServices" \
  --primary-container file://primary-container.json \
  --health-check-path /api/live \
  --cpu 512 --memory 1024 --cpu-architecture X86_64 \
  --scaling-target minTaskCount=1,maxTaskCount=1 \
  --tags key=project,value=aireport key=environment,value=staging \
  --monitor-resources
```

What each choice is: the image **by digest** (exactly what you pushed); port **3000** (the default is 80); the health check **`/api/live`** (the default is `/ping`, and never `/api/health`, which would keep Neon awake all day, `docs/RUNBOOK.md`); **0.5 vCPU and 1 GB** (the size the CI smoke test runs the image at); **exactly one task, never more** (a cost cap; the default would scale up to 20); no secret in the file, only parameter **ARNs**. The command can take several minutes; `--monitor-resources` prints progress and ends when the service is active. If you interrupt it, it prints the service ARN and you can follow along with `aws ecs monitor-express-gateway-service --service-arn <arn>`.

**If it fails right away with "Unable to assume the service linked role" or another assume-role error,** the new roles have not spread yet: wait a minute and run the identical command again (AWS's guide says this). **If it says the plan does not allow it,** see "If a step says the service is blocked".

**You should see:** the monitor output reaching an active state, and a service with an address of the form `https://aireport-staging-....ecs.us-east-2.on.aws/` (the exact name may carry a suffix). Get it and the service ARN any time:

```sh
aws ecs describe-express-gateway-service --service-arn <the service ARN printed above>
```

Copy the **service ARN** into the GitHub `staging` variable `ECS_SERVICE_ARN` (step 6) and note the **address**.

### 8.3 First checks from outside

```sh
curl -s https://<address>/api/live      # {"status":"ok"}
curl -s https://<address>/api/health    # ok (it reaches the database as app_login_staging)
```

**You should see:** `{"status":"ok"}` and then the health answer `ok`. A 503 `unavailable` on `/api/health` means the database URL, the host or the role is wrong. **The response does not say which, on purpose.** An image built after the safe-logging change also writes one log line, `health_db_unavailable` (error class, a safe code, and `hostShape`, which says whether the host has the cluster segment), and one `db_config` line when it starts; an older image writes neither (see "Staging database login" in `docs/RUNBOOK.md`). Find out with the app's own driver, not by guessing: repeat the 5.2 check (host) and the 5.7 block (it sets fresh passwords, tests both logins and stores them). The usual cause is a host typed from the region instead of copied from the Neon Connect dialog (it is missing the cluster segment, `c-8` in ours), which answers `28P01` for **every** role. The ECS service's logs are in **CloudWatch, Log groups, `/aws/ecs/default/aireport-staging-...`**.

### 8.4 Tell the app its own address, then restart the task

`BETTER_AUTH_URL` must be the exact origin people use, or sign-in refuses (the origin check). Replace the placeholder, then restart the one task so it reads the new value (the container reads SSM only at start).

1. Parameter Store, `/aireport/staging/BETTER_AUTH_URL`, **Edit**, value `https://<address>` (no trailing slash, no path), **Save changes** (version 2).
2. Restart the task (the service starts a replacement that reads the new value):

```sh
TASK="$(aws ecs list-tasks --cluster default --service-name aireport-staging --query 'taskArns[0]' --output text)"
aws ecs stop-task --cluster default --task "$TASK" --reason "pick up BETTER_AUTH_URL"
```

3. Wait a few minutes, then open `https://<address>/login` in a browser. **You should see:** the sign-in page; sign in as the owner from 5.5 with the one-time password, set up the authenticator app, and see the dashboard. **Check the client address is counted correctly** by following `docs/RUNBOOK.md`, "Client address and the forwarded header" (the forged-header test): `TRUSTED_PROXY_HOPS=1` is right for one load balancer.

Also give the log group an end date (the default keeps logs forever and costs a little more each month):

```sh
LG="$(aws logs describe-log-groups --log-group-name-prefix /aws/ecs/default/aireport-staging --query 'logGroups[0].logGroupName' --output text)"
aws logs put-retention-policy --log-group-name "$LG" --retention-in-days 30
```

**This is the end of the AWS setup.** Tell platform-ops "AWS steps are done": the first real `mode = deploy` run (and the rollback drill) is the next thing to try.

---

## 9. Pause and delete

The AWS commands here also run in CloudShell (Ohio).

### What staging costs, in plain words

Staging is a **fixed, always-on cost, not a per-user cost**: the load balancer, three public IPv4 addresses, the one running task and the logs bill every hour whether anyone signs in or not. `docs/COSTS.md` carries the estimate (**about $48 to $70 a month, an estimate that is unverified until Cost Explorer shows a real day**). **Pausing the task does not stop the load balancer or the IP addresses.** The only way to stop most of the charge is to **delete** the service.

### Check the real cost

The day after step 8: console **Billing and Cost Management, Cost Explorer** (enable it the first time; data can take up to 24 hours), group by **Service**, last 3 days. **You should see** ECS, Elastic Load Balancing and VPC (public IPv4) lines. Give platform-ops the daily total (not the account number) and `docs/COSTS.md` gets the real figure. Your $75 budget alert and spend limit stay on.

### Pause (saves only the task's compute, about a third of the cost)

```sh
aws ecs update-express-gateway-service \
  --service-arn <service ARN> \
  --scaling-target minTaskCount=0,maxTaskCount=0
```

**You should see:** the running task count drop to 0 and `https://<address>/` answer with a 5xx from the load balancer. **Unverified:** I could not confirm that Express accepts 0 here. If it refuses, use delete. To resume: the same command with `minTaskCount=1,maxTaskCount=1`.

### Delete (stops most of the charge; cannot be undone)

```sh
aws ecs delete-express-gateway-service --service-arn <service ARN> --monitor-resources
```

AWS's reference says this stops the tasks and removes the load balancer, target groups, security groups and scaling policies. **You should see:** the service go to DRAINING and then disappear; afterwards `aws elbv2 describe-load-balancers --query 'LoadBalancers[].LoadBalancerName'` no longer lists the staging balancer (a balancer shared with another Express service stays until the last one is gone; there is only this one).

What is **left** after a delete, and costs little or nothing: the ECR images (cents a month; the lifecycle rule keeps 10), the log group (`aws logs delete-log-group --log-group-name "$LG"` removes it), the SSM parameters (free), the IAM roles and the OIDC provider (free), the Neon project (Free plan). To remove them all: delete the parameters, the repository (`aws ecr delete-repository --repository-name aireport-staging --force`), the three roles, the provider, and the Neon project. **Do not delete anything else, and never the `audit_log` or a database table by hand.** To come back later: re-run step 8.2 with a current image (the roles, repository and parameters can stay).

---

## Unverified (what I could not check)

0. **The push-only run itself** (step 7): the workflow is written and its structure is tested, but it has never run against AWS; its first real run is also the first test of the deploy role's policy (step 3.3).
I ran **none** of the AWS, Neon or GitHub steps; there is no AWS account access from here. Specifically unverified:

1. **Console labels and click paths** (IAM, CloudShell, Parameter Store, Neon, GitHub environments) are written from how they normally look; yours may differ.
2. **The wording and effect of the "advanced features" screen.** I only have your description (irreversible, removes the spend limit, makes the account a multi-account organization). I have not seen it, and I could not confirm from AWS documentation which screens trigger it. Whether Identity Center would have triggered it is also unknown; that is why this guide uses an IAM user. If any screen in steps 1 to 9 mentions organizations, regions or your spend limit, stop.
2a. **CloudShell on your account**: that it opens, signs you in as the IAM user, has the AWS CLI, and keeps your files between sessions (AWS's CloudShell guide says it does, with 1 GB per region and the AWS CLI pre-installed; I have not seen your account). CloudShell is listed with an Ohio endpoint.
2b. **Ohio availability.** Read from AWS documentation on 2026-12-03: ECS, ECR, Systems Manager (Parameter Store), Elastic Load Balancing and CloudShell all list `us-east-2` service endpoints; AWS's Fargate page lists Linux containers on Fargate in US East (Ohio); the Express Mode page says it "is available in all AWS Regions where Amazon ECS and Fargate are supported". **Not verified:** a per-region list for Express Mode itself (none found; the claim above is AWS's general statement), whether a default VPC with two public subnets exists in Ohio on your account (step 8.1 checks), the `*.ecs.us-east-2.on.aws` address (format taken from the docs, never seen), and whether the Free plan restricts any of these services in Ohio. The prices in `docs/COSTS.md` were not checked for Ohio; I expect no difference but have not verified it.
3. **ECR, ECS Express Mode, load balancers and public IPs on your account's plan** (the whole point of step 2 is to find out). I do not know whether your account is Free or paid.
4. **Whether `--thumbprint-list` is still required** by your CLI for the GitHub provider.
5. **The deploy policy's completeness.** The action names come from AWS's documentation of ECR and ECS Express; the `ReadForTheDeployCheck` group is a guess at what `--monitor-resources` reads. Expect one `AccessDenied` correction at the first real deploy.
6. **CPU and memory units for `--cpu 512 --memory 1024`.** AWS's CLI reference gives defaults of 256 and 512 (MiB), while its Express guide says 1 vCPU and 2 GB and shows `--cpu 2 --memory 4`. I used the CLI reference's units. After step 8.2, `describe-express-gateway-service` must show 0.5 vCPU and 1 GB; if it shows something else, tell platform-ops before deploying.
7. **The Express address format** (the docs say `https://<service-name>.ecs.<region>.on.aws/`, with a generated suffix in the examples).
8. **Restarting the task with `stop-task`** to re-read SSM on an Express service (ordinary ECS behaviour; not tried on Express).
9. **Pause to zero tasks** on Express (step 9).
10. **Load balancer idle timeout.** AWS says Express load balancer settings cannot be changed; the default idle timeout is 60 seconds and the real-mode generation route can run up to 300 seconds (`lib/reports/generation-limits.ts`). Staging has no model attached, so it does not matter yet; it may force a standard ECS service later (decision 22 already says so).
11. **The image on Fargate itself** and its **memory under real use** (CI ran it at 1 GB in Docker, not on Fargate). The image is the one CI builds for amd64; I never ran an arm64 build.
12. **Cost.** Every figure is the estimate in `docs/COSTS.md`; nothing has been billed yet.
13. **The ECR scan-on-push result** for our image. The first push-only run (2026-12-14) failed here because the pushed artifact was an image index; the fix (single plain manifest) is proven on a runner against a local registry, not yet against ECR. The next push-only run in step 7 is the first real look at the counts.
14. **Step 5.7 in CloudShell** (written 2026-12-18, run only in fragments here): the block's shell logic was run in bash with stand-ins for `aws` and `node` (prompts, the host guard, stop-before-store); the check script was run for real against a made-up Neon host (it answers `28P01`) and against a closed local port (it prints `FAILED, SQLSTATE unknown`). **Not run:** the real `aws ssm put-parameter --overwrite --value file://...` (the `file://` form for a parameter value is from the AWS CLI's documented parameter-file syntax), the `npm install` in CloudShell, and whether CloudShell's Node is 22 or newer (the check needs the built-in WebSocket).
15. **A cluster segment on every Neon host.** Our project's hosts have one (`c-8`); I do not know that every Neon host does, so the 5.7 block only warns when it is missing and relies on the login test.

## Sources (read 2026-12-03)

- AWS ECS Developer Guide, "Create your first Express Mode service using the AWS CLI" (role commands, example `create-express-gateway-service`) and "Resources created by Express Mode services" (defaults: cluster, load balancer, health check, scaling, IAM roles).
- AWS General Reference, service endpoints (ECS, ECR, Systems Manager, Elastic Load Balancing, CloudShell); ECS Developer Guide, "Amazon ECS Express Mode" (Availability) and "Supported Regions for Amazon ECS on AWS Fargate"; CloudShell User Guide (compute environment, persistent storage), all read 2026-12-03.
- AWS CLI reference: `ecs create-express-gateway-service`, `update-express-gateway-service`, `delete-express-gateway-service`.
- This repository: `docs/RUNBOOK.md` (database roles, authentication role, health check, client address), `docs/COSTS.md`, `.env.example`, `lib/env.ts`, `scripts/bootstrap-owner.mjs`, `scripts/seed-report-template.mjs`, PROGRESS decision 22.
