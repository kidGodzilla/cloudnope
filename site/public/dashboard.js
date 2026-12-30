// Runs /link, /go and /setup.
import { clean, saved, save, forget } from './address.js'

const page = document.body.dataset.page
const view = document.getElementById('view')
const target = origin => origin + (page === 'setup' ? '/setup' : '')

// Addresses come from outside, so they are only ever added as text.
function h(tag, props, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else el.setAttribute(k, v)
  }
  el.append(...kids.filter(Boolean))
  return el
}
const btn = (text, onclick, cls = '') => h('button', { type: 'button', class: cls, onclick }, text)
const link = (text, href, cls = '') => h('a', { href, class: `btn ${cls}` }, text)
const addresses = (...pairs) => h('dl', { class: 'addresses' }, ...pairs.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v))))

let drawn = false
function show(title, ...kids) {
  const head = h('h1', { tabindex: '-1' }, title)
  view.replaceChildren(head, ...kids.filter(Boolean))
  if (drawn) head.focus()
  drawn = true
}
const mood = happy => document.body.classList.toggle('is-happy', happy)
const dropHash = () => history.replaceState(null, '', location.pathname)

function form(error) {
  mood(false)
  const input = h('input', { id: 'address', type: 'text', inputmode: 'url', autocomplete: 'url', autocapitalize: 'off', spellcheck: 'false', placeholder: 'cloudnope.you.workers.dev', 'aria-describedby': 'hint' })
  const problem = h('p', { class: 'err', role: 'alert' }, error ?? '')
  problem.hidden = !error
  show(page === 'setup' ? 'Set up this device' : 'Where’s your dashboard?',
    h('p', { id: 'hint' }, 'Enter the address you got when you installed CloudNope. It’s saved only in this browser.'),
    h('form', { novalidate: '', onsubmit: e => {
      e.preventDefault()
      const next = clean(input.value, true)
      if (next) return accept(next)
      problem.textContent = 'That won’t work. Enter an https address, without a username or password.'
      problem.hidden = false
      input.setAttribute('aria-invalid', 'true')
      input.focus()
    } }, h('label', {}, 'Dashboard address', input), problem,
    h('button', { class: 'main big' }, { link: 'Save', go: 'Save and open', setup: 'Save and set up' }[page])),
    link('I don’t have one yet', '/', 'plain'))
}

// A typed address is saved by the click, unless it would replace another one.
function accept(next) {
  const old = saved()
  return old && old !== next ? confirm(next) : keep(next)
}

function confirm(next) {
  mood(false)
  const old = saved()
  show('Save this as your dashboard?',
    old ? addresses(['Saved now', old], ['New', next]) : addresses(['New', next]),
    h('p', {}, 'Only save it if it’s yours. It stays in this browser.'),
    h('div', { class: 'row' }, btn(old ? 'Replace' : 'Save', () => keep(next), 'main big'), btn(old ? 'Keep the old one' : 'Don’t save', () => { dropHash(); start() }, 'big')))
}

function keep(next) {
  dropHash()
  const ok = save(next)
  if (page !== 'link') return location.assign(target(next))
  if (ok) return mine('Saved')
  mood(false)
  show('This browser won’t save it', h('p', {}, 'Bookmark your dashboard instead.'), link('Open dashboard', next, 'main big'))
}

function mine(title = 'Your dashboard') {
  mood(true)
  const now = saved()
  show(title, addresses(['Saved in this browser', now]),
    h('div', { class: 'row' }, link('Open dashboard', now, 'main big'), link('Set up this device', now + '/setup', 'big')),
    h('div', { class: 'row' }, btn('Change address', () => form(), 'plain'), btn('Forget address', () => { forget(); form() }, 'plain')))
}

function start() {
  const old = saved()
  if (page !== 'link') return old ? location.replace(target(old)) : form()
  const hash = location.hash.slice(1)
  if (!hash) return old ? mine() : form()
  let text = hash
  if (/^https%3a/i.test(hash)) try { text = decodeURIComponent(hash) } catch { /* Left as it is, and refused. */ }
  const next = clean(text)
  if (!next) { dropHash(); return form('That link doesn’t hold a safe address. Enter yours instead.') }
  return next === old ? mine() : confirm(next)
}

// Browsers keep separate storage for www, so everyone uses the same address.
if (location.hostname === 'www.cloudnope.com') location.replace('https://cloudnope.com' + location.pathname + location.hash)
else {
  addEventListener('hashchange', start)
  if (page === 'link') addEventListener('storage', start)
  start()
}
