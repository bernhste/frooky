// CLOCK_MONOTONIC_RAW on iOS, where CLOCK_MONOTONIC only counts microseconds.
export const CLOCK_MONOTONIC = Process.platform === "darwin" ? 4 : 1;
// Keeps the JavaScript lock, so that measuring a wait for the lock doesn't add another one.
const clockGettimeWithLock = new NativeFunction(Module.getGlobalExportByName("clock_gettime"), "int", ["int", "pointer"], {
  scheduling: "exclusive",
});

export function clockReader(): () => number {
  const time = Memory.alloc(16);
  return () => {
    clockGettimeWithLock(CLOCK_MONOTONIC, time);
    return time.readS64().toNumber() * 1e9 + time.add(8).readS64().toNumber();
  };
}
