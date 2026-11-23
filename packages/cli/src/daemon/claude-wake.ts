import type { DeliveryAttempt } from "@ttt/board"

type DeliveryWake = NonNullable<DeliveryAttempt["wake"]>

/** Claude trigger-file wake (SPEC wake routes). ponytail: TASK-59 owns it; until then every Claude wake refuses (REQ-38 fallback). */
export async function claudeWake(_wake: DeliveryWake, _text: string, _signal: AbortSignal): Promise<void> {
  throw new Error("Claude wake is not available yet")
}
