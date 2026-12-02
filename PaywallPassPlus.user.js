// ==UserScript==
// @name            PaywallPassPlus
// @name:de         PaywallPassPlus
// @version         0.2.7
// @description     redirect to archive.is
// @description:de  Weiterleitung zu archive.is
// @icon            https://upload.wikimedia.org/wikipedia/commons/thumb/b/b1/Hybrid_Access_logo_alternative.svg/250px-Hybrid_Access_logo_alternative.svg.png
// @author          magotar
// @license         GPL-3.0-or-later

// @match           https://www.bazonline.ch/*
// @match           https://www.nzz.ch/*
// @match           https://www.abendblatt.de/*
// @match           https://rp-online.de/*
// @match           https://ga.de/*
// @match           https://www.heise.de/*
// @match           https://www.bild.de/*
// @match           https://www.badische-zeitung.de/*
// @match           https://www.spiegel.de/*
// @match           https://www.waz.de/*
// @match           https://www.zeit.de/*
// @match           https://www.berliner-zeitung.de/*
// @match           https://www.welt.de/*
// @match           https://www.freitag.de/*
// @match           https://www.faz.net/*
// @match           https://m.faz.net/*
// @match           https://www.sueddeutsche.de/*
// @match           https://sz-magazin.sueddeutsche.de/*
// @match           https://www.tagesspiegel.de/*
// @match           https://www.theverge.com/*
// @match           https://theverge.com/*
// @match           https://www.zerohedge.com/*
// @match           https://nytimes.com/*
// @match           https://www.nytimes.com/*
// @match           https://archive.today/*
// @match           https://archive.ph/*
// @match           https://archive.is/*
// @match           https://archive.fo/*
// @match           https://archive.li/*
// @match           https://archive.md/*
// @match           https://archive.vn/*
// @grant           GM.registerMenuCommand
// @grant           GM.xmlHttpRequest
// @grant           GM.getValue
// @grant           GM.setValue
// @connect         archive.today
// @connect         archive.ph
// @connect         archive.is
// @connect         archive.fo
// @connect         archive.li
// @connect         archive.md
// @connect         archive.vn
// @namespace https://greasyfork.org/users/1580381
// @downloadURL https://update.greasyfork.org/scripts/569764/PaywallPassPlus.user.js
// @updateURL https://update.greasyfork.org/scripts/569764/PaywallPassPlus.meta.js
// ==/UserScript==

/* global GM */
/* jshint asi: true, esversion: 8 */

(async function () {
  'use strict'

  const scriptName = 'PaywallPassPlus'

  // Preference order. archive.is goes last: it serves some browsers (seen in
  // Safari) an endless "spinner" tarpit page instead of the snapshot, while
  // archive.ph / archive.li serve the same snapshot fine.
  const hostnames = [
    'archive.ph',
    'archive.li',
    'archive.today',
    'archive.md',
    'archive.fo',
    'archive.vn',
    'archive.is'
  ]
  const archiveHostCacheKey = 'paywall_bypass_archive_host'
  const archiveHostCacheTtlMs = 10 * 60 * 1000

  // Cross-site storage (GM storage is shared by every page this script runs
  // on), used to hand the target URL from the news site to the archive page
  // and to remember mirrors that tarpit this browser.
  async function gmGet (key, fallback) {
    try {
      if (typeof GM !== 'undefined' && typeof GM.getValue === 'function') {
        const v = await GM.getValue(key)
        return v === undefined || v === null ? fallback : JSON.parse(v)
      }
    } catch (err) {}
    return fallback
  }

  async function gmSet (key, value) {
    try {
      if (typeof GM !== 'undefined' && typeof GM.setValue === 'function') {
        await GM.setValue(key, JSON.stringify(value))
      }
    } catch (err) {}
  }

  const badHostTtlMs = 60 * 60 * 1000

  async function getBadHosts () {
    const bad = await gmGet('badHosts', {})
    const now = Date.now()
    return Object.keys(bad).filter(h => now - bad[h] < badHostTtlMs)
  }

  async function markBadHost (hostname) {
    const bad = await gmGet('badHosts', {})
    bad[hostname] = Date.now()
    await gmSet('badHosts', bad)
  }

  // archive.today's tarpit: a blank page holding only a spinning GIF (and a
  // script that rewrites the address to "/"). It never goes anywhere.
  function isTarpitPage (doc) {
    const body = doc.body
    if (!body || doc.querySelector('#HEADER, form, a, iframe')) return false
    if ((body.innerText || '').trim() !== '') return false
    const imgs = body.querySelectorAll('img')
    return imgs.length === 1 && (imgs[0].getAttribute('src') || '').startsWith('data:image/')
  }

  function sleep (t) {
    return new Promise(resolve => setTimeout(resolve, t))
  }

  function getCachedArchiveHostname () {
    try {
      const raw = window.sessionStorage.getItem(archiveHostCacheKey)
      if (!raw) return null

      const cache = JSON.parse(raw)
      if (!cache || typeof cache.hostname !== 'string' || typeof cache.ts !== 'number') {
        return null
      }

      const isFresh = Date.now() - cache.ts < archiveHostCacheTtlMs
      const isKnownHost = hostnames.includes(cache.hostname)

      if (isFresh && isKnownHost) {
        return cache.hostname
      }
    } catch (err) {
      console.debug('No usable archive host cache', err)
    }

    return null
  }

  function setCachedArchiveHostname (hostname) {
    try {
      window.sessionStorage.setItem(archiveHostCacheKey, JSON.stringify({
        hostname,
        ts: Date.now()
      }))
    } catch (err) {
      console.debug('Cannot persist archive host cache', err)
    }
  }

  function clearCachedArchiveHostname () {
    try {
      window.sessionStorage.removeItem(archiveHostCacheKey)
    } catch (err) {
      console.debug('Cannot clear archive host cache', err)
    }
  }

  // Resolves to 'up', 'down' or 'unknown' and never hangs.
  // 'unknown' means the userscript manager itself couldn't run the request
  // (API missing, threw, or never called back - seen in some Safari managers),
  // in which case we just let the browser try the host directly.
  function checkAvailability (hostname, timeoutMs = 4000) {
    return new Promise(function (resolve) {
      let settled = false
      const finish = (result, detail) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        console.debug(`${scriptName}: ${hostname} -> ${result}`, detail ?? '')
        resolve(result)
      }
      const timer = window.setTimeout(() => finish('unknown', 'no callback'), timeoutMs)

      const onResponse = function (response) {
        const status = response && typeof response.status === 'number' ? response.status : 0
        if ((status >= 200 && status <= 400) || status === 429) {
          finish('up', status)
        } else {
          finish('down', status)
        }
      }

      try {
        if (typeof GM === 'undefined' || typeof GM.xmlHttpRequest !== 'function') {
          finish('unknown', 'GM.xmlHttpRequest unavailable')
          return
        }
        const ret = GM.xmlHttpRequest({
          url: `https://${hostname}/`,
          method: 'GET',
          timeout: timeoutMs - 500,
          headers: {
            Range: 'bytes=0-63'
          },
          onload: onResponse,
          ontimeout: onResponse,
          onerror: onResponse
        })
        // Some managers return a promise instead of (or as well as) using callbacks
        if (ret && typeof ret.then === 'function') {
          ret.then(r => { if (r && typeof r.status === 'number') onResponse(r) }, () => {})
        }
      } catch (err) {
        finish('unknown', err)
      }
    })
  }

  function showSpinner (msg) {
    let style = document.getElementById('check_host_style')
    if (!style) {
      style = document.head.appendChild(document.createElement('style'))
      style.setAttribute('id', 'check_host_style')
      style.textContent = `
        #check_host_spinner {
          position: fixed;
          background: #fff;
          height: 2.2em;
          top: 1em;
          left: 50%;
          transform: translate(-50%, 0);
          z-index: 1000;
          border-radius: 5px;
          border: 1px solid black;
          color: black;
          min-width: 7em;
          padding:3px;
        }
        #check_host_spinner .spinner-element {
          animation-duration: 1s;
          animation-iteration-count: infinite;
          animation-name: slide;
          animation-timing-function: linear;
          animation-direction: alternate-reverse;
          animation-play-state: running;
          background-color: #000;
          border-radius: 50%;
          border: 2px solid #fff;
          color: #fff;
          height: 1em;
          margin: auto;
          margin-left: 0;
          width: 1em;
          margin-top: -0.5em;
        }

        @keyframes slide {
          from {
            margin-left:0
          }
          to {
            margin-left:80%
          }
        }
      `
    }

    let div = document.getElementById('check_host_spinner')
    if (!div) {
      div = document.body.appendChild(document.createElement('div'))
      div.setAttribute('id', 'check_host_spinner')
      const text = div.appendChild(document.createElement('span'))
      text.setAttribute('id', 'check_host_text')
      const spinner = div.appendChild(document.createElement('div'))
      spinner.classList.add('spinner-element')
    }
    document.getElementById('check_host_text').innerHTML = msg || ''
    document.querySelector('#check_host_spinner .spinner-element').style.display = 'block'
  }

  function removeSpinner () {
    const div = document.getElementById('check_host_spinner')
    if (div) div.remove()
  }

  // Replaces the spinner with something the user can act on, so the page
  // never sits there spinning with no way out.
  function showMirrorLinks (url, intro) {
    showSpinner('')
    stopSpinner()
    const div = document.getElementById('check_host_spinner')
    const text = document.getElementById('check_host_text')
    div.style.height = 'auto'
    div.style.padding = '6px 10px'
    div.style.maxWidth = '90vw'
    div.style.fontFamily = 'system-ui, sans-serif'
    div.style.fontSize = '14px'
    text.textContent = ''
    text.appendChild(document.createTextNode(intro + ' '))
    hostnames.forEach((hostname, i) => {
      const a = text.appendChild(document.createElement('a'))
      a.href = `https://${hostname}/newest/${url}`
      a.textContent = hostname
      a.style.color = '#0645ad'
      a.style.marginRight = '0.6em'
      a.addEventListener('click', () => setCachedArchiveHostname(hostname))
    })
    const close = text.appendChild(document.createElement('a'))
    close.href = '#'
    close.textContent = '\u2715 stay here'
    close.style.color = '#900'
    close.addEventListener('click', ev => { ev.preventDefault(); removeSpinner() })
  }

  function stopSpinner () {
    const e = document.querySelector('#check_host_spinner .spinner-element')
    if (e) {
      e.style.display = 'none'
    }
  }

  function hasPaywallElements (doc, selectors) {
    return selectors.some(selector => doc.querySelector(selector))
  }

  function hasJsonLdPaywall (doc) {
    const scripts = doc.querySelectorAll('script[type="application/ld+json"]')
    for (const script of scripts) {
      const text = script.textContent || ''
      if (!text) continue

      // Many publishers expose hard/soft paywalls through schema.org metadata.
      if (/"isAccessibleForFree"\s*:\s*false/i.test(text)) {
        return true
      }
    }
    return false
  }

  function checkSitePaywall (doc, selectors) {
    return hasPaywallElements(doc, selectors) || hasJsonLdPaywall(doc)
  }

  function hostnameMatches (hostname, siteHostname) {
    if (!siteHostname) return false

    // Match leading-dot suffixes like `.faz.net`
    if (siteHostname.startsWith('.')) {
      return hostname.endsWith(siteHostname)
    }

    // Match prefix patterns like `archive.` for `archive.today`, `archive.ph`, ...
    if (siteHostname.endsWith('.')) {
      const exact = siteHostname.slice(0, -1)
      return hostname === exact || hostname.startsWith(siteHostname)
    }

    return hostname === siteHostname || hostname.endsWith(`.${siteHostname}`)
  }

  // Probe all mirrors at once instead of one after another, so a slow or
  // dead mirror can't hold the page hostage. Preference order wins among the
  // ones that answer in time.
  async function findArchiveHostname () {
    const badHosts = await getBadHosts()
    const candidates = hostnames.filter(h => !badHosts.includes(h))
    if (candidates.length === 0) return null

    const cachedHostname = getCachedArchiveHostname()
    if (cachedHostname && candidates.includes(cachedHostname)) return cachedHostname

    const results = await Promise.all(candidates.map(h => checkAvailability(h, 4000)))
    const up = candidates.find((h, i) => results[i] === 'up')
    if (up) {
      setCachedArchiveHostname(up)
      return up
    }
    // Couldn't probe (userscript manager quirk) - let the browser try
    if (results.includes('unknown')) return candidates[0]
    return null
  }

  async function archivePage (url) {
    showSpinner('archive')

    const workingHostname = await findArchiveHostname()

    if (!workingHostname) {
      showMirrorLinks(url, 'All archive.today mirrors look down (Cloudflare DNS / iCloud Private Relay can cause this). Try:')
      return
    }

    goToMirror(url, workingHostname)
  }

  // /newest/ jumps straight to the latest snapshot. If none exists yet, the
  // archive page offers to capture it (handled by the `archive.` site entry
  // below). replace() keeps the paywalled page out of history so the Back
  // button doesn't bounce you straight back into the redirect.
  async function goToMirror (url, hostname) {
    // Watchdog: if we're still on this page after a while, the mirror isn't
    // answering. Quietly mark it bad and move on to the next one.
    window.setTimeout(async () => {
      if (document.visibilityState === 'hidden') return
      window.stop()
      clearCachedArchiveHostname()
      await markBadHost(hostname)
      const badHosts = await getBadHosts()
      const next = hostnames.find(h => !badHosts.includes(h))
      if (next) {
        goToMirror(url, next)
      } else {
        showMirrorLinks(url, 'No archive.today mirror is responding. Try:')
      }
    }, 10000)

    // Let the archive page know what we were after, in case it gets tarpitted
    // and has to try another mirror (it can't read our URL otherwise).
    await gmSet('pending', { url, hostname, ts: Date.now() })

    document.location.replace(`https://${hostname}/newest/${url}`)
  }

  // Coming back via the Back button can restore this page from the
  // back/forward cache with the spinner still on it.
  window.addEventListener('pageshow', ev => {
    if (ev.persisted) removeSpinner()
  })

  // Not every userscript manager implements registerMenuCommand (e.g. the
  // Safari "Userscripts" app). Calling it unguarded throws and kills the
  // whole script before main() ever runs.
  if (typeof GM !== 'undefined' && typeof GM.registerMenuCommand === 'function') {
    GM.registerMenuCommand(scriptName + ' - Archive.today page', () => archivePage(document.location.href))
  }

  // On an archive mirror that served the tarpit: remember it as bad and move
  // on to the next mirror with the same article.
  async function escapeTarpit () {
    if (!hostnameMatches(document.location.hostname, 'archive.') || !isTarpitPage(document)) {
      return false
    }
    const here = document.location.hostname
    await markBadHost(here)
    const pending = await gmGet('pending', null)
    const badHosts = await getBadHosts()
    const next = hostnames.find(h => h !== here && !badHosts.includes(h))
    if (pending && Date.now() - pending.ts < 5 * 60 * 1000 && next) {
      await gmSet('pending', { url: pending.url, hostname: next, ts: Date.now() })
      document.location.replace(`https://${next}/newest/${pending.url}`)
    } else {
      showSpinner('')
      stopSpinner()
      document.getElementById('check_host_text').innerHTML =
        `${here} is stalling in this browser. Try <a href="https://archive.ph/">archive.ph</a> or <a href="https://archive.li/">archive.li</a>.`
    }
    return true
  }

  if (await escapeTarpit()) return

  let running = false
  let checking = false
  let firstRun = true

  async function main () {
    if (running || checking) {
      return
    }
    checking = true

    try {

      // {
      //   hostname: 'spiegel.de',
      //   check: (doc, win) => {},
      //   waitOnFirstRun: true, // optional: defaults to false
      //   action: (doc, win) => {}, // optional - defaults to `archivePage`
      // }

      const sites = [
        {
          hostname: 'bazonline.ch',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="metered"]',
              '[class*="plus"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'nzz.ch',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="nzzplus"]',
              '[class*="metered"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'ga.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="piano"]',
              '[data-area*="paywall"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'rp-online.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="piano"]',
              '[data-area*="paywall"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'bild.de',
          check: (doc) => {
            return doc.querySelector('ps-lefty-next-web')
          }
        },
        {
          hostname: 'badische-zeitung.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="bzplus"]',
              '[data-area*="paywall"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'heise.de',
          check: (doc) => {
            return doc.querySelector('.js-upscore-article-content-for-paywall')
          }
        },
        {
          hostname: 'waz.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="piano"]',
              '[data-qa*="paywall"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'berliner-zeitung.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="metered"]',
              '[class*="paid-content"]',
              '[data-area*="paywall"]'
            ])
          }
        },
        {
          hostname: 'welt.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="c-paywall"]',
              '[class*="o-paywall"]',
              '[data-testid*="paywall"]'
            ])
          }
        },
        {
          hostname: 'freitag.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && checkSitePaywall(doc, [
              '#paywall',
              '[id*="paywall"]',
              '[class*="paywall"]',
              '[class*="pluswall"]',
              '[class*="paid-content"]',
              '[data-area*="paywall"]'
            ])
          }
        },
        {
          hostname: 'spiegel.de',
          check: (doc) => {
            return doc.location.pathname.length > 1 && (
              doc.querySelector('[data-area="paywall"]') || (
                doc.querySelector('#Inhalt article header #spon-spplus-flag-l') &&
                    doc.querySelectorAll('article h2').length === 1
              )
            )
          }
        },
        {
          hostname: 'tagesspiegel.de',
          check: (doc) => {
            return doc.querySelectorAll('#paywall').length !== 0
          }
        },
        {
          hostname: 'zeit.de',
          check: (doc, win) => {
            return doc.location.pathname.length > 1 && (
              doc.querySelector('.zplus-badge__link') ||
                (doc.getElementById('paywall')?.childElementCount ?? 0) !== 0 ||
                ('k5aMeta' in win && win.k5aMeta.paywall === 'hard')
            )
          }
        },
        {
          hostname: '.faz.net',
          waitOnFirstRun: 6000,
          check: (doc) => {
            return doc.location.pathname.endsWith('.html') &&
                doc.querySelectorAll('.article [data-external-selector="header-title"]').length === 1 && ( // one heading -> article page
              doc.querySelector('[class*=atc-ContainerPaywall]') || // desktop
                    doc.querySelector('.wall.paywall') // desktop & mobile
            )
          }
        },
        {
          hostname: 'zerohedge.com',
          check: (doc, win) => {
            return doc.location.pathname.length > 1 && (
              doc.querySelector('[class*=PremiumOverlay] [class*=PremiumOverlay]') ||
                ('__NEXT_DATA__' in win && win.__NEXT_DATA__.props?.pageProps?.node?.isPremium === true)
            )
          }
        },
        {
          hostname: 'sz-magazin.sueddeutsche.de',
          check: (doc) => {
            return doc.location.search.includes('reduced=true') &&
                doc.querySelector('.articlemain__inner--reduced .paragraph--reduced')
          }
        },
        {
          hostname: 'sueddeutsche.de',
          check: (doc) => {
            return doc.location.search.includes('reduced=true') &&
                doc.querySelector('#sz-paywall iframe')
          }
        },
        {
          hostname: 'theverge.com',
          check: (doc) => {
            // Article URLs carry a numeric story id, e.g.
            // /news/812345/some-slug or /2024/5/1/24146123/some-slug.
            // Section/front pages (/, /tech, /reviews) don't, so they are left alone.
            return doc.location.hostname.endsWith('theverge.com') &&
              /\/\d{5,}(\/|$)/.test(doc.location.pathname)
          }
        },
        {
          hostname: 'nytimes.com',
          check: (doc) => {
            return doc.querySelectorAll('#gateway-content iframe').length === 1
          }
        },
        {
          // /newest/<url> redirects to the latest snapshot when one exists.
          // Still being on /newest/ once the page has loaded means there is
          // no snapshot yet, so start a capture instead.
          hostname: 'archive.',
          check: (doc) => {
            if (!/^\/newest\/https?:\/\//.test(doc.location.pathname)) return false
            // Leave the CAPTCHA page alone; once solved, archive reloads the
            // page and this runs again.
            if (doc.querySelector('#g-recaptcha, .g-recaptcha, iframe[src*="recaptcha"]')) return false
            // Some mirrors serve the snapshot itself at /newest/ without
            // redirecting - that's a hit, not a miss.
            if (doc.querySelector('#CONTENT, #SOLID, #HEADER form input[name="q"]')) return false
            return true
          },
          action: (doc, win) => {
            const target = doc.location.href.slice(
              doc.location.href.indexOf('/newest/') + '/newest/'.length
            )
            // Only auto-submit once per URL per tab, to avoid loops
            const key = `${scriptName}:submitted:${target}`
            try {
              if (win.sessionStorage.getItem(key)) return
              win.sessionStorage.setItem(key, '1')
            } catch (err) {}
            showSpinner('No snapshot yet - archiving')
            // ?run=1 makes archive.today start the capture right away
            doc.location.replace(`https://${doc.location.hostname}/?run=1&url=${encodeURIComponent(target)}`)
          }
        },
        {
          // Fallback: if the home page shows the submit form with ?url=,
          // fill it in and submit.
          hostname: 'archive.',
          check: (doc) => {
            return doc.location.search.includes('url=') &&
              doc.querySelector('form#submiturl [type=submit]')
          },
          action: (doc) => {
            const m = doc.location.search.match(/[?&]url=([^&]+)/)
            if (!m) return
            const target = decodeURIComponent(m[1])
            const startHref = doc.location.href
            const submit = () => {
              // archive.today already moved on by itself (run=1 worked)
              if (doc.location.href !== startHref) return
              const inputField = doc.querySelector('form#submiturl input#url')
              const submitButton = doc.querySelector('form#submiturl [type=submit]')
              if (submitButton && inputField) {
                inputField.value = target
                submitButton.click()
              }
            }
            // With ?run=1 archive.today should start the capture on its own;
            // only click submit ourselves if it hasn't after a few seconds.
            if (/[?&]run=1/.test(doc.location.search)) {
              window.setTimeout(submit, 3000)
            } else {
              submit()
            }
          }
        },
        {
          hostname: 'archive.',
          check: (doc, win) => {
            const input = doc.querySelector('#HEADER form input[name="q"]')
            if (!input || !input.value) return false

            let inputHostname
            try {
              const url = new URL(input.value)
              inputHostname = url.hostname
            } catch (err) {
              console.warn('Invalid URL in input:', input.value)
              return false
            }

            return sites.some(site =>
              site.hostname !== 'archive.' &&
                hostnameMatches(inputHostname, site.hostname) &&
                site.check(doc, win)
            )
          },
          action: (doc, win) => {
            // Redirect to history of this page, if there is also a paywall in this archive
            // Only redirect once for this session
            const key = doc.location.href
            const alreadyRedirected = win.sessionStorage.getItem(key)
            const historyLink = Array.from(doc.querySelectorAll('#HEADER form a'))
              .find(e => e.textContent.includes('history'))

            if (!alreadyRedirected && historyLink) {
              win.sessionStorage.setItem(key, '1')
              historyLink.click()
            }
          }
        }
      ]

      for (const site of sites) {
        if (hostnameMatches(document.location.hostname, site.hostname)) {
          const shouldWait = firstRun && site.waitOnFirstRun

          if (shouldWait) {
            // Wait a little the first time to let bypass-paywalls-firefox-clean do the job.
            firstRun = false
            await sleep(typeof site.waitOnFirstRun === 'number' ? site.waitOnFirstRun : 3000)
          }

          const result = await site.check(document, window)
          if (result) {
            running = true

            if (typeof site.action === 'function') {
              site.action(document, window)
            } else {
              await archivePage(document.location.href)
            }

            break
          }
        }
      }
      firstRun = false
    } finally {
      checking = false
    }
  }

  function watchForLatePaywalls (durationMs = 8000) {
    const root = document.documentElement
    if (!root) return

    let rerunTimeout = null
    const observer = new window.MutationObserver(() => {
      if (running) return

      if (rerunTimeout) {
        window.clearTimeout(rerunTimeout)
      }
      rerunTimeout = window.setTimeout(() => {
        void main()
      }, 250)
    })

    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true
    })

    window.setTimeout(() => {
      observer.disconnect()
      if (rerunTimeout) {
        window.clearTimeout(rerunTimeout)
      }
    }, durationMs)
  }

  await main()
  watchForLatePaywalls()
})()
