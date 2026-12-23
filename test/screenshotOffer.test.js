// ── The screenshot offer, as wired into the chat ────────────────────────────
//
// screenshots.test.js covers the deciding. This covers whether the decision is
// ever reached and what is done with it — a correct rule that nothing calls is
// the same as no feature, and it would pass every test in that file.
//
// Two of these guard things that are not about screenshots at all:
//
//   • the check must never ASK for permission. A prompt that appeared because
//     a conversation was opened would be unexplainable, and a "no" there is
//     remembered against the gallery picker, which is the feature people
//     actually need;
//
//   • it must ask about PHOTOS only. The default asks about audio and video
//     too, so somebody who granted pictures and nothing else — a choice
//     Android 13 offers — would read as having refused.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NAT = path.join(__dirname, '..', 'native-app');
const CHAT = fs.readFileSync(path.join(NAT, 'src', 'screens', 'ChatScreen.tsx'), 'utf8');
const COMPOSER = fs.readFileSync(path.join(NAT, 'src', 'components', 'Composer.tsx'), 'utf8');

const tests = [];
const test = (n, f) => tests.push({ n, f });

/**
 * findScreenshot's body, which is where every decision below is made.
 *
 * Found by its NAME and then read by matching braces, not by matching its
 * argument list. Spelling the parameters into the pattern is a trap this
 * project has been caught by before: adding one is a perfectly ordinary change
 * — `since` was added for the shutter path — and it turned every check in this
 * file vacuous at a stroke. The guard below is what caught it, and it should
 * not have had anything to catch.
 */
function body(name) {
  const at = CHAT.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `could not find ${name} — every check on it would be vacuous`);
  // The opening brace of the BODY, which is not simply the next brace along:
  // findScreenshot returns Promise<{ id: string; … } | null>, and taking the
  // first `{` handed back that type instead of the function — passing the
  // name check and making every assertion below meaningless. So braces seen
  // inside a type argument are skipped over.
  let open = -1;
  let angle = 0;
  for (let i = CHAT.indexOf('(', at); i < CHAT.length; i++) {
    const c = CHAT[i];
    if (c === '<') angle++;
    // Not the `>` of an arrow in a function type.
    else if (c === '>' && CHAT[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (c === '{') {
      if (angle === 0) { open = i; break; }
      i = match(i);
    }
  }
  assert.ok(open > at, `${name} has no body`);
  const end = match(open);
  const text = CHAT.slice(open + 1, end);
  // The failure above, caught rather than described: a type literal is one
  // line, a function body in this file never is.
  assert.ok(text.includes('\n'), `${name}'s body came back as a single line — the wrong braces were matched`);
  return text;
}

/** The index of the `}` closing the `{` at `from`. */
function match(from) {
  let depth = 0;
  for (let i = from; i < CHAT.length; i++) {
    if (CHAT[i] === '{') depth++;
    else if (CHAT[i] === '}' && --depth === 0) return i;
  }
  assert.fail('unbalanced braces');
}

function check() {
  return body('findScreenshot');
}

test('THE AUTOMATIC LOOK NEVER ASKS FOR PERMISSION', () => {
  // A prompt that appeared because a conversation was opened is
  // unexplainable, and a "no" given to it is then remembered against the
  // gallery picker — the feature people actually need.
  const auto = /async function checkScreenshot\(\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(auto, 'could not find checkScreenshot');
  assert.ok(/findScreenshot\(false\)/.test(auto[1]),
    'the look that runs on every resume is allowed to raise a permission prompt');
  assert.ok(!/requestPermissionsAsync/.test(auto[1]), 'it asks for permission directly');
});

test('…AND ONLY A TAP ON PASTE MAY ASK', () => {
  // Which is the one moment a prompt about pictures answers something the
  // person just did. Without this route the offer would only ever reach
  // people who had granted the permission for some other reason — and on
  // Android 13 the photo picker needs none, so that is far from everybody.
  const fn = check();
  assert.ok(/mayAsk\s*\n?\s*\? await MediaLibrary\.requestPermissionsAsync\(false, \['photo'\]\)/.test(fn),
    'nothing can ever ask for permission, so a phone that has not granted it can never offer a screenshot');
  assert.ok(/: await MediaLibrary\.getPermissionsAsync\(false, \['photo'\]\)/.test(fn),
    'the look that may not ask has no way to check');
  const paste = /async function pasteFromClipboard\(\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(paste, 'could not find pasteFromClipboard');
  assert.ok(/findScreenshot\(true\)/.test(paste[1]),
    'tapping Paste with an empty clipboard still just says there is nothing to paste');
  assert.ok(/stageScreenshot\(found\)/.test(paste[1]), 'the screenshot it finds is not attached');
});

test('…ABOUT PHOTOS ONLY, both ways', () => {
  // Either call with no argument asks about audio and video as well, so a
  // photos-only grant — a choice Android 13 offers — reads as a refusal and
  // this silently never works for whoever made it.
  const fn = check();
  assert.ok(!/PermissionsAsync\(\)/.test(fn),
    'a permission call asks about audio and video too, so a photos-only grant reads as refused');
  assert.strictEqual((fn.match(/PermissionsAsync\(false, \['photo'\]\)/g) || []).length, 2,
    'one of the two permission calls is not narrowed to photos');
});

test('NOTHING PROMPTS FOR PERMISSION ANY MORE, and that is a known cost', () => {
  // REVERSED, at the user's request: "I don't want to have a separate button
  // called paste". That button was the only route allowed to ASK for gallery
  // permission — a prompt following a tap on Paste explains itself, while one
  // raised by opening a conversation does not.
  //
  // So the offer now reaches only phones that already hold the permission,
  // which most do, because saving any received photo asks for it. There is no
  // silent half-measure here: the automatic look still never prompts, and
  // nothing else does either.
  //
  // The route is not gone, only narrowed — the Paste action around the camera
  // shutter still runs pasteFromClipboard, which still falls back to looking
  // for a screenshot and may ask. It appears only when the clipboard is
  // holding something, which is not when you would want it, and that is the
  // cost being recorded here rather than discovered later.
  const comp = fs.readFileSync(path.join(NAT, 'src', 'components', 'Composer.tsx'), 'utf8');
  const strip = comp.slice(comp.indexOf('{/* Options strip */}'), comp.indexOf('qualityBar'));
  assert.ok(!/onPress=\{onPaste\}/.test(strip), 'the separate paste button is back');
  // The fallback itself must still exist, or the narrowing becomes a removal.
  const paste = /async function pasteFromClipboard\(\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(paste, 'could not find pasteFromClipboard');
  assert.ok(/findScreenshot\(true\)/.test(paste[1]),
    'the one remaining route that may ask for permission no longer looks for a screenshot');
});

test('THE ALBUM DECIDES, and the filename is only the fallback', () => {
  // The album is the folder name on disk and is not translated; the filenames
  // inside it are. This app's users have Persian and Kurdish phones.
  const fn = check();
  assert.ok(/getAlbumAsync\('Screenshots'\)/.test(fn), 'the screenshots album is never looked for');
  assert.ok(/isScreenshotAlbum\(/.test(fn),
    'a phone whose album is named differently has no second chance');
  assert.ok(/album \? assets : assets\.filter\(a => isScreenshotName\(a\.filename\)\)/.test(fn),
    'the filename is used even when the album already answered, or never used at all');
});

test('ONLY FRESH ASSETS ARE EVEN FETCHED', () => {
  // The window is enforced twice: once in the query, so a page of old photos
  // is not read at all, and once in pickShot, which is what is tested in
  // screenshots.test.js.
  const fn = check();
  assert.ok(/createdAfter:/.test(fn),
    'every photo in the library is fetched and then thrown away');
  // Whichever moment is being asked about, the query is bounded. The shutter
  // path narrows it further still — to the shot just taken — and the two
  // looks that ask about no particular moment keep the freshness window.
  assert.ok(/createdAfter: floor === null \? now - FRESH_MS : floor/.test(fn),
    'the query is not bounded by the freshness window on the ordinary look');
});

test('THE SHUTTER ASKS ABOUT THE SHOT JUST TAKEN, not the newest one there is', () => {
  // THE FAILURE THIS GUARDS IS OFFERING THE PREVIOUS SCREENSHOT.
  //
  // On Android 14 and up the event arrives BEFORE the picture is written, so
  // "the newest screenshot" at that moment is still the one before it — and
  // that one stays inside the freshness window for three minutes. Without a
  // floor under the search, the first look after the shutter puts somebody
  // else's bank balance on screen with a Send button beside it.
  const fn = check();
  assert.ok(/const floor = typeof since === 'number' \? since - SHOT_BACKDATE_MS : null;/.test(fn),
    'the shutter path has no floor under which a picture is not this one');
  assert.ok(/since: floor/.test(fn),
    'the floor bounds the query but not the picking');
});

test('AN OFFER THAT NO LONGER QUALIFIES IS TAKEN DOWN', () => {
  // Left up, it is an offer to send the wrong picture: the chip would still
  // be there, with a thumbnail of a screenshot that has gone stale or has
  // already been sent. The offer is ASSIGNED from the look, so every way the
  // look can come back empty clears it — including the catch.
  const auto = /async function checkScreenshot\(\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(/setShot\(await findScreenshot\(false\)\)/.test(auto[1]),
    'a stale or already-sent offer stays on screen');
  const fn = check();
  assert.ok(/if \(!pick\) return null;/.test(fn), 'nothing qualifying still reports something');
  assert.ok(/catch \{[\s\S]*?return null;/.test(fn), 'a failed look reports a screenshot anyway');
});

test('IT IS CHECKED AGAIN WHEN THE APP COMES BACK TO THE FRONT', () => {
  // Which is the whole case: the screenshot is taken in ANOTHER app, and this
  // one is opened afterwards. A check only on mount would miss every
  // screenshot taken while the chat was already open behind.
  const eff = /checkClipboard\(\);\n    checkScreenshot\(\);\n    const sub = AppState\.addEventListener\('change', st => \{([\s\S]*?)\n    \}\);/.exec(CHAT);
  assert.ok(eff, 'the screenshot is not checked alongside the clipboard on arrival and on resume');
  assert.ok(/checkScreenshot\(\);/.test(eff[1]), 'coming back to the app does not look for a new screenshot');
});

test('ATTACHING IT GOES THROUGH THE SAME STAGING AS EVERYTHING ELSE', () => {
  // Staged, not sent: the message being typed is its caption, and the quality
  // switch and the one-time timer have to apply to it.
  const fn = /function stageScreenshot\(s: \{ id: string; uri: string; name: string \}\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(fn, 'could not find stageScreenshot');
  assert.ok(/setPendingMedia\(prev => \[\.\.\.prev, \{ uri: s\.uri/.test(fn[1]),
    'the screenshot is sent immediately, or staged some other way');
  assert.ok(!/sendText\(|sendMedia\(|upload\(/.test(fn[1]),
    'attaching the screenshot sends it straight away, with no chance to caption it');
  // And both routes in use it, so neither can drift from the other.
  assert.ok(/function takeScreenshot\(\) \{\n    if \(shot\) stageScreenshot\(shot\);/.test(CHAT),
    'the chip stages the screenshot its own way');
});

test('…AS AN IMAGE, whatever the file is called', () => {
  // guessMime answers application/octet-stream for a name it does not know —
  // truthy, so a plain `||` fallback never fires — and a screenshot staged as
  // that is sent as a FILE: no preview in the bubble, no quality switch. The
  // localized filenames this feature exists for are exactly the ones whose
  // extension may not survive.
  const fn = /function stageScreenshot\(s: \{ id: string; uri: string; name: string \}\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(/guessed\.startsWith\('image\/'\) \? guessed : 'image\/png'/.test(fn[1]),
    'an unrecognised name makes the screenshot an octet-stream, and it is sent as a file');
});

test('ONE THAT HAS BEEN DEALT WITH IS NOT OFFERED AGAIN', () => {
  // Both ways out have to record it. The check runs on every resume, so the
  // one that forgot would put the chip straight back.
  const stage = /function stageScreenshot\(s: \{ id: string; uri: string; name: string \}\) \{([\s\S]*?)\n  \}/.exec(CHAT)[1];
  const drop = /function dismissScreenshot\(\) \{([\s\S]*?)\n  \}/.exec(CHAT);
  assert.ok(drop, 'there is no way to dismiss the offer');
  for (const [name, body] of [['attaching', stage], ['dismissing', drop[1]]]) {
    assert.ok(/shotHandled\.current = \[\.\.\.shotHandled\.current, \w+\.id\]/.test(body),
      `${name} it does not record which one, so the chip comes back on the next resume`);
    assert.ok(/setShot\(null\)/.test(body), `${name} it leaves the chip on screen`);
  }
});

test('THE CHIP SHOWS THE PICTURE, not just a word', () => {
  // It offers to attach something the person did not pick from anywhere, so
  // they have to be able to see WHICH screenshot before they tap.
  const bar = /\{!!screenshot && \(([\s\S]*?)\n      \)\}/.exec(COMPOSER);
  assert.ok(bar, 'the composer never renders the offer');
  assert.ok(/source=\{\{ uri: screenshot\.uri \}\}/.test(bar[1]), 'the offer has no thumbnail');
  assert.ok(/onPress=\{onSendScreenshot\}/.test(bar[1]), 'tapping the offer does nothing');
  assert.ok(/onPress=\{onDismissScreenshot\}/.test(bar[1]), 'the offer cannot be dismissed');
});

test('…and the chat actually passes it down', () => {
  // The three props together. Any one missing is a chip that cannot appear,
  // cannot be used, or cannot be got rid of.
  assert.ok(/screenshot=\{shot\}/.test(CHAT), 'the offer is never handed to the composer');
  assert.ok(/onSendScreenshot=\{takeScreenshot\}/.test(CHAT), 'tapping it is not wired up');
  assert.ok(/onDismissScreenshot=\{dismissScreenshot\}/.test(CHAT), 'dismissing it is not wired up');
});

// ── The shutter ─────────────────────────────────────────────────────────────
//
// The case the whole feature is named after, and the one that did not work:
// a screenshot taken WITH THE CHAT ON SCREEN. Everything above it was built
// and wired, and none of it ran, because the only trigger was the app coming
// back to the front and taking a screenshot does not background the app.

test('A SCREENSHOT TAKEN WITH THE CHAT OPEN IS NOTICED AT ALL', () => {
  assert.ok(/ScreenCapture\.addScreenshotListener\(/.test(CHAT),
    'nothing listens for the shutter, so a screenshot taken in the app raises no offer');
});

test('…AND THE NATIVE SIDE IS ACTUALLY REGISTERED FOR IT', () => {
  // Android 14 and up detect screenshots with registerScreenCaptureCallback,
  // and expo-screen-capture calls that from preventScreenCapture and
  // allowScreenCapture ONLY — never from addScreenshotListener. Subscribe
  // alone and no event ever arrives, on the newest phones and only those.
  //
  // It is asked for under its own key. Sharing the default key would mean an
  // "allow" from here could lift the block the one-time-content effect puts
  // up, which is the one thing in this file that is not a convenience.
  assert.ok(/ScreenCapture\.allowScreenCaptureAsync\('screenshot-offer'\)/.test(CHAT),
    'the Android 14 screenshot callback is never registered, so the listener is dead there');
});

test('THE SHUTTER KEEPS LOOKING, because the picture is not written yet', () => {
  const fn = body('shotAtShutter');
  assert.ok(/keepLooking\(/.test(fn),
    'one look at the shutter finds nothing on Android 14 and gives up');
  assert.ok(/SHOT_POLL_MS/.test(fn), 'it spins instead of waiting between looks');
});

test('…AND NEVER TAKES DOWN AN OFFER THAT IS ALREADY UP', () => {
  // checkScreenshot ASSIGNS, so that a stale offer comes down. This must not:
  // a retry that has not found the new picture yet would wipe the chip the
  // previous screenshot put up a moment ago.
  const fn = body('shotAtShutter');
  assert.ok(/if \(found\)/.test(fn) && /setShot\(found\)/.test(fn),
    'the shutter does not set the offer from what it found');
  assert.ok(!/setShot\(null\)/.test(fn) && !/setShot\(await/.test(fn),
    'a look that found nothing clears an offer that is already on screen');
});

test('A SCREEN THAT HAS GONE STOPS LOOKING', () => {
  // The loop outlives a single render by design — it has to, since it waits
  // seconds for a file. Leaving the chat while it waits must end it, or it
  // sets state on a screen that is gone and goes on asking the media library
  // for pictures nobody will be shown.
  const fn = body('shotAtShutter');
  assert.ok(/while \(alive\(\)\)/.test(fn), 'the wait does not stop when the screen does');
  assert.ok(/if \(alive\(\)\) setShot\(found\)/.test(fn),
    'a picture found after the screen closed is still pushed into it');
  assert.ok(/return \(\) => \{ alive = false; sub\?\.remove\(\); \};/.test(CHAT),
    'the listener and its flag are not cleaned up together');
});

let passed = 0, failed = 0;
for (const { n, f } of tests) {
  try { f(); console.log(`  ✓ ${n}`); passed++; }
  catch (e) { console.error(`  ✗ ${n}\n      ${e.message}`); failed++; }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
