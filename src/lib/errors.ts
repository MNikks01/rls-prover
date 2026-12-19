/** The command could not run as asked: bad input, a refused target, a missing file. Its message is shown as it is. */
export class UsageError extends Error {}

export function errorMessage(err: unknown): string {
  // Node reports "could not connect to any address" with an empty message and the reasons inside.
  if (err instanceof AggregateError && err.message === "") return err.errors.map(errorMessage).join("; ");
  return err instanceof Error ? err.message : String(err);
}
