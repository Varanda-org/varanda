// When a person's scroll comes to rest. Native scroll views report the drag
// ('hold', 'release') and its momentum ('coast', 'settled'): Android sends a
// momentum begin and end after every drag, iOS only when the view
// decelerates, and iOS also ends a scroll the app made with a momentum end,
// which is not a gesture. react-native-web reports none of them, so on the
// web a finger or a mouse button down is the hold, its release is the
// release, and a wheel or a key is a nudge with nothing held. Whatever ends
// the gesture, a quiet spell of REST_MS with no scroll frame is a rest too:
// iOS sends nothing after a drag that does not decelerate, and the web never
// says when its inertia stops.
// Only a gesture that moved the list rests: a tap is not a scroll.

export const REST_MS = 150
export const NO_GESTURE = Object.freeze({ phase: 'idle', moved: false, at: 0 })

// `wait`: how long until the next 'tick' (null keeps the timer as it is).
export function restStep (state, { kind, now }) {
  const idle = state.phase === 'idle'
  if (kind === 'hold') return { state: { phase: 'held', moved: !idle && state.moved, at: now }, rest: false, wait: null }
  if (kind === 'nudge') return { state: { phase: 'coast', moved: !idle && state.moved, at: now }, rest: false, wait: REST_MS }
  if (idle) return { state, rest: false, wait: null }
  if (kind === 'release' || kind === 'coast') return { state: { ...state, phase: 'coast', at: now }, rest: false, wait: REST_MS }
  if (kind === 'frame') return { state: { ...state, moved: true, at: state.phase === 'coast' ? now : state.at }, rest: false, wait: null }
  if (state.phase !== 'coast') return { state, rest: false, wait: null }
  if (kind === 'tick') {
    const left = state.at + REST_MS - now
    if (left > 0) return { state, rest: false, wait: left }
  } else if (kind !== 'settled') {
    return { state, rest: false, wait: null }
  }
  return { state: NO_GESTURE, rest: state.moved, wait: null }
}
