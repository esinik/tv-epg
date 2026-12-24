// digiturk'ün eksiklerini kapatan ek kaynaklar (digiturk 21:00'den sonrasını hiç vermiyor).
//
//   node fetch-extra.mjs <tvplus|turksat|bein> <çıktı.json>
//
// iptv-org grabber'ı yerine kendi isteğimiz, çünkü:
//   tvplus  -> grabber gün gün ve her istekte yeniden giriş yaparak çekiyor, site 503
//              veriyor. Tek girişle, kanal başına tek istekte 7 gün geliyor.
//   turksat -> grabber ayarı sitenin yeni JSON biçimini okuyamıyor; ayrıca site geçen
//              aydan kalma günleri de sunuyor, Last-Modified'a bakmak şart.
//   bein    -> grabber'da yok (beIN SPORTS'un resmî haftalık sayfası).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { XMLParser } from 'fast-xml-parser'

const DAY = 86_400_000
const DAYS = 7
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Türkiye yıl boyu UTC+3; gün 0 = bugün (TR). */
const trDate = (offset = 0) =>
  new Date(Date.now() + 3 * 3_600_000 + offset * DAY).toISOString().slice(0, 10)

/** TR yerel gün + "HH:mm" -> depodaki diğer dosyalarla aynı "+00:00" biçimi. */
const trToUtc = (date, time) => toUtc(`${date}T${time.slice(0, 5)}:00+03:00`)
const toUtc = (value) => new Date(value).toISOString().replace('.000Z', '+00:00')

/** convert.mjs'teki canonicalId ile aynı kural. */
const canonicalId = (raw) =>
  raw.trim().toLowerCase().replace(/@.*$/, '').replace(/\.(tr|com|net)$/, '').replace(/[\s._-]/g, '')

/** Ad karşılaştırması: "AKİT TV" / "Akit Tv" -> "akittv". */
const nameKey = (name) =>
  name
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i')
    .normalize('NFD')
    .replace(/[^a-z0-9]/g, '')

async function request(url, options = {}, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) })
      if (res.ok) return res
      throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      if (attempt >= tries) throw err
      await sleep(3000 * attempt)
    }
  }
}

function tvplusChannels() {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' })
  const xml = readFileSync(new URL('./local/tvplus.channels.xml', import.meta.url), 'utf8')
  return parser.parse(xml).channels.channel.map((c) => ({
    siteId: c['@_site_id'],
    id: canonicalId(c['@_xmltv_id'] || '') || nameKey(String(c['#text'])),
    name: String(c['#text']),
    logo: c['@_logo'] || null,
  }))
}

async function tvplus() {
  const base = 'https://izmaottvsc14.tvplus.com.tr:33207/EPG/JSON/'
  const post = (path, body, headers = {}) =>
    request(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  const auth = await post('Authenticate', {
    terminaltype: 'webtv',
    terminalvendor: '5.0',
    osversion: 'Win32',
    userType: '3',
    utcEnable: '1',
    timezone: 'Europe/Istanbul',
  })
  const cookie = auth.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')

  const stamp = (date) => `${date.replaceAll('-', '')}000000`
  const channels = []
  const programmes = []
  for (const { siteId, ...channel } of tvplusChannels()) {
    let items = []
    try {
      const res = await post(
        'PlayBillList',
        {
          type: '2',
          channelid: siteId,
          begintime: stamp(trDate(0)),
          endtime: stamp(trDate(DAYS)),
          isFillProgram: 1,
        },
        { cookie }
      )
      items = (await res.json()).playbilllist ?? []
    } catch (err) {
      console.warn(`  tvplus ${channel.name}: ${err.message}`)
    }
    channels.push({ ...channel, category: null })
    for (const p of items) {
      // "2026-12-25 01:20:00 UTC+03:00"
      const iso = (t) => toUtc(t.replace(' UTC', '').replace(' ', 'T'))
      programmes.push({
        channel: channel.id,
        title: p.name?.trim(),
        desc: null,
        start: iso(p.starttime),
        stop: iso(p.endtime),
        category: p.genres || null,
        image: null,
      })
    }
    await sleep(500)
  }
  return { channels, programmes }
}

async function turksat() {
  // Site kendi id'lerini kullanıyor; tvplus listesi ve digiturk verisindeki adlardan eşle.
  const ids = new Map(tvplusChannels().map((c) => [nameKey(c.name), c.id]))
  for (const c of JSON.parse(readFileSync('data/digiturk.json', 'utf8')).channels) {
    ids.set(nameKey(c.name), c.id)
  }
  const known = new Set(ids.values())
  const resolve = (name) => {
    const key = nameKey(name)
    if (TURKSAT_IDS[key]) return TURKSAT_IDS[key]
    if (ids.has(key)) return ids.get(key)
    return [key, `${key}tv`].find((k) => known.has(k))
  }

  const channels = new Map()
  const programmes = []
  const unmatched = new Set()
  for (let offset = 0; offset < DAYS; offset++) {
    const date = trDate(offset)
    let res
    try {
      res = await request(`https://www.turksatkablo.com.tr/userUpload/EPG/${date.slice(8)}.json`)
    } catch (err) {
      console.warn(`  turksat ${date}: ${err.message}`)
      continue
    }
    // Dosya adı yalnızca ayın günü: yenilenmemiş dosya geçen ayın yayınıdır.
    const modified = Date.parse(res.headers.get('last-modified') ?? '')
    if (!(Date.now() - modified < 4 * DAY)) continue

    const seen = new Set()
    for (const c of (await res.json()).k ?? []) {
      const id = resolve(c.n)
      if (!id) {
        unmatched.add(c.n)
        continue
      }
      if (seen.has(id)) continue // HD kopyası
      seen.add(id)
      channels.set(id, { id, name: c.n, logo: null, category: null })
      for (const p of c.p) {
        const title = p.b?.trim()
        if (!title || title === '-') continue // "-": dünden sarkan program
        const start = trToUtc(date, p.c)
        let stop = trToUtc(date, p.d)
        if (stop <= start) stop = toUtc(Date.parse(stop) + DAY)
        programmes.push({ channel: id, title, desc: null, start, stop, category: null, image: null })
      }
    }
  }
  if (unmatched.size) console.log(`  turksat eşleşmeyen (atlandı): ${[...unmatched].join(', ')}`)
  return { channels: [...channels.values()], programmes }
}

/** Adı bizdekinden farklı yazılan Türksat kanalları. */
const TURKSAT_IDS = {
  szc: 'sozcutv',
  ulusal1: 'ulusalkanal',
  aljazeeraarapca: 'aljazeeraqa',
}

async function bein() {
  const slugs = {
    beinsports: ['beinsports1', 'beIN SPORTS 1'],
    'beinsports-2': ['beinsports2', 'beIN SPORTS 2'],
    'beinsports-3': ['beinsports3', 'beIN SPORTS 3'],
    'beinsports-4': ['beinsports4', 'beIN SPORTS 4'],
    'bein-sports-haber': ['beinsportshaber', 'beIN SPORTS HABER'],
  }
  const weekdays = ['pazartesi', 'sali', 'carsamba', 'persembe', 'cuma', 'cumartesi', 'pazar']
  const channels = []
  const programmes = []
  for (const [slug, [id, name]] of Object.entries(slugs)) {
    channels.push({ id, name, logo: null, category: null })
    const items = []
    for (const day of weekdays) {
      try {
        const res = await request(`https://beinsports.com.tr/yayin-akisi/${slug}/${day}`)
        const json = /id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s.exec(await res.text())?.[1]
        const data = JSON.parse(json).props.pageProps.data
        for (const p of data.listTvGuides) {
          items.push({ title: p.name.trim(), start: trToUtc(data.event_date, p.event_time) })
        }
      } catch (err) {
        console.warn(`  bein ${slug}/${day}: ${err.message}`)
      }
      await sleep(300)
    }
    items.sort((a, b) => a.start.localeCompare(b.start))
    items.forEach((p, i) => {
      // Sitede bitiş saati yok: sıradaki programa kadar, arada boşluk varsa en çok 2 saat.
      const start = Date.parse(p.start)
      const next = Date.parse(items[i + 1]?.start ?? '')
      const stop = next - start <= 4 * 3_600_000 ? next : start + 2 * 3_600_000
      programmes.push({ channel: id, title: p.title, desc: null, start: p.start, stop: toUtc(stop), category: 'Spor', image: null })
    })
  }
  return { channels, programmes }
}

const [, , source, outputPath] = process.argv
const fetchSource = { tvplus, turksat, bein }[source]
if (!fetchSource || !outputPath) {
  console.error('kullanım: node fetch-extra.mjs <tvplus|turksat|bein> <çıktı.json>')
  process.exit(1)
}

const { channels, programmes } = await fetchSource()
const valid = programmes.filter((p) => p.title && p.stop > p.start)
mkdirSync(dirname(outputPath), { recursive: true })
writeFileSync(
  outputPath,
  JSON.stringify({ generatedAt: new Date().toISOString(), channels, programmes: valid }),
  'utf8'
)
const filled = new Set(valid.map((p) => p.channel)).size
console.log(`${outputPath}: ${filled}/${channels.length} kanal, ${valid.length} program`)
if (!valid.length) process.exit(1)
