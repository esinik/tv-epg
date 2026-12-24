// node --test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const p = (title, start, stop) => ({
  channel: 'x',
  title,
  start: `2026-12-24T${start}:00+00:00`,
  stop: `2026-12-24T${stop}:00+00:00`,
})

test('ikinci kaynak yalnızca boşluğu doldurur', () => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-'))
  const file = (name, programmes) => {
    writeFileSync(join(dir, name), JSON.stringify({ channels: [{ id: 'x', name: 'X' }], programmes }))
    return join(dir, name)
  }
  const out = join(dir, 'out.json')
  execFileSync('node', [
    'merge.mjs',
    out,
    file('a.json', [p('Lingo', '14:30', '16:00'), p('Haber', '16:00', '17:05')]),
    file('b.json', [
      p('Lingo (kaymış)', '14:45', '16:00'), // tekrar -> atılır
      p('Dizi', '17:00', '20:00'), // 5 dk çakışma -> kırpılır
      p('Gece', '20:00', '21:00'), // boşluk -> aynen girer
    ]),
  ])
  const got = JSON.parse(readFileSync(out, 'utf8')).programmes.map((x) => [x.title, x.start.slice(11, 16)])
  assert.deepEqual(got, [['Lingo', '14:30'], ['Haber', '16:00'], ['Dizi', '17:05'], ['Gece', '20:00']])
})
