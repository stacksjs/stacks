/**
 * Hold this process open as the scheduler daemon.
 *
 * The scheduler's own timers are unref'd, so a test, a script or a command
 * that only imports it is never kept running by it (`schedule:list` registers
 * every task and still exits). The daemon is the one process that should stay,
 * so it says so here instead of leaning on those timers. Since they became
 * unref'd (v0.75.803) nothing else held it, and `buddy schedule:run` exited
 * cleanly the moment its tasks were registered: under systemd that is a
 * restart every few seconds and a task that never fires.
 *
 * It ends when the process does: SIGTERM and SIGINT stop the scheduler
 * gracefully and exit (`schedule.stopOnSignals()`), and so does
 * `buddy schedule:interrupt`. The returned function lets the hold go, for a
 * caller that wants the process to end once its own work has.
 */
export function holdSchedulerOpen(): () => void {
  // The longest delay a timer accepts. It never needs to fire: a ref'd timer
  // is what keeps the event loop, and so the process, alive.
  const hold = setInterval(() => {}, 2 ** 31 - 1)
  let released = false
  return () => {
    if (released)
      return

    released = true
    clearInterval(hold)
  }
}
