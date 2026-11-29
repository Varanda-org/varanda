// Enter opens a focused role="link" element (./linkEnterRule). The click goes
// through react-native-web's own press handling, so onPress runs once and a
// disabled link stays shut. A handler that already took the key (a mention's
// own Enter) stops it or marks it handled first.
import { enterOpensLink } from './linkEnterRule'

let installed = false

export function installLinkEnter () {
  if (installed || typeof document === 'undefined') return
  installed = true
  document.addEventListener('keydown', (event) => {
    if (!enterOpensLink(event)) return
    event.preventDefault()
    event.target.click()
  })
}
