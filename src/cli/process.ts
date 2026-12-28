export async function runCliProcess(
  runCli: typeof import("./main.js").runCli, formatError: (error: unknown) => string | Promise<string>,
): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort(new DOMException("User cancelled", "AbortError"));
  const signals = ["SIGINT", "SIGTERM"] as const;
  for (const signal of signals) process.on(signal, cancel);
  try {
    process.exitCode = await runCli(process.argv.slice(2), undefined, controller.signal);
  } catch (error) {
    process.stderr.write((await formatError(error)) + "\n");
    process.exitCode = 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
