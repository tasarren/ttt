import { opencodeFetch } from "./daemon/wake.ts"

/**
 * Names the OpenCode chat after its teammate: `NAME-DDMMYY_HHMM`, or `NAME-DDMMYY_HHMM-OLD` when it had a title.
 * A title that already starts with `NAME-` (rejoin, resume) stays. Silent on any failure: join never fails here.
 */
export async function titleOpencodeChat(registration: string, chat: string, name: string, now = new Date()): Promise<void> {
  const path = `/api/session/${encodeURIComponent(chat)}`
  const call = (method: string, at: string, body: object | null): Promise<Response> => opencodeFetch(registration, at, method, body, AbortSignal.timeout(2000))
  try {
    const found = await call("GET", path, null)
    if (!found.ok) { await found.body?.cancel(); return }
    const answer = await found.json() as { data?: { title?: unknown }; title?: unknown }
    const raw = answer.data?.title ?? answer.title
    const old = typeof raw === "string" ? raw.trim() : ""
    if (old.toLowerCase().startsWith(`${name.toLowerCase()}-`)) return
    const two = (value: number): string => String(value).padStart(2, "0")
    const stamp = `${two(now.getDate())}${two(now.getMonth() + 1)}${two(now.getFullYear() % 100)}_${two(now.getHours())}${two(now.getMinutes())}`
    const title = old === "" ? `${name}-${stamp}` : `${name}-${stamp}-${old}`
    // OpenCode 2.4.2 has both; older services may only know PATCH.
    const renamed = await call("POST", `${path}/rename`, { title })
    await renamed.body?.cancel()
    if (renamed.status === 404) await (await call("PATCH", path, { title })).body?.cancel()
  } catch {
    // ponytail: a dead service or an unexpected answer leaves the title as it is.
  }
}
