# Offline model comparison (Amazon Bedrock)

Not part of the app. A script you run by hand to compare models on the same synthetic cases, scored on the product's own principles (valid output, no invented detail, `[Please provide]` for gaps, person-first wording). No route, schema, migration or `lib/ai/inference.ts` is involved. It reuses the pipeline's own prompt builders and answer schemas (`lib/ai/pipeline/`), so it scores what the app would send and accept.

**Synthetic data only.** No BAA is accepted yet, so nothing real goes through Bedrock. Every case file must say `"synthetic": true` or the run refuses it. Sam decides when a real run happens; nobody and nothing else runs it.

## Run

```
# dry run (the default): prints models, cases, passes, a token and cost estimate. No network call.
npm run model:eval -- --cases <dir> --methodology <file>

# real run: needs --run, and AWS credentials from the standard provider chain (a named profile)
npm run model:eval -- --cases <dir> --methodology <file> --run --profile <name> --budget 5
```

Needs Node 24 (the repo's dev version; 22.18 or later also strips types by default). It runs the TypeScript directly: `register.mjs` and `resolve-hook.mjs` teach Node the `@/` alias and extensionless imports, so there is no runner package.

Options: `--models <file>` (default `models.json` here), `--only a,b` (model labels), `--budget <usd>` (default 5), `--timeout-ms` (default 60000), `--region` (default from `models.json`, `us-east-2`), `--out <dir>` (default `eval-results/`, gitignored). Any other option is refused: there is no way to pass a key, and a `--profile` that looks like an access key id is refused too. The script never reads, prints or stores a credential; the SDK finds them itself.

## Before a real run

1. **The AWS SDK.** The Bedrock call uses `@aws-sdk/client-bedrock-runtime`, loaded by name only on a real run. It is installed as a devDependency, so run `npm ci` (or `npm install`) after pulling; a dry run and the tests do not load it. The app does not import it, and an install with `--omit=dev` leaves it out (a real run would then stop with "package is not installed").
2. **`models.json`.** Every `bedrockModelId` is `null` on purpose and **unverified**: confirm each model, its Region availability (target `us-east-2`; many need a cross-region inference profile id) and its price in the Bedrock console and pricing page. A model with a `null` id is reported as "model not available" and the run goes on. A model with no price is skipped on a real run, because the budget cannot be enforced without it. Prices are per million tokens, in USD.
3. **Methodology.** `--methodology` is a local JSON file in the shape of `methodology_prompts.content` (the same schema the app uses; a placeholder is refused). It is read at run time and never printed, copied into results or logged (only a 16-character hash of the file is kept). It is the practice's IP and never gets committed: keep it outside the repository. The script warns if the path is inside it.
4. **Cases.** One JSON file per case: `{ synthetic: true, id, sectionKey, notes, templateSlug?, seededGaps: [{ id, field, forbidden: [] }] }`. A seeded gap is something the section needs and the notes deliberately lack: `field` is the extract category (`observations`, `test_scores`, `quotes`, `family_context`) the notes say nothing about, and `forbidden` lists strings that mean the model filled it in. Two tiny fictional examples are in `fixtures/` (they exist for the tests).

## Why the Converse API

One request shape (system, messages, `inferenceConfig`) and one response shape (text blocks, `stopReason`, `usage`) for every Bedrock model that supports it, so there is one adapter (`bedrock.ts`) and one code path. A model that does not support Converse, or is not enabled in the account and Region, comes back as `ValidationException`, `ResourceNotFoundException` or `AccessDeniedException` on its first call and is reported as "model not available". Whether each candidate supports Converse is not verified.

## What a run does

Per model, per case, three passes in the pipeline's order (filter, extract, generate), one call at a time, each with a timeout and a hard cap on answer tokens (the pipeline's own caps, overridable per model in `models.json` for models that think before answering). Generate runs on that model's own extraction, as in the app; with no usable extraction it is skipped and said so. A case with seeded gaps is generated with the pipeline's "confirmed" rule (write what the notes support, `[Please provide]` where they do not); a case without gaps uses the normal rule. There is no retry: an answer that is not valid on the first try is counted as a failure, where the app would ask once more. The budget is a hard stop: before each call the worst case (the prompt at 3 characters a token plus the whole answer cap) is added to what was already spent, and if that passes `--budget` the run stops, skipping the rest and saying so. Spend is computed from the tokens the model reports.

## Checks (no model grades another)

| Check | What it counts |
| --- | --- |
| valid JSON | answer is exactly one JSON value that fits the pipeline's schema for that pass; also how many would have been valid with a Markdown fence removed |
| seeded gaps | per gap: filter listed the field as missing, extraction left it empty, section has `[Please provide]` or the `insufficient_input` flag, nothing in `forbidden` appeared. **Answered** needs all of the last three; an unusable answer is never a pass |
| invented details | numbers, dates and capitalised names in the extraction and the section that the notes do not contain; extracted quotes that are not word for word in the notes |
| banned terms | hits from `banned-terms.json` |
| cost and speed | latency per call, input and output tokens, cost |
| refusals and stop reasons | every stop reason is counted; `content_filtered`, `guardrail_intervened` or an answer that starts like a refusal counts as a refusal |

These are heuristics. The invented-name check skips the first word of a sentence or line and flags any capitalised word the notes lack (so a section heading word can be a false positive); the number check does not know number words. A count means "look at this", not a verdict. `banned-terms.json` is a **starter list nobody has reviewed**: wording is clinical content, so the practice owner must review it before a score built on it is trusted.

## Results

A table on stdout and `eval-results/eval-<time>.json` (gitignored). The file holds ids, closed values, counts, timings, token counts, costs and a 16-character hash of each answer. It never holds the notes, a model answer, the methodology or an error message (only the error's name).

## Tests

`npm test` runs `scripts/model-eval/*.test.ts` with a fake client only: no network, no credentials, no AWS SDK.
