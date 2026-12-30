import { saved } from './address.js'

const dash = document.getElementById('dash')
function offer() {
  const has = Boolean(saved())
  dash.className = has ? 'btn' : 'btn plain'
  dash.href = has ? '/go' : '/link'
}
offer()
addEventListener('pageshow', offer)

/* The pretend page */
const demo = document.getElementById('demo'), boom = document.getElementById('boom')
const all = document.getElementById('all'), back = document.getElementById('back')
const ads = [...demo.querySelectorAll('.ad')]
const left = () => ads.filter(a => !a.classList.contains('gone'))

function finish() {
  demo.classList.add('is-happy')
  all.hidden = true
  back.hidden = false
  boom.querySelectorAll('.tile').forEach(t => t.remove())
  ;['BUY NOW', 'AD', 'You won!', '50% OFF', 'AD', 'Click me', 'Hot deals', 'AD', 'Free!!', 'Subscribe'].forEach((text, i) => {
    const t = document.createElement('span')
    t.className = 'tile'
    t.setAttribute('aria-hidden', 'true')
    t.textContent = text
    t.style.left = `${i * 10 + 1}%`
    t.style.setProperty('--r', `${(i % 2 ? 1 : -1) * (120 + i * 30)}deg`)
    t.style.animationDelay = `${(i * 7 % 10) / 9}s`
    boom.prepend(t)
  })
  boom.showModal()
}
function nope(ad) {
  ad.classList.add('gone')
  ad.disabled = true
}

for (const ad of ads) {
  ad.disabled = false
  ad.addEventListener('click', () => {
    nope(ad)
    const rest = left()
    if (rest.length) rest.at(-1).focus({ preventScroll: true })
    else finish()
  })
}
all.hidden = false
all.addEventListener('click', () => { ads.forEach(nope); finish() })
back.addEventListener('click', () => {
  for (const ad of ads) { ad.classList.remove('gone'); ad.disabled = false }
  demo.classList.remove('is-happy')
  back.hidden = true
  all.hidden = false
  all.focus()
})
boom.querySelector('button').addEventListener('click', () => boom.close())
boom.addEventListener('close', () => back.focus({ preventScroll: true }))


/* The prompt for agents */
const copy = document.getElementById('copy'), copied = document.getElementById('copied')
copy.hidden = false
copy.addEventListener('click', async () => {
  const prompt = document.getElementById('prompt')
  // Emptied first, so a second copy is announced too.
  copied.textContent = ''
  try {
    await navigator.clipboard.writeText(prompt.textContent)
    copied.textContent = 'Copied. Now paste it into your agent.'
  } catch {
    getSelection().selectAllChildren(prompt)
    copied.textContent = 'That didn’t copy. The text is selected, so copy it yourself.'
  }
})

/* The nap */
const nap = document.getElementById('nap'), napTitle = document.getElementById('nap-title'), napText = document.getElementById('nap-text')
const napFor = document.getElementById('nap-for'), wake = document.getElementById('wake')
const awake = [napTitle.textContent, napText.textContent]
function rest(title, text, napping) {
  nap.classList.toggle('is-napping', napping)
  napTitle.textContent = title
  napText.textContent = text
  napFor.hidden = napping
  wake.hidden = !napping
  // The button just used is gone, so carry on from the title.
  napTitle.focus({ preventScroll: true })
}
for (const b of napFor.querySelectorAll('button')) {
  b.disabled = false
  b.addEventListener('click', () => {
    const until = new Date(Date.now() + b.dataset.min * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    rest(`Napping until ${until}`, 'Ads can get through right now.', true)
  })
}
wake.addEventListener('click', () => rest(...awake, false))

/* The pretend dashboard */
const log = document.getElementById('log'), find = document.getElementById('find'), said = document.getElementById('said')
const rows = [...log.children], tabs = [...document.querySelectorAll('#seg button')]
let show = ''
function filter() {
  const q = find.value.trim().toLowerCase()
  for (const r of rows) r.hidden = Boolean(show && r.dataset.show !== show) || !r.dataset.domain.includes(q)
  said.textContent = rows.every(r => r.hidden) ? 'Nothing matches.' : ''
}
for (const t of tabs) {
  t.disabled = false
  t.addEventListener('click', () => {
    show = t.dataset.show
    for (const x of tabs) x.setAttribute('aria-pressed', String(x === t))
    filter()
  })
}
find.disabled = false
find.value = ''
find.addEventListener('input', filter)
for (const r of rows) {
  const b = r.querySelector('button'), allow = r.dataset.show === 'blocked'
  b.disabled = false
  b.addEventListener('click', () => {
    const done = document.createElement('small')
    done.className = 'soft'
    done.tabIndex = -1
    done.textContent = allow ? 'Always allowed' : 'Always blocked'
    b.replaceWith(done)
    done.focus({ preventScroll: true })
    said.textContent = allow ? `${r.dataset.domain} is allowed.` : `${r.dataset.domain} gets a nope.`
  })
}
