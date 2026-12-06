// A process exit is not a complete output receipt. Bound the wait for
// inherited pipes after exit without weakening the caller's cleanup checks.
export function execWithBoundedPipeDrain(file, args, options, { execute, drainMs = 2000 } = {}) {
  const completion = execute(file, args, options);
  const child = completion.child;
  return new Promise((resolve, reject) => {
    let timer, settled = false;
    const finish = (callback, value) => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      callback(value);
      return true;
    };
    const onExit = () => {
      timer = setTimeout(() => {
        const error = Object.assign(new Error("APPCONTAINER_PIPE_DRAIN_TIMEOUT"), { code: "APPCONTAINER_PIPE_DRAIN_TIMEOUT" });
        if (!finish(reject, error)) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, drainMs);
    };
    child.once("exit", onExit);
    completion.then(value => finish(resolve, value), error => finish(reject, error));
  });
}
