// Why a screen cannot act as the member, told apart so the text names what the
// person can do about it. Pure: `node` is the useNode() value.

// null (it can), 'not-hosted' (this connection has no account), 'loading' (the
// identity was not read yet), 'no-passkey' or 'locked'.
export function accountBlock (node) {
  if (!node || node.hosted !== true) return 'not-hosted'
  const passkey = node.passkey
  if (passkey === null || passkey === undefined) return 'no-passkey'
  if (passkey.status === null || passkey.status === undefined) return 'loading'
  if (typeof passkey.status.publicKey !== 'string') return 'no-passkey'
  return passkey.status.unlocked === true ? null : 'locked'
}

// '' when nothing blocks. `goal` ends the sentence ('denunciar').
export function accountBlockText (block, { goal, notHosted }) {
  if (block === 'not-hosted') return notHosted
  if (block === 'loading') return 'carregando…'
  if (block === 'no-passkey') return 'Crie sua passkey para ' + goal + '.'
  if (block === 'locked') return 'Entre com sua passkey para ' + goal + '.'
  return ''
}

// The Feira photo picker without node.media (node.js), which is also null
// while the account is locked.
export function photoBlockText (node, notHosted = 'Fotos só podem ser publicadas na versão web.') {
  return accountBlockText(accountBlock(node), { goal: 'adicionar fotos', notHosted }) || 'Não dá para adicionar fotos nesta conexão.'
}

// The note of a poll or event card that cannot be answered, or null.
// `valid`: the card has the reference of a published post.
export function cardBlockText ({ hosted, valid, notHosted, invalid }) {
  if (hosted !== true) return notHosted
  return valid === true ? null : invalid
}
