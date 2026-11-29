'use strict'

// src/media/peekPhotos.web.js: without IndexedDB the store is off, and source
// pins for the database, its one-transaction writes and onversionchange.
const test = require('brittle')
const fs = require('fs')
const path = require('path')

const SRC = fs.readFileSync(path.join(__dirname, '../src/media/peekPhotos.web.js'), 'utf8')

const B = 'b2'.repeat(32)
const CORE = 'c3'.repeat(32)
const ME = { origin: 'https://bora.varanda.app', association: 'f6'.repeat(32), owner: B }
const desc = () => ({ core: CORE, mime: 'image/jpeg', start: 1, blocks: 1, bytes: 4, sha256: 'e5'.repeat(32), width: 10, height: 20 })

test('without indexedDB every call resolves null or false', async (t) => {
  t.is(globalThis.indexedDB, undefined, 'Node has no indexedDB')
  const { peekPhotos, backend } = await import('../src/media/peekPhotos.web.js')
  t.is(await peekPhotos.bind(ME), false)
  t.is(await peekPhotos.read('peekPosts', B, desc()), null)
  t.is(await peekPhotos.put('peekPosts', B, desc(), new Uint8Array(4)), false)
  t.is(await peekPhotos.dropAuthors([B]), false)
  t.is(await peekPhotos.dropRanges([{ core: CORE, start: 0, blocks: 2 }]), false)
  t.is(await peekPhotos.retain(['peekPosts'], []), false)
  t.is(await peekPhotos.wipe(), false)
  t.is(await backend.getBinding(), null)
  t.alike(await backend.list(), [])
  t.is(await backend.get('x'), null)
  t.is(await backend.entry('x'), null)
  t.is(await backend.setBinding(ME), false)
  t.is(await backend.put({ name: 'x' }, new Uint8Array(1)), false)
  t.is(await backend.remove(['x']), false)
  t.is(await backend.clear(), false)
})

test('without indexedDB the copy store is off too', async (t) => {
  const { copyPhotos, copyBackend } = await import('../src/media/peekPhotos.web.js')
  t.is(await copyPhotos.bind(ME), false)
  t.is(await copyPhotos.read('copyPosts', B, desc()), null)
  t.is(await copyPhotos.put('copyPosts', B, desc(), new Uint8Array(4)), false)
  t.is(await copyPhotos.readThumb(B, 'e5'.repeat(32)), null)
  t.is(await copyPhotos.putThumb(B, 'e5'.repeat(32), new Uint8Array(4), 'image/jpeg'), false)
  t.is(await copyPhotos.retainThumbs([]), false)
  t.is(await copyPhotos.wipe(), false)
  t.is(await copyBackend.clear(), false)
})

test('each backend opens its own database', async (t) => {
  const { createBackend } = await import('../src/media/peekPhotos.web.js')
  const opened = []
  const fakeDb = (name) => ({
    objectStoreNames: { contains: () => true },
    transaction () {
      const tx = { objectStore: () => ({ get: () => ({}), getAll: () => ({}), clear () {}, put () {}, delete () {} }) }
      setTimeout(() => tx.oncomplete(), 0)
      return tx
    },
    close () {},
    name
  })
  globalThis.indexedDB = {
    open (name, version) {
      opened.push([name, version])
      const req = {}
      setTimeout(() => { req.result = fakeDb(name); req.onsuccess() }, 0)
      return req
    }
  }
  t.teardown(() => { delete globalThis.indexedDB })
  t.is(await createBackend().clear(), true)
  t.is(await createBackend('varanda-copy-photos').clear(), true)
  t.is(await createBackend('varanda-kept-photos').clear(), true)
  t.alike(opened, [['varanda-peek-photos', 1], ['varanda-copy-photos', 1], ['varanda-kept-photos', 1]], 'the name is a parameter; the peek database is the default')
})

test('native sibling answers nothing', async (t) => {
  const native = await import('../src/media/peekPhotos.native.js')
  const web = await import('../src/media/peekPhotos.web.js')
  for (const store of ['peekPhotos', 'copyPhotos']) {
    t.alike(Object.keys(native[store]).sort(), Object.keys(web[store]).sort(), store + ': same methods')
    t.is(await native[store].bind(ME), false)
    t.is(await native[store].read('peekPosts', B, desc()), null)
    t.is(await native[store].put('peekPosts', B, desc(), new Uint8Array(4)), false)
    t.is(await native[store].readThumb(B, 'e5'.repeat(32)), null)
    t.is(await native[store].putThumb(B, 'e5'.repeat(32), new Uint8Array(4), 'image/jpeg'), false)
    t.is(await native[store].retainThumbs([]), false)
    t.is(await native[store].wipe(), false)
  }
})

test('source pins: database, stores, one-transaction put and clear, onversionchange', (t) => {
  t.ok(SRC.includes("const DB_NAME = 'varanda-peek-photos'"), 'database name')
  t.ok(SRC.includes("const COPY_DB_NAME = 'varanda-copy-photos'"), 'copy database name')
  t.ok(SRC.includes('export function createBackend (name = DB_NAME) {'), 'the name is a parameter, the peek database by default')
  t.ok(SRC.includes('idb.open(name, DB_VERSION)'))
  t.ok(SRC.includes('export const backend = createBackend()'))
  t.ok(SRC.includes('export const copyBackend = createBackend(COPY_DB_NAME)'))
  t.ok(/export const copyPhotos = createPeekPhotoStore\(\{\s*backend: copyBackend,\s*kinds: COPY_PHOTO_KINDS,\s*maxBytes: COPY_PHOTO_MAX_BYTES,\s*maxFiles: COPY_PHOTO_MAX_FILES,\s*maxAgeMs: COPY_PHOTO_MAX_AGE_MS\s*\}\)/.test(SRC), 'the copy store: its own kinds and caps')
  t.ok(SRC.includes('const DB_VERSION = 1'), 'version 1')
  t.ok(SRC.includes("createObjectStore(META, { keyPath: 'name' })"), 'meta keyed by name')
  t.ok(/inTx\(\[META, BYTES, BINDING\], 'readwrite', \(tx, set\) => \{\s*const req = tx\.objectStore\(BINDING\)\.get\(BINDING_KEY\)\s*req\.onsuccess = \(\) => \{\s*if \(!sameBinding\(req\.result, binding\)\) return set\(false\)\s*tx\.objectStore\(META\)\.put\(row\)\s*tx\.objectStore\(BYTES\)\.put\(buf, row\.name\)/.test(SRC), 'row and bytes in one transaction, after checking the stored binding in it')
  t.ok(SRC.includes('return !r.off && r.value === true'), 'a refused put resolves false')
  t.ok(/inTx\(\[META, BYTES, BINDING\], 'readwrite', \(tx\) => \{\s*tx\.objectStore\(META\)\.clear\(\)\s*tx\.objectStore\(BYTES\)\.clear\(\)\s*tx\.objectStore\(BINDING\)\.clear\(\)/.test(SRC), 'clear empties the three stores in one transaction')
  t.ok(/db\.onversionchange = \(\) => \{\s*try \{ db\.close\(\) \} catch \{\}/.test(SRC), 'onversionchange closes the connection')
  t.ok(/\} catch \{[^}]*try \{ event\.target\.transaction\.abort\(\) \} catch \{\}/.test(SRC), 'a failed store creation aborts the upgrade')
  t.ok(/if \(!\[META, BYTES, BINDING\]\.every\(\(name\) => db\.objectStoreNames\.contains\(name\)\)\) \{\s*try \{ db\.close\(\) \} catch \{\}\s*return resolve\(null\)/.test(SRC), 'a missing store fails the open')
  t.ok(SRC.includes('export const peekPhotos = createPeekPhotoStore({ backend })'), 'exports the store')
  t.absent(/^import .*(react|indexeddb)/m.test(SRC), 'no extra imports')
})

// An in-memory IndexedDB: requests answer on a later tick and a transaction
// completes once none is pending. txs records [stores, mode] per transaction.
function memoryIdb () {
  const data = { meta: new Map(), bytes: new Map(), binding: new Map() }
  const txs = []
  const db = {
    objectStoreNames: { contains: (n) => n in data },
    close () {},
    transaction (names, mode) {
      txs.push([names.slice().sort(), mode])
      let pending = 0
      const tx = {}
      const settle = () => setTimeout(() => { if (pending === 0 && tx.oncomplete) tx.oncomplete() }, 0)
      const ask = (fn) => {
        const req = {}
        pending++
        setTimeout(() => {
          req.result = fn()
          if (req.onsuccess) req.onsuccess()
          pending--
          settle()
        }, 0)
        return req
      }
      tx.objectStore = (n) => {
        if (!names.includes(n)) throw new Error('store not in transaction: ' + n)
        const m = data[n]
        const write = () => { if (mode !== 'readwrite') throw new Error('read-only transaction') }
        return {
          get: (key) => ask(() => m.has(key) ? structuredClone(m.get(key)) : undefined),
          getAll: () => ask(() => [...m.values()].map((v) => structuredClone(v))),
          put: (value, key) => { write(); return ask(() => { m.set(key === undefined ? value.name : key, structuredClone(value)) }) },
          delete: (key) => { write(); return ask(() => { m.delete(key) }) },
          clear: () => { write(); return ask(() => { m.clear() }) }
        }
      }
      settle()
      return tx
    }
  }
  const indexedDB = {
    open () {
      const req = {}
      setTimeout(() => { req.result = db; req.onsuccess() }, 0)
      return req
    }
  }
  return { indexedDB, data, txs }
}

const NAME = 'peekPosts/' + B + '-' + CORE + '-1-1'
const rowAt = (savedAt) => ({ name: NAME, kind: 'peekPosts', author: B, core: CORE, start: 1, blocks: 1, sha256: 'e5'.repeat(32), mime: 'image/jpeg', size: 4, savedAt })

async function withIdb (t) {
  const idb = memoryIdb()
  globalThis.indexedDB = idb.indexedDB
  t.teardown(() => { delete globalThis.indexedDB })
  const { createBackend } = await import('../src/media/peekPhotos.web.js')
  return { ...idb, backend: createBackend('entry-test') }
}

test('entry: a row bound to another identity answers false and stays', async (t) => {
  const { backend, data, txs } = await withIdb(t)
  const other = { ...ME, owner: CORE }
  t.is(await backend.setBinding(other), true)
  t.is(await backend.put(rowAt(1000), new Uint8Array(4).fill(7), other), true)
  txs.length = 0
  t.is(await backend.entry(NAME, ME), false, 'not handed out under another binding')
  t.is(await backend.get(NAME, ME), false, 'as get answers')
  t.is(await backend.entry(NAME, null), false, 'no binding never matches')
  t.ok(txs.every(([, mode]) => mode === 'readonly'), 'the read path wrote nothing')
  t.ok(data.meta.has(NAME) && data.bytes.has(NAME), 'the other identity keeps its row and bytes')
  const back = await backend.entry(NAME, other)
  t.alike(back.row, rowAt(1000), 'its own binding still reads it')
})

test('entry matches get for a present, an absent and an expired row, in one read-only transaction', async (t) => {
  const { backend, txs } = await withIdb(t)
  t.is(await backend.setBinding(ME), true)
  const old = { ...rowAt(1), name: 'peekPosts/' + B + '-' + CORE + '-2-1', start: 2 }
  t.is(await backend.put(rowAt(Date.now()), new Uint8Array(4).fill(7), ME), true)
  t.is(await backend.put(old, new Uint8Array(4).fill(9), ME), true)
  for (const [label, name, expired] of [['present', NAME, false], ['expired', old.name, true]]) {
    txs.length = 0
    const got = await backend.entry(name, ME)
    t.alike(txs, [[['binding', 'bytes', 'meta'], 'readonly']], label + ': one read-only transaction')
    t.alike(got.bytes, await backend.get(name, ME), label + ': the same bytes as get')
    t.ok(got.bytes instanceof Uint8Array && got.bytes.length === 4, label + ': bytes as a Uint8Array')
    t.is(got.row.name, name, label + ': with its row')
    t.is(got.row.savedAt === 1, expired, label + ': the backend does not judge age')
  }
  const absent = await backend.entry('peekPosts/none', ME)
  t.alike(absent, { row: null, bytes: null }, 'absent: no row and no bytes')
  t.is(await backend.get('peekPosts/none', ME), null, 'as get answers null')
})

test('a read through the store over IndexedDB opens one transaction and never lists', async (t) => {
  const { data, txs } = await withIdb(t)
  const { createBackend } = await import('../src/media/peekPhotos.web.js')
  const { createPeekPhotoStore } = await import('../src/media/peekPhotoStore.js')
  const clock = { t: 1000 * 24 * 60 * 60 * 1000 }
  const store = createPeekPhotoStore({ backend: createBackend('entry-store'), now: () => clock.t })
  t.is(await store.bind(ME), true)
  t.is(await store.put('peekPosts', B, desc(), new Uint8Array(4).fill(7)), true)
  txs.length = 0
  t.alike(await store.read('peekPosts', B, desc()), new Uint8Array(4).fill(7))
  t.alike(txs, [[['binding', 'bytes', 'meta'], 'readonly']], 'one read-only transaction, no getAll of the store')
  clock.t += 8 * 24 * 60 * 60 * 1000
  t.is(await store.read('peekPosts', B, desc()), null, 'too old')
  t.absent(data.meta.has(NAME), 'and removed')
})
