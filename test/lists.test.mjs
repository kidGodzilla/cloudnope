import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { breaks, buildExtras, checkRegistry, download, isProtected, pack, parse, readSuffixes, split } from '../scripts/extras.mjs'

const PSL = `// test\ncom\nnet\norg\nuk\nco.uk\n*.ck\n!www.ck\ngithub.io\nорг\n${Array.from({ length: 5000 }, (_, i) => `zz${i}`).join('\n')}`
const suffixes = readSuffixes(PSL)
const entry = { id: 'games', title: 'Games', about: 'Games.', url: 'https://lists.example/games.txt', home: 'https://lists.example', licence: 'MIT', format: 'domains' }
const names = (count, tag = 'x') => Array.from({ length: count }, (_, i) => `${tag}${i}.example-${i}.net`)
const bases = { balanced: new Set(['ads.com']), strong: new Set(['ads.com', 'x1.example-1.net']) }
const web = pages => async url => {
  const page = pages[url]
  if (page instanceof Error) throw page
  return typeof page === 'string' ? new Response(page) : page ?? new Response('', { status: 404 })
}
const build = (text, { entries = [entry], from = {}, pages, ...more } = {}) => buildExtras({
  entries, bases, room: 14, suffixes, fetcher: web(pages ?? { [entry.url]: text }),
  published: async path => from.files?.has(path) ? JSON.parse(from.files.get(path)) : null, ...more,
})
const read = r => JSON.parse(r.files.get('manifest.json'))
const domains = (r, id = 'games', base = 'balanced') => read(r).lists.find(l => l.id === id).sets[base].chunks.flatMap(c => JSON.parse(r.files.get(`${id}/${c}.json`)).map(x => x.value)).sort()

test('the registry in this repo is valid, and mistakes in it are named', () => {
  checkRegistry(JSON.parse(readFileSync('blocklists.json', 'utf8')))
  const wrong = { id: 'Bad Id', title: '', about: 'x'.repeat(101), url: 'http://lists.example', home: 'javascript:alert(1)', licence: 'Proprietary', format: 'zip' }
  for (const [key, value] of Object.entries(wrong)) assert.throws(() => checkRegistry([{ ...entry, [key]: value }]), new RegExp(`${key}:`))
  assert.throws(() => checkRegistry([entry, entry]), /already used/)
  assert.throws(() => checkRegistry([{ ...entry, extra: 1 }]), /unknown field/)
})

test('reads plain, hosts and adblock lists', () => {
  assert.deepEqual(parse('# hi\n*.One.com # why\ntwo.com.\n\nпример.org\n', 'domains'), ['one.com', 'two.com', 'xn--e1afmkfd.org'])
  assert.deepEqual(parse('127.0.0.1 localhost\n::1 localhost\nfe80::1%lo0 localhost\n255.255.255.255 broadcasthost\n0.0.0.0 0.0.0.0\n0.0.0.0 one.com two.com # x\r\n', 'hosts'), ['one.com', 'two.com'])
  assert.deepEqual(parse('! hi\n||one.com^\n||two.com^$third-party\n||bad.com/path\nx.com##.ad\n||three.com^\n@@||three.com^\n', 'adblock'), ['one.com'])
  assert.throws(() => parse('<!doctype html>\n<p>Not found</p>', 'domains'), /no domains/)
  assert.throws(() => parse('0.0.0.0 one.com\n0.0.0.0 two.com', 'domains'), /no domains/)
  assert.throws(() => parse('one.com\nwhat is this\nand this', 'domains'), /make no sense/)
})

test('never blocks a TLD, a shared suffix or what people need to sign in and update', async () => {
  for (const d of ['com', 'co.uk', 'x.ck', 'github.io', 'xn--c1avg']) assert.ok(suffixes(d), d)
  for (const d of ['www.ck', 'one.co.uk', 'one.github.io']) assert.ok(!suffixes(d), d)
  for (const d of ['cloudflare.com', 'abc.cloudflare-gateway.com', 'cloudnope.sam.workers.dev', 'sam.workers.dev', 'sam.cloudflareaccess.com', 'cloudnope.com', 'raw.githubusercontent.com', 'github.com',
    'apple.com', 'idmsa.apple.com', 'accounts.google.com', 'google.com', 'www.google.com', 'microsoftonline.com', 'login.live.com', 'windowsupdate.com']) assert.ok(isProtected(d), d)
  // Trackers underneath are fair game, and so is anything that only looks alike.
  for (const d of ['metrics.apple.com', 'notapple.com', 'apple.com.evil.net', 'myworkers.dev']) assert.ok(!isProtected(d), d)
  assert.ok(breaks('workers.dev') && !breaks('evil.workers.dev'))
  const r = await build(['com', 'co.uk', 'github.io', 'apple.com', 'sam.workers.dev', '1.2.3.4', 'fine.co.uk', ...names(20)].join('\n'))
  assert.deepEqual(domains(r), ['fine.co.uk', ...names(20)].sort())
  assert.match(r.notes[0], /left out 4.*apple\.com/)
})

test('leaves out what the base list or a parent already blocks', async () => {
  const r = await build('ads.com\nbanner.ads.com\ngame.com\nwww.game.com\nx1.example-1.net')
  assert.deepEqual(domains(r), ['game.com', 'x1.example-1.net'])
  assert.deepEqual(domains(r, 'games', 'strong'), ['game.com'])
  assert.deepEqual(read(r).lists[0].sets.strong.count, 1)
  const all = read(await build('ads.com')).lists[0]
  assert.deepEqual(all.sets.balanced, { count: 0, chunks: [] })
})

test('splits into pieces that fit, and a small change touches one piece', async () => {
  const list = names(4000), first = await build(list.join('\n')), a = read(first).lists[0].sets.balanced.chunks
  assert.deepEqual(domains(first), [...list].sort())
  for (const c of a) assert.ok(JSON.parse(first.files.get(`games/${c}.json`)).length <= 1000)
  const same = read(await build(list.toReversed().join('\n'), { from: first })).lists[0].sets.balanced.chunks
  assert.deepEqual(same, a)
  const next = read(await build([...list, 'new.example.org'].join('\n'), { from: first })).lists[0].sets.balanced.chunks
  assert.equal(next.length, a.length)
  assert.equal(next.filter((c, i) => c !== a[i]).length, 1)
})

test('base lists keep the pieces they had before extras existed', () => {
  const { buckets } = split(['a.com', 'b.com', 'c.com', 'd.com', 'e.com'], 3)
  assert.deepEqual(buckets.map(b => pack(b).hash), ['0bee070fd98cfc13', '95f8523b2a84ce1f', '1cb93ee3cd800303'])
})

test('one broken source leaves the others alone, and keeps its own last good version', async () => {
  const two = { ...entry, id: 'other', url: 'https://lists.example/other.txt' }
  const good = { [entry.url]: names(1500).join('\n'), [two.url]: 'other.com' }
  const first = await build(null, { entries: [entry, two], pages: good })
  assert.deepEqual(first.problems, [])
  for (const bad of [new Error('no route'), '<html>gone</html>', '', undefined]) {
    const r = await build(null, { entries: [entry, two], pages: { ...good, [entry.url]: bad }, from: first })
    assert.match(r.problems[0], /^games: .*Kept the last good version/)
    assert.equal(r.problems.length, 1)
    assert.deepEqual(read(r).lists, read(first).lists)
    assert.deepEqual([...r.files.keys()].sort(), [...first.files.keys()].sort())
  }
  const never = await build(null, { entries: [entry, two], pages: { [two.url]: 'other.com' } })
  assert.match(never.problems[0], /games: HTTP 404\. Left out/)
  assert.deepEqual([read(never).lists.map(l => l.id), read(never).skipped], [['other'], ['games']])
  const blind = await build(null, { entries: [entry, two], pages: good, from: first, suffixes: undefined })
  assert.deepEqual(read(blind).lists, read(first).lists)
  assert.equal(blind.problems.length, 2)
  // Taken out of the registry on purpose, so it isn't kept.
  assert.deepEqual([read(await build(null, { entries: [two], pages: good, from: first })).lists.length, read(never).lists.length], [1, 1])
})

test('a sudden big change waits for a person', async () => {
  const first = await build(names(1000).join('\n'))
  for (const size of [2600, 300]) {
    const r = await build(names(size, 'y').join('\n'), { from: first })
    assert.match(r.problems[0], new RegExp(`from 1000 to ${size} domains`))
    assert.deepEqual(read(r).lists, read(first).lists)
    const yes = await build(names(size, 'y').join('\n'), { from: first, accept: ['games'] })
    assert.deepEqual([yes.problems, read(yes).lists[0].size], [[], size])
  }
  assert.deepEqual((await build(names(1200).join('\n'), { from: first })).problems, [])
  assert.match((await build(names(14500).join('\n'))).problems[0], /too big/)
})

test('downloads over https only, and only so much', async () => {
  const to = location => new Response(null, { status: 302, headers: { location } })
  const pages = { 'https://a.example/': to('/b'), 'https://a.example/b': 'hi', 'https://c.example/': to('http://a.example/b'), 'https://d.example/': to('https://d.example/') }
  assert.equal(await download('https://a.example/', web(pages)), 'hi')
  await assert.rejects(download('http://a.example/', web(pages)), /https/)
  await assert.rejects(download('https://c.example/', web(pages)), /https/)
  await assert.rejects(download('https://d.example/', web(pages)), /redirects/)
  await assert.rejects(download('https://e.example/', web({ 'https://e.example/': 'x'.repeat(5_000_001) })), /larger/)
})

test('pull requests are checked without secrets or write access', () => {
  const flow = readFileSync('.github/workflows/check-lists.yml', 'utf8').replace(/#.*/g, '')
  assert.match(flow, /pull_request:/)
  assert.match(flow, /permissions:\n {2}contents: read\n/)
  assert.doesNotMatch(flow, /pull_request_target|secrets\.|write/)
})
