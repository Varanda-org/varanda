// VirtualizedList (@react-native/virtualized-lists 0.83.10) keeps the row being
// read across a prepend in getDerivedStateFromProps: it finds the previous
// first key in the new data and moves its window down by the rows added above,
// so the row stays mounted for the native maintainVisibleContentPosition to
// follow. It skips all of that when the item count equals its render mask's
// cell count, meant as "the data did not change". Its own window update
// (_updateCellsToRender, a setState updater) builds the mask from the props of
// the render it runs in. When React processes that updater and a prepend in one
// render, the mask already counts the new rows, the shift is skipped, the read
// row falls out of the window and unmounts, and firstVisibleItemKey stays on the
// old key, so the next page moves by the wrong count
// (docs/verification/fix-chat-older-page-window.md). Holding the prepend back in
// the app cannot rule this out: React batches the default, continuous and sync
// lanes into one render, and a transition that skips the updater leaves it to be
// replayed on the state from before the shift.
//
// The wrapper keeps, in the list's state, the count and window that
// getDerivedStateFromProps returned last. When the count changed since then,
// the mask already has the new count and the first key moved, an updater ran
// ahead in this render: the list's own function gets the window and count from
// before that updater and shifts as it does without the race. Every other call
// goes to the list's function as it is.

export const SEEN = 'prependSeen'

function firstKey (props) {
  const config = props.maintainVisibleContentPosition
  const index = config && Number.isInteger(config.minIndexForVisible) ? config.minIndexForVisible : 0
  if (props.getItemCount(props.data) <= index) return null
  return props.keyExtractor(props.getItem(props.data, index), index)
}

export function prependSafeDerive (derive, applies) {
  function getDerivedStateFromProps (props, state) {
    if (!applies(props) || typeof props.keyExtractor !== 'function') return derive(props, state)
    const count = props.getItemCount(props.data)
    const seen = state[SEEN]
    let prev = state
    if (seen && seen.count !== count && state.renderMask.numCells() === count && firstKey(props) !== state.firstVisibleItemKey) {
      // derive only asks the mask for its cell count, then builds a new one.
      prev = { ...state, cellsAroundViewport: seen.cells, renderMask: { numCells: () => seen.count } }
    }
    const next = derive(props, prev) ?? prev
    const cells = next.cellsAroundViewport
    // A new object only when the count or the window moved, which changes the
    // state anyway: a fresh one on every call would re-render the list forever.
    if (seen && seen.count === count && seen.cells === cells) return next === state ? null : next
    return { ...next, [SEEN]: { count, cells } }
  }
  getDerivedStateFromProps.original = derive
  return getDerivedStateFromProps
}
