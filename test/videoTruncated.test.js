// A saved video that will not play (videoDownloads.ts, VideoPlayer, ChatScreen)
//
// Reported with a photograph: a video headed "Saved on this device", showing
//
//     Couldn't play this video
//     java.io.EOFException
//
// EOFException is the player reaching the end of the file before the
// container said it should. The file is there, it is not empty, its header
// parses — and the frames it promises are missing. That is a truncated
// download.
//
// WHERE THE TRUNCATION SURVIVED. The finished-download path already refuses a
// short file: it compares the size against the Content-Length from a HEAD and
// deletes anything shorter. But that check only runs when downloadAsync
// RETURNS, and the ordinary way a download ends on these networks is that it
// does not — the app is killed, the phone restarts, Android reclaims the
// process. expo wrote straight to the FINAL path, so a partial file was left
// exactly where a finished one lives, and localUri adopted it on the next
// launch on nothing more than:
//
//     if (info.exists && info.size > 0) {
//       // A file left over from a previous run is still a finished download.
//
// AND IT COULD NOT RECOVER. Retry only bumped an attempt counter and replayed
// the same file. The bytes do not improve between attempts, so the video was
// unplayable for good, with a button on it promising otherwise.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NATIVE = path.join(__dirname, '..', 'native-app');
const read = f => fs.readFileSync(path.join(NATIVE, f), 'utf8');
const dl = read(path.join('src', 'videoDownloads.ts'));
const player = read(path.join('src', 'components', 'VideoPlayer.tsx'));
const chat = read(path.join('src', 'screens', 'ChatScreen.tsx'));

// These files explain the bug at length; a regex reading its own comments
// proves nothing.
const code = src => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
  .replace(/^\s*\/\/.*$/gm, ' ');
const dlCode = code(dl);
const playerCode = code(player);
const chatCode = code(chat);

const tests = [];
const test = (n, f) => tests.push({ n, f });

// ── A PARTIAL FILE CANNOT OCCUPY THE FINAL PATH ─────────────────────────────

test('the download is written beside the final file, not onto it', () => {
  // The whole prevention. A file at the final path is then complete by
  // construction — no size to compare, no network needed to tell.
  assert.match(dlCode, /function partPathFor\(url: string\): string/,
    'there is no separate path for a download in progress');
  const call = dlCode.slice(dlCode.indexOf('createDownloadResumable'));
  const args = call.slice(0, call.indexOf(')'));
  assert.match(args, /\bpart\b/, 'the download still writes straight to the final path');
  assert.doesNotMatch(args, /pathFor\(url\)/,
    'the download target is still the path a finished file lives at');
});

test('it is moved into place ONLY after it is checked', () => {
  const start = dlCode.slice(dlCode.indexOf('export async function start'));
  const body = start.slice(0, start.indexOf('\nexport '));
  const check = body.indexOf('downloadUsable(');
  const move = body.indexOf('moveAsync(');
  assert.ok(check > 0, 'the size and status check is gone');
  assert.ok(move > check,
    'the file is put in place before it is known to be complete');
  // And a failed move leaves nothing claiming to be a finished download.
  const after = body.slice(move);
  assert.match(after.slice(0, 400), /deleteAsync\(part/,
    'a move that fails leaves the part file behind');
});

test('a refused download leaves neither file behind', () => {
  // A 403 on an expired signed url writes an empty body. Both names have to
  // go, or the next launch adopts one of them.
  const start = dlCode.slice(dlCode.indexOf('export async function start'));
  const refused = start.slice(start.indexOf('!downloadUsable('));
  const block = refused.slice(0, refused.indexOf('return null;'));
  assert.match(block, /deleteAsync\(part/, 'the part file survives a refusal');
  assert.match(block, /deleteAsync\(pathFor\(url\)/,
    'an older file at the final path survives a refusal');
});

test('cancelling and removing take the part file too', () => {
  for (const fn of ['cancel', 'remove']) {
    const at = dlCode.indexOf(`export async function ${fn}(`);
    assert.ok(at > 0, `${fn} is gone`);
    const body = dlCode.slice(at, dlCode.indexOf('\nexport ', at + 10));
    assert.match(body, /deleteAsync\(partPathFor\(url\)/,
      `${fn} leaves a half-written file behind`);
  }
});

// ── AND A BROKEN ONE CAN BE THROWN AWAY ─────────────────────────────────────

test('RETRY ON A LOCAL FILE DISCARDS IT, instead of replaying it', () => {
  // The recovery, and the reason the reported video was stuck: the bytes do
  // not change between attempts, so retrying a truncated file fails the same
  // way every time.
  assert.match(playerCode, /onLocalBroken\?: \(item: VideoItem\) => void/,
    'the player cannot report that its local copy is unusable');
  const retry = playerCode.slice(playerCode.indexOf('s.retry'));
  const press = retry.slice(0, retry.indexOf('</TouchableOpacity>'));
  assert.match(press, /isLocal && item && onLocalBroken/,
    'Retry still replays the same local file');
  // Named for what it will do, because "Retry" on a file that cannot work is
  // a button that lies.
  assert.match(press, /Download again/,
    'the button still says Retry when it will re-download');
});

test('the player knows where the file came from', () => {
  // A local copy with no remote url is a dead end: nothing to re-fetch from.
  assert.match(playerCode, /remoteUrl\?: string/,
    'VideoItem carries no origin for a locally saved copy');
  // Only the places that build a NEW item, which is what `id:` marks. The
  // recovery handler re-sets the item by spreading the old one, so it
  // inherits the origin and would otherwise be counted as a construction
  // that forgot it — the first version of this assertion did exactly that
  // and failed on correct code.
  let built = 0, withOrigin = 0;
  for (const m of chatCode.matchAll(/setVideoItem\(\{/g)) {
    const block = chatCode.slice(m.index, m.index + 260);
    if (!/\bid:/.test(block)) continue;          // a spread, not a new item
    built++;
    if (/remoteUrl:/.test(block)) withOrigin++;
  }
  assert.ok(built >= 2, `expected the video open paths, found ${built}`);
  assert.strictEqual(withOrigin, built,
    `${built} video items are built and ${withOrigin} carry a remote url`);
});

test('the handler deletes the copy AND re-points at the server', () => {
  // Deleting alone would leave the player on a file:// path to nothing.
  const at = chatCode.indexOf('onLocalBroken={');
  assert.ok(at > 0, 'the player is mounted without the recovery handler');
  const body = chatCode.slice(at, chatCode.indexOf('/>', at));
  assert.match(body, /attachments\.remove\(it\.remoteUrl\)/,
    'the unusable copy is kept');
  assert.match(body, /setVideoItem\(\{ \.\.\.it, url: it\.remoteUrl \}\)/,
    'the player is left pointing at the file that was just deleted');
  assert.match(body, /if \(!it\.remoteUrl\) return;/,
    'an item with no origin would delete nothing and point nowhere');
});

let failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log(`  ok  ${n}`); }
  catch (e) { failed++; console.log(`  FAIL ${n}\n       ${e.message}`); }
}
if (failed) { console.log(`\n  ${failed} video-truncated test(s) failed`); process.exit(1); }
console.log(`  ${tests.length} video-truncated tests passed`);
