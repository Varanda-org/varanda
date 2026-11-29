// One error is sometimes drawn twice at once (at its field and beside the
// button), and each copy would be spoken. Each copy reports what it shows
// (`holder` is the copy, '' when it shows nothing); a text is spoken when a
// copy starts showing it and no other copy shows it yet. Once every copy is
// cleared, the same text is spoken again the next time it appears. Pure, so
// tests load it alone.
export function createSpeakOnce (speak) {
  const shown = new Map()
  return (holder, text) => {
    const next = typeof text === 'string' ? text : ''
    const before = shown.get(holder) || ''
    if (next === before) return
    if (next === '') {
      shown.delete(holder)
      return
    }
    shown.set(holder, next)
    for (const [other, value] of shown) {
      if (other !== holder && value === next) return
    }
    try { speak(next) } catch {}
  }
}
