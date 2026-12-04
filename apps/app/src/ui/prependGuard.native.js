// FlatList on iOS and Android renders this VirtualizedList class, so its
// getDerivedStateFromProps is wrapped once for the lists that pass `config` as
// maintainVisibleContentPosition (../prependWindow.js). The web has its own
// list without that prop (./prependGuard.web.js).
import { VirtualizedList } from 'react-native'
import { prependSafeDerive } from '../prependWindow'

export function keepRowThroughPrepends (config) {
  const derive = VirtualizedList.getDerivedStateFromProps
  // Fast Refresh calls this again with a new config: wrap the list's own
  // function, not the previous wrapper.
  VirtualizedList.getDerivedStateFromProps = prependSafeDerive(derive.original || derive, (props) => props.maintainVisibleContentPosition === config)
}
