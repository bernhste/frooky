import { clockReader } from "./clock";

const STEPS = ["setup", "types", "members", "decoders", "install"] as const;
export type InstallStep = (typeof STEPS)[number];

export type StepResult = { stepsNs: Record<InstallStep, number>; hooks: number };

// Each moment belongs to one step, so that the steps add up to the whole time.
export class Stopwatch {
  private readonly now = clockReader();
  private readonly stepsNs = Object.fromEntries(STEPS.map((step) => [step, 0])) as Record<InstallStep, number>;
  private start = this.now();

  constructor(private step: InstallStep) {}

  switchTo(step: InstallStep): InstallStep {
    const end = this.now();
    this.stepsNs[this.step] += end - this.start;
    this.start = end;
    const previous = this.step;
    this.step = step;
    return previous;
  }

  during<T>(step: InstallStep, run: () => T): T {
    const previous = this.switchTo(step);
    try {
      return run();
    } finally {
      this.switchTo(previous);
    }
  }

  stop(): Record<InstallStep, number> {
    this.switchTo(this.step);
    return this.stepsNs;
  }
}
