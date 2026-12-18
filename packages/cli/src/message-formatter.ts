import type { MessageHeaderV1, MessageViewV1 } from "@ttt/core"

/** A message as the renderers show it: teammates labelled for the caller and the body text resolved. */
export type ShownMessage = Omit<MessageViewV1, "sender" | "recipients" | "body"> & {
  from: string
  recipients: string[]
  body: string
}

/** A teammate as the caller names it: NAME in the caller's session, SESSION:NAME from another one. */
export function labelOf(view: { session: string; teammate: string }, session: string): string {
  return view.session.toLowerCase() === session.toLowerCase() ? view.teammate : `${view.session}:${view.teammate}`
}

/** Labels a view for `session`; the body is inline text, the streamed bytes for its reference, or the header preview. */
export function shown(view: MessageViewV1 | MessageHeaderV1, bodies: Map<string, string>, session: string): ShownMessage {
  const { sender, recipients, ...rest } = view
  const body = !("body" in view) ? view.preview : view.body.kind === "inline" ? view.body.text : bodies.get(view.messageId) ?? ""
  return {
    ...rest,
    from: labelOf(sender, session),
    recipients: recipients.map((recipient) => labelOf(recipient, session)),
    body,
  }
}
