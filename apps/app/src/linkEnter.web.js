// Enter opens a focused role="link" element (./linkEnterRule). The click goes
// through react-native-web's own press handling, so onPress runs once and a
// disabled link stays shut.
import { linkEnterListener } from './linkEnterRule'

let installed = false

export function installLinkEnter () {
  if (installed || typeof document === 'undefined') return
  installed = true
  document.addEventListener('keydown', linkEnterListener((open) => setTimeout(open, 0)), true)
}
