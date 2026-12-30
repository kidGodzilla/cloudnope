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
