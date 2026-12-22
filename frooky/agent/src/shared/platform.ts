import type { HoldBackContext } from "./hook/agentContext";
import type { Platform } from "./frookyMetadata";

export type TargetPlatform = "android" | "ios";

export const CURRENT_PLATFORM: TargetPlatform = Process.platform === "darwin" ? "ios" : "android";

const PLATFORM_DISPLAY_NAMES: Record<TargetPlatform, Platform> = {
  android: "Android",
  ios: "iOS",
};

export function platformDisplayName(platform: TargetPlatform): Platform {
  return PLATFORM_DISPLAY_NAMES[platform];
}

export interface Readiness {
  readonly promise: Promise<void>;
  readonly isReady: boolean;
  holdBack?(agent: HoldBackContext): void;
}

export const ImmediateReadiness: Readiness = {
  promise: Promise.resolve(),
  isReady: true,
};
