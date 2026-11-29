// One error is sometimes drawn twice at once (at its field and beside the
// button), and each copy would be spoken. A repeat of the same text within
// `gap` ms is dropped. Pure, so tests load it alone.
export function createSpeakOnce (speak, now = Date.now, gap = 1000) {
  let last = ''
  let at = -Infinity
  return (text) => {
    if (typeof text !== 'string' || text === '') return
    const t = now()
    if (text === last && t - at < gap) return
    last = text
    at = t
    try { speak(text) } catch {}
  }
}
