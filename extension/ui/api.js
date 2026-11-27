/** Typed call into the service worker. Throws with the worker's message when it refuses. */
export async function call(type, payload) {
  const reply = await chrome.runtime.sendMessage({ type, payload });
  if (!reply?.ok) throw new Error(reply?.error ?? 'no answer from the extension');
  return reply.result;
}
