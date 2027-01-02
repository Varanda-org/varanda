export function minEditText (post) {
  return Array.isArray(post?.media) && post.media.length > 0 && !post.quote ? 0 : 1
}

export function canSaveEdit (text, post, current) {
  if (typeof text !== 'string' || text === current) return false
  const chars = Array.from(text)
  if (chars.length < minEditText(post) || chars.length > 1000) return false
  return !chars.some((ch) => {
    const cp = ch.codePointAt(0)
    return (cp < 0x20 && cp !== 0x0a) || (cp >= 0x7f && cp <= 0x9f) ||
      cp === 0x2028 || cp === 0x2029 || (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)
  })
}

// The row patched right after a save must read like the node's copy
// (packages/core/lib/post-edit.js withText): a link card whose URL left the
// text is dropped there, so it must not linger here until the next read.
export function editedRecord (record, text) {
  const next = { ...record, text }
  if (next.preview && typeof next.preview.url === 'string' && !text.includes(next.preview.url)) delete next.preview
  return next
}

// diary.peek answers each block as written (docs/rpc.md 5.27), so a reader of
// loose refs asks the seeder index where the newest edits are (`edits`, post
// ref -> edit block or null, indexClient.js fetchEdits), peeks those blocks
// with the posts and folds them here. The index only points: an edit counts
// when the verified block is a post-edit of that post.

// The refs to peek: the posts, then the edits the index pointed at.
export function withEditRefs (refs, edits) {
  const out = refs.slice()
  for (const ref of refs) {
    const seq = Object.hasOwn(edits, ref) ? edits[ref] : null
    if (seq !== null) out.push(ref.slice(0, ref.indexOf(':') + 1) + seq)
  }
  return out
}

function editedEntry (entry, edit) {
  const post = entry.record
  if (!post || post.type !== 'post' || Object.hasOwn(post, 'poll') || Object.hasOwn(post, 'event')) return entry
  if (!edit || edit.type !== 'post-edit' || edit.seq !== entry.seq || typeof edit.text !== 'string') return null
  if (Array.from(edit.text).length < minEditText(post)) return null
  return { ...entry, record: editedRecord(post, edit.text), edited: true }
}

// Replaces, in the `peeked` map (author -> peek), each edited post's entry
// with the post as it reads now. A post known to be edited whose edit could
// not be read leaves the map: the old text must not pass for the current one.
export function applyEdits (peeked, edits) {
  for (const [author, peek] of peeked) {
    const entries = []
    for (const entry of peek.entries) {
      const ref = author + ':' + entry.seq
      if (!Object.hasOwn(edits, ref)) {
        entries.push(entry)
        continue
      }
      const edit = peek.entries.find((e) => e.seq === edits[ref])
      const next = editedEntry(entry, edit ? edit.record : null)
      if (next !== null) entries.push(next)
    }
    peeked.set(author, { ...peek, entries })
  }
  return peeked
}
