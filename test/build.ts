import { execFileSync } from "node:child_process";

/** The command-line tests run the compiled program, so it must match the source. */
export const setup = () => execFileSync("pnpm", ["build"], { stdio: "inherit" });
