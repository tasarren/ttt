import type { Writable } from "node:stream"

import { CliError } from "@ttt/core"

/**
 * Successful output means every byte reached the writable callback, not that a human consumed it.
 * Any failure or stall is sticky: no later write, success report or envelope cleanup can follow it.
 */
export class RecoveryOutput {
  private readonly stream: Writable
  private failure: Error | undefined
  private outstanding = 0

  constructor(stream: Writable) {
    this.stream = stream
    stream.on("error", this.failed)
  }

  private readonly failed = (error: Error): void => {
    this.failure ??= error
  }

  async write(text: string): Promise<void> {
    const bytes = Buffer.from(text)
    for (let offset = 0; offset < bytes.length; offset += 65_536) {
      if (this.failure !== undefined) throw this.failure
      this.outstanding++
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
          settled = true
          const stalled = new CliError("output stalled; recovery record retained", 3)
          this.failed(stalled)
          reject(this.failure ?? stalled)
        }, 5000)
        this.stream.write(bytes.subarray(offset, offset + 65_536), (error?: Error | null) => {
          this.outstanding--
          clearTimeout(timer)
          if (error) this.failed(error)
          if (settled) return
          if (this.failure !== undefined) reject(this.failure)
          else resolve()
        })
      })
    }
  }

  async body(messageId: string, bytes: Buffer): Promise<void> {
    await this.write(`${JSON.stringify({ v: 1, kind: "body-chunk", messageId, data: bytes.toString("base64"), verifiedComplete: false })}\n`)
  }

  /**
   * Keeps the error listener after any failure or while a timed-out write is outstanding: a failed write
   * callback is followed by the stream's own asynchronous error event, which must not become uncaught.
   */
  close(): void {
    if (this.outstanding === 0 && this.failure === undefined) this.stream.off("error", this.failed)
  }
}
