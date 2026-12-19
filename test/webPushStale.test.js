// Notifications on the laptop for messages read hours ago
// (webPush.js, public/sw.js, server.js)
//
// Reported: the web version raises old notifications on a laptop, for
// messages that have already been seen.
//
// A push service QUEUES. A push for a browser that is asleep, closed or
// offline is held and delivered when it comes back, and this server asked
// for it to be held for TWENTY-FOUR HOURS — so a laptop opened in the
// morning was handed the previous evening, every message long since read on
// the phone.
//
// THIS WAS ALREADY DIAGNOSED ONCE. notify.js carries the whole analysis, for
// Firebase, under the heading "A notification for a message from hours ago",
// and the fix: an hour's lifetime, plus a wider staleness check on the
// device as a backstop. It even names the paths that backstop exists for —
// "Web Push and Najva, which queue on their own terms".
//
// Web Push, the first path named, applied neither half. The lifetime was a
// day, and the service worker drew whatever arrived however old, because
// nothing in the payload said how old it was. The rule was written down, and
// the path it was written for was the one that never used it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const webPush = require(path.join(ROOT, 'webPush'));
const notify = require(path.join(ROOT, 'notify'));
const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
const wpSrc = fs.readFileSync(path.join(ROOT, 'webPush.js'), 'utf8');
const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

const code = src => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/^\s*\/\/.*$/gm, ' ');
const swCode = code(sw);
const wpCode = code(wpSrc);
const srvCode = code(srv);

const tests = [];
const test = (n, f) => tests.push({ n, f });

// ── THE LIFETIME THE PUSH SERVICE ENFORCES ──────────────────────────────────

test('a web push does not outlive a Firebase one', () => {
  // Two copies of a lifetime is how one ends up a day long while the other
  // is an hour, which is exactly what happened.
  assert.strictEqual(webPush.DEFAULT_TTL_MS, notify.PUSH_TTL_MS,
    'web push has its own lifetime again, separate from the one notify.js reasons about');
  assert.doesNotMatch(wpCode, /TTL: 60 \* 60 \* 24/,
    'the 24-hour lifetime is still hard-coded');
  assert.match(wpCode, /TTL: Math\.round\(ttlMs \/ 1000\)/,
    'the lifetime sent is not the one computed');
});

test('a call keeps its own short lifetime on the web too', () => {
  // A ring delivered an hour after the caller gave up is worse than no ring.
  assert.strictEqual(webPush.ttlMsFrom('45s'), 45000);
  // The server has to actually pass it: deliverPush had the options in hand
  // and gave them only to Firebase.
  const fn = srvCode.slice(srvCode.indexOf('async function deliverPush'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /sendWebPushToUsers\(userIds, title, body, data, android\)/,
    'web push is still sent without the caller\'s options, so a call gets the default');
});

test('an unusable lifetime falls back rather than silencing anything', () => {
  // notify.js states the principle: being wrong one way costs a notification
  // nobody needed, the other way is silence, and silence looks like the app
  // being broken.
  for (const bad of [undefined, null, '', 'nonsense', 0, -5, '0s', {}, NaN]) {
    assert.strictEqual(webPush.ttlMsFrom(bad), webPush.DEFAULT_TTL_MS,
      `${JSON.stringify(bad)} should fall back to the default lifetime`);
  }
  assert.strictEqual(webPush.ttlMsFrom(1234), 1234, 'a plain number of ms is honoured');
});

// ── AND THE BACKSTOP ON THE DEVICE ──────────────────────────────────────────

test('the payload says when it was sent', () => {
  const p = JSON.parse(webPush.payloadFor('t', 'b', { roomId: 7 }));
  assert.ok(Number.isFinite(p.sentAt) && p.sentAt > 0,
    'nothing in the payload says how old the push is');
  assert.ok(Math.abs(Date.now() - p.sentAt) < 5000, 'the stamp is not the send time');
  // An explicit one wins, so a held push is judged from when the message was
  // sent rather than when it was finally let go.
  const held = JSON.parse(webPush.payloadFor('t', 'b', { sentAt: 1000 }));
  assert.strictEqual(held.sentAt, 1000);
});

test('THE SERVICE WORKER REFUSES A STALE PUSH', () => {
  assert.match(swCode, /function pushIsStale\(/,
    'the service worker still draws whatever arrives, however old');
  assert.match(swCode, /if \(pushIsStale\(d\.sentAt, Date\.now\(\)\)\) return;/,
    'the check exists but nothing calls it');
  // Before the notification is built, or it is not a check.
  const at = swCode.indexOf('pushIsStale(d.sentAt');
  const show = swCode.indexOf('showNotification');
  assert.ok(at > 0 && show > at, 'the notification is shown before its age is judged');
});

test('…and fails OPEN on anything it cannot judge', () => {
  // Run the service worker's own function, not a copy of it: a second
  // implementation in a test proves only that the test is self-consistent.
  const m = /function pushIsStale\(sentAt, now\) \{([\s\S]*?)\n\}/.exec(sw);
  assert.ok(m, 'pushIsStale is gone or changed shape');
  const STALE = 6 * 60 * 60 * 1000;
  const fn = new Function('sentAt', 'now', `const STALE_PUSH_MS = ${STALE};` + m[1]);
  const now = 1_000_000_000_000;
  // Unstamped, unreadable, or a clock that disagrees: show it.
  for (const bad of [undefined, null, 0, -1, 'x', NaN]) {
    assert.strictEqual(fn(bad, now), false,
      `${JSON.stringify(bad)} must not suppress a notification`);
  }
  assert.strictEqual(fn(now, 'nonsense'), false, 'an unreadable clock must not suppress');
  // Fresh, and a little in the future (a clock slightly ahead): show it.
  assert.strictEqual(fn(now, now), false);
  assert.strictEqual(fn(now + 60_000, now), false, 'a clock an hour fast must still notify');
  // Genuinely old: do not.
  assert.strictEqual(fn(now - STALE - 1, now), true, 'last night is still drawn');
  assert.strictEqual(fn(now - STALE + 1, now), false, 'just inside the window is refused');
});

test('the window is far wider than the lifetime, on purpose', () => {
  // The two numbers are judged against different clocks. If the device used
  // the server's one hour, a laptop an hour fast would refuse every
  // notification it was ever sent — a silence caused by the fix for lateness.
  const m = /const STALE_PUSH_MS = ([^;]+);/.exec(sw);
  assert.ok(m, 'the staleness window is gone');
  const window = Function(`return ${m[1]}`)();
  assert.ok(window >= 4 * notify.PUSH_TTL_MS,
    `the device window (${window}ms) is too close to the server lifetime (${notify.PUSH_TTL_MS}ms) to absorb clock drift`);
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log(`  ok  ${n}`); }
  catch (e) { failed++; console.log(`  FAIL ${n}\n       ${e.message}`); }
}
if (failed) { console.log(`\n  ${failed} web-push-stale test(s) failed`); process.exit(1); }
console.log(`  ${tests.length} web-push-stale tests passed`);
