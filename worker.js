// The site is static, with one exception: /buy has to state the price, and it
// has to state it even when JavaScript never runs.
//
// /terms says "The buy page states the price you pay, including delivery,
// before you commit." The offer itself lives in the cloud (price, stock, the
// included period) so it can change without a site deploy, which left the
// static page with nothing true to say until a fetch came back. So the worker
// fetches the offer and fills the page in before it is sent.
//
// The markup ships in its closed state: no price, ordering disabled. Opening it
// is something only a successful offer lookup does, here or in buy.js. If the
// cloud is unreachable the page stays closed, which is the honest answer.

const OFFER_TTL = 60; // seconds; the price moves rarely, stock can move fast

const money = (pence, currency) => {
  try {
    return new Intl.NumberFormat('en-GB', {
      style: 'currency', currency: currency || 'GBP',
      minimumFractionDigits: pence % 100 === 0 ? 0 : 2,
    }).format(pence / 100);
  } catch (e) {
    return '£' + (pence / 100).toFixed(pence % 100 === 0 ? 0 : 2);
  }
};

const OPEN_NOTE =
  'Payment is handled by Stripe. You’ll give your delivery address there.';
const CLOSED_NOTES = {
  soldout: 'This batch has gone. Reply to the email and we’ll hold you a place in the next one.',
  unavailable: 'Ordering isn’t open yet. You’re on the list, and we’ll email you the moment it is.',
};

const setText = (value) => ({ element: (el) => el.setInnerContent(value) });
const unhide = () => ({ element: (el) => el.removeAttribute('hidden') });
const hide = () => ({ element: (el) => el.setAttribute('hidden', '') });
const enable = () => ({ element: (el) => el.removeAttribute('disabled') });
const setAttr = (name, value) => ({ element: (el) => el.setAttribute(name, value) });

async function renderBuy(request, env, ctx) {
  const page = await env.ASSETS.fetch(new Request(new URL('/buy', request.url), {
    headers: request.headers,
  }));
  if (!page.ok) return page;

  const base = env.OFFER_URL || 'https://dashboard.sparky-box.com/offer';
  let offer = null;
  try {
    const res = await fetch(base, {
      headers: { Accept: 'application/json' },
      cf: { cacheTtl: OFFER_TTL, cacheEverything: true },
    });
    if (res.ok) offer = await res.json();
  } catch (e) {
    // Leave `offer` null: the page stays in its shipped, closed state.
  }

  const html = new HTMLRewriter();
  // Headers first: a page whose body depends on a live lookup must not be
  // cached as though it were a static asset.
  const headers = new Headers(page.headers);
  headers.set('Cache-Control', 'no-cache');
  headers.delete('Content-Length');
  headers.delete('ETag');

  if (!offer) return new Response(page.body, { status: page.status, headers });

  if (offer.included_months > 0) {
    html.on('[data-offer-months]', setText(String(offer.included_months)));
    html.on('[data-offer-row]', unhide());
  }
  if (offer.price_pence > 0) {
    html.on('#offer-figure', setText(money(offer.price_pence, offer.currency)));
    html.on('#offer-price', unhide());
  }

  const closed = !offer.available ? 'unavailable'
    : offer.units_left <= 0 ? 'soldout'
    : null;

  if (closed) {
    html.on('#offer-state', setText(closed === 'soldout' ? 'Sold out' : 'Not on sale yet'));
    html.on('#order-status-text', setText(CLOSED_NOTES[closed]));
  } else {
    html.on('#offer', setAttr('data-state', 'open'));
    html.on('#offer-state', hide());
    html.on('#order-email', enable());
    html.on('#order-submit', enable());
    html.on('#order-status-text', setText(OPEN_NOTE));
  }

  return html.transform(new Response(page.body, { status: page.status, headers }));
}

// How many people the email actually brought here. Opens are not it: open
// tracking needs a pixel per recipient, misses every plain-text reader, and is
// pre-fetched by mail clients that have not shown the message to anybody. An
// arrival is a real act by a real person.
//
// Counted here rather than in the page so it works with JavaScript off, and
// fire-and-forget so the page never waits on it: a page that failed because a
// counter was down would be a bad trade for a statistic. What leaves here is the
// campaign name we wrote into our own link, and nothing about who clicked it --
// no address, no token, no cookie -- which is what /privacy promises.
function countArrival(url, env, ctx) {
  const campaign = url.searchParams.get('utm_campaign');
  if (!campaign || !ctx || typeof ctx.waitUntil !== 'function') return;
  const base = env.CLOUD_URL || 'https://dashboard.sparky-box.com';
  ctx.waitUntil(
    fetch(base + '/campaign-visit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        campaign,
        source: url.searchParams.get('utm_source'),
        medium: url.searchParams.get('utm_medium'),
      }),
    }).catch(() => {}),
  );
}

// Marketing email links its unsubscribe at sparky-box.com rather than at the
// dashboard, because a link whose domain matches the sending domain is both
// easier to trust and better regarded by spam filters -- and deliverability is
// the whole point of sending from our own domain. Only the cloud can record an
// opt-out, so this hands the request straight over.
//
// Method, query and body are passed through untouched: the GET renders the
// confirmation page and the POST is what actually opts someone out, including
// the one-click POST that Gmail and Outlook send from their own unsubscribe
// control. Dropping either would leave a dead link in every message.
async function proxyUnsubscribe(request, env) {
  const url = new URL(request.url);
  const target = new URL('/unsubscribe' + url.search, env.CLOUD_URL || 'https://dashboard.sparky-box.com');

  // Only the headers the endpoint needs. Forwarding the visitor's whole header
  // set would send site cookies to a different origin for no reason.
  const headers = new Headers();
  const contentType = request.headers.get('content-type');
  if (contentType) headers.set('content-type', contentType);
  const accept = request.headers.get('accept');
  if (accept) headers.set('accept', accept);

  let res;
  try {
    res = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
      redirect: 'manual',
    });
  } catch (e) {
    // An unsubscribe that fails silently is the one failure that costs a
    // sending domain its reputation, so say what to do instead.
    return new Response(
      'We could not process that just now. Please email hello@sparky-box.com and we will take you off the list by hand.',
      { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  const out = new Response(res.body, res);
  // Never cached: the page differs per token and the POST changes state.
  out.headers.set('cache-control', 'no-store');
  out.headers.set('x-robots-tag', 'noindex');
  return out;
}

// /homelab was the positioning test's variant URL. It won, so its copy is now
// the homepage; the old URL is kept alive because the ads, the emails and
// anything anyone bookmarked still point at it.
const GONE_TO_ROOT = new Set(['/homelab', '/homelab/']);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (GONE_TO_ROOT.has(url.pathname)) {
      // 301: the move is permanent, and search engines should pass on whatever
      // the old URL earned rather than keep indexing a page that no longer exists.
      return Response.redirect(new URL('/' + url.search, url).toString(), 301);
    }
    if (url.pathname === '/buy') {
      countArrival(url, env, ctx);
      return renderBuy(request, env, ctx);
    }
    if (url.pathname === '/unsubscribe') {
      return proxyUnsubscribe(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
