// Lets plain Node run the TypeScript in this folder and the pipeline files it reuses
// (lib/ai/pipeline/*), without adding a runner package. Node strips the types itself; this hook
// only teaches it two things the app's code relies on: the "@/" alias, and imports written
// without a file extension. Used as `node --import ./scripts/model-eval/register.mjs run.ts`.
import { register } from "node:module";

register("./resolve-hook.mjs", import.meta.url);
