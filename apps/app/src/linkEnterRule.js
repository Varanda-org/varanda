// Enter on a focused element with role="link" must open it, as it does on a
// real link. react-native-web leaves that to the browser for anything with
// that role (PressResponder skips onPress on keyup), but the element is a
// div or a span, so nothing happens. Pure, so tests load it alone: `event`
// needs only key, repeat, the modifier flags, defaultPrevented and a target
// with getAttribute and tagName.
export function enterOpensLink (event) {
  if (!event || event.key !== 'Enter' || event.repeat === true || event.defaultPrevented === true) return false
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  const target = event.target
  if (!target || typeof target.getAttribute !== 'function') return false
  if (target.getAttribute('role') !== 'link') return false
  // A real anchor opens itself; a disabled link stays shut.
  if (String(target.tagName).toUpperCase() === 'A') return false
  if (target.getAttribute('aria-disabled') === 'true') return false
  return true
}

// The keydown listener runs in the capture phase: a Pressable stops Enter at
// React's root, so a listener that waits for the bubble never hears it. The
// click waits until the event is done (`later`), so a link that opens itself
// on Enter (a mention) marks the key handled and is not opened twice.
export function linkEnterListener (later) {
  return (event) => {
    if (!enterOpensLink(event)) return
    const target = event.target
    later(() => {
      if (event.defaultPrevented === true || target.isConnected === false) return
      if (typeof target.click === 'function') target.click()
    })
  }
}
