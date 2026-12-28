import { runCli } from "./cli";

// Entry point: `npm run model:eval -- <options>`. Prints to the terminal only.
process.exitCode = await runCli(process.argv.slice(2), {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
