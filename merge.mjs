// Birden fazla turkey.json'ı tek dosyada birleştirir.
//
//   node merge.mjs out.json birincil.json [ikincil.json ...]
//
// Neden gerekli: tek başına tam olan kaynak yok (digiturk 21:00'de bitiyor, tvplus'ta
// beIN yok, Türksat 3 günlük). Mac'te üretilen birleşik veri data/digiturk.json
// olarak repoya işleniyor, CI onu taze Türksat verisiyle tamamlıyor.
//
// Öncelik soldan sağa: ilk dosya kazanır, sonrakiler yalnızca o kanalda BOŞ kalan
// zamanı doldurur. Eskiden yalnızca aynı başlangıç dakikası eleniyordu; kaynaklar
// birkaç dakika ayrışınca aynı program listede iki kez görünüyordu.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'

const args = process.argv.slice(2)
// --drop-past-days=N : bitişi N günden eski programları at (yerel dosyayı
// önceki koşumla birleştirirken geçmişin sonsuza kadar birikmesini engeller)
let dropPastDays = null
const outputAndInputs = args.filter((a) => {
  const m = /^--drop-past-days=(\d+)$/.exec(a)
  if (m) {
    dropPastDays = Number(m[1])
    return false
  }
  return true
})
const [outputPath, ...inputs] = outputAndInputs

if (!outputPath || inputs.length === 0) {
  console.error('kullanım: node merge.mjs <çıktı.json> <girdi1.json> [girdi2.json ...]')
  process.exit(1)
}

// İki kaynak aynı kanala farklı gerçek id verebiliyor (dsmart "cnbceuropeuk",
// digiturk "cnbce"). Alias tablosu bunları tek id'de toplar; olmazsa kanal
// listede iki kez görünür.
let aliases = {}
if (existsSync('channel-aliases.json')) {
  try {
    aliases = JSON.parse(readFileSync('channel-aliases.json', 'utf8'))
  } catch (err) {
    console.warn(`channel-aliases.json okunamadı: ${err.message}`)
  }
}
const overrides = existsSync('channels.overrides.json')
  ? JSON.parse(readFileSync('channels.overrides.json', 'utf8'))
  : {}
const alias = (id) => aliases[id] ?? id

/**
 * Programı kanalın mevcut akışındaki boşluğa sığdırır; yer yoksa null döner.
 * Kaynaklar arası birkaç dakikalık kaymada program atılmaz, kenarı kırpılır.
 */
const TOLERANCE = 15 * 60_000
function fitIntoGap(existing, p) {
  let start = Date.parse(p.start)
  let stop = Date.parse(p.stop)
  const [originalStart, originalStop] = [start, stop]
  for (const e of existing) {
    const eStart = Date.parse(e.start)
    const eStop = Date.parse(e.stop)
    if (eStop <= start || eStart >= stop) continue
    if (eStart <= start) start = eStop
    else stop = eStart
    if (start >= stop) return null
  }
  if (start - originalStart > TOLERANCE || originalStop - stop > TOLERANCE) return null
  // Dokunulmayan saatleri olduğu gibi bırak; kırpılanı aynı "+00:00" biçiminde yaz.
  const iso = (ms) => new Date(ms).toISOString().replace('.000Z', '+00:00')
  return {
    ...p,
    start: start === originalStart ? p.start : iso(start),
    stop: stop === originalStop ? p.stop : iso(stop),
  }
}

const channels = new Map()
const programmes = new Map() // kanal id -> program listesi
const stats = []

for (const path of inputs) {
  if (!existsSync(path)) {
    console.log(`${path}: yok, atlanıyor`)
    continue
  }

  let data
  try {
    data = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    // Bozuk bir yan dosya yüzünden yayın durmasın; birincil dosya zaten
    // check.mjs tarafından doğrulanıyor.
    console.warn(`${path}: okunamadı (${err.message}), atlanıyor`)
    continue
  }

  let newChannels = 0
  let newProgrammes = 0

  for (const c of data.channels ?? []) {
    if (!c?.id) continue
    const id = alias(c.id)
    const existing = channels.get(id)
    if (!existing) {
      channels.set(id, { ...c, id })
      newChannels++
    } else {
      // Eksik alanları doldur (logo/kategori bir kaynakta olmayabilir)
      existing.logo ??= c.logo ?? null
      existing.category ??= c.category ?? null
    }
  }

  const sorted = (data.programmes ?? [])
    .filter((p) => p?.channel && p.start && p.stop)
    .sort((a, b) => a.start.localeCompare(b.start))
  for (const p of sorted) {
    const channel = alias(p.channel)
    const fitted = fitIntoGap(programmes.get(channel) ?? [], p)
    if (!fitted) continue
    if (!programmes.has(channel)) programmes.set(channel, [])
    programmes.get(channel).push({ ...fitted, channel })
    newProgrammes++
  }

  stats.push(`${path}: +${newChannels} kanal, +${newProgrammes} program`)
}

if (dropPastDays !== null) {
  const cutoff = Date.now() - dropPastDays * 86_400_000
  let dropped = 0
  for (const [channel, list] of programmes) {
    const kept = list.filter((p) => (Date.parse(p.stop) || 0) >= cutoff)
    dropped += list.length - kept.length
    programmes.set(channel, kept)
  }
  if (dropped) console.log(`  ${dropped} eski program budandı (>${dropPastDays} gün)`)
}

// Programı olmayan kanalı yayınlama (uygulamada boş satır olarak görünür).
const withProgrammes = new Set([...programmes].filter(([, list]) => list.length).map(([id]) => id))
const channelList = [...channels.values()]
  .filter((c) => withProgrammes.has(c.id))
  .map((c) => ({ ...c, ...(overrides[c.id] ?? {}) }))
  .sort((a, b) => a.name.localeCompare(b.name, 'tr'))

const programmeList = [...programmes.values()]
  .flat()
  .filter((p) => withProgrammes.has(p.channel))
  .sort((a, b) => a.channel.localeCompare(b.channel) || a.start.localeCompare(b.start))

mkdirSync(dirname(outputPath), { recursive: true })
writeFileSync(
  outputPath,
  JSON.stringify({
    generatedAt: new Date().toISOString(),
    channels: channelList,
    programmes: programmeList,
  }),
  'utf8'
)

for (const line of stats) console.log('  ' + line)
console.log(`${outputPath}: ${channelList.length} kanal, ${programmeList.length} program`)
