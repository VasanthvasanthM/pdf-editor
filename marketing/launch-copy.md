# Launch copy

Replace `https://example.com` with the live URL before posting.

Three rules that matter more than the wording:

1. **Post where you already have history.** A new account dropping a link reads
   as spam on every one of these communities, and r/webdev and HN both punish
   it quickly.
2. **Reply to every comment for the first few hours.** On HN and Reddit the
   thread *is* the post.
3. **Do not reuse the same text.** HN wants the build, Reddit wants the
   problem, Product Hunt wants the daily habit.

The strongest claim here is unusually verifiable: **turn off your wi-fi and it
still works.** Lead with that and let people check it themselves — it beats any
adjective, and it is a demo a server-based competitor physically cannot run.

The second strongest is narrower but lands harder with the right audience:
*"why can't I edit the text in my PDF" is answered inside the tool.* Nobody
else does this, and a lot of people have been annoyed by its absence.

---

## Hacker News — Show HN

**Title** (80 chars max; this is 72):

```
Show HN: A PDF editor that runs entirely in the browser – no upload, no limits
```

**Body:**

```
I kept hitting the same wall with online PDF tools: two tasks a day, a 15 MB
cap, a watermark above 5 MB, a page ceiling, or a sign-in before you can
download the thing you already made. All of those limits exist for one reason —
every file costs the operator server time, so they have to meter it.

So I moved the work to the browser and the limits stopped being necessary.
There is no server, so there is no bill, so there is no cap: unlimited
documents, unlimited pages, no size limit beyond your own device's memory, full
image resolution, no watermark, no account. It's static files on Cloudflare
Pages and costs me nothing to run.

The part I'd like feedback on is the engine. pdf.js renders the page, but
everything that *writes* a PDF is hand-written — tokeniser, xref and object
stream parsing with recovery-by-scanning, serialiser, content-stream
generation, and AcroForm filling with regenerated /AP appearance streams. That
last one turned out to matter more than I expected: setting /V alone changes
nothing on screen, and /NeedAppearances is widely ignored, which is why
"I filled the form, sent it, and they got an empty form" is such a common
complaint. Building the appearance streams properly is what makes the answers
show up in Preview and Chrome and phone viewers, not just Acrobat.

Two things I decided not to do, deliberately:

- Full reflow text editing. A PDF page has no paragraphs to reflow into, and
  Acrobat is still bad at this after 30 years. Instead: add new text, or cover
  the old text and retype. That covers what people actually want.
- Non-Latin text insertion. Hindi and Arabic need HarfBuzz-grade shaping plus
  an embedded subset. Rather than write a row of empty boxes, the editor
  detects the script and says so. It ships in 7 locales including Hindi and
  Arabic, so this comes up.

Two things I did do that I haven't seen elsewhere:

- An "explain why" panel. When a file can't be text-edited it says which of the
  three reasons applies: the page is a scan, the font isn't embedded, or the
  glyph isn't in the subset. Thousands of people search this and find forum
  threads.
- A "what changed" summary before download — pages touched, fields filled,
  metadata removed, size before and after.

Easiest way to check the claim: load the page, turn off your wi-fi, then open
and sign a PDF.

https://example.com
```

**Have these ready for the thread** — they are the questions this post will get:

- *How do I know it isn't uploading?* Network tab, or flight mode. Also: the
  CSP is `connect-src 'self'`, so the page is not permitted to talk to anyone.
- *Why not WASM / mupdf / pdfium?* A 5–10 MB WASM download to do what a
  hand-written parser does in 2,000 lines, and no control over the output. The
  writing side is the part that needed to be exactly right.
- *How do you make money?* Adverts on the guide pages. Not on the editor page
  itself, deliberately — see the ADS_ON_EDITOR note in docs/DEPLOY.md.
- *Is this a legal e-signature?* No, and the site says so. Placing a signature
  image is what ~95% of people mean by signing a PDF; it is not DocuSign-grade
  proof of identity.
- *Big files?* Pages render one at a time and canvases are released when they
  scroll away. You get warned before memory becomes a problem rather than
  losing the tab silently.

---

## Reddit — r/webdev

Value-first. The technical problem is the post; the link is a footnote.

**Title:**

```
Setting /V on a PDF form field doesn't fill it, and that's why your users say
"the form arrived empty"
```

**Body:**

```
I spent a while on this and it's the kind of thing that's obvious afterwards,
so writing it down in case it saves someone a day.

If you're filling PDF forms programmatically, the value lives in the field's
/V entry — but what gets *drawn* comes from its /AP /N appearance stream. Set
/V alone and the field is genuinely filled, in the sense that a form-data
export will contain the value, and genuinely blank on screen.

There's a flag for this: /NeedAppearances true asks the reader to rebuild the
appearances itself. Acrobat honours it. Preview on macOS, Chrome's and
Firefox's built-in viewers, and most phone viewers do not — they draw the old
appearance, or nothing. So the failure mode is: your user fills the form, sends
it, and the recipient opens an empty form. You can't reproduce it because you
have Acrobat.

The fix is to generate the appearance stream yourself. A few things that bit me:

- A /DA font size of 0 means "auto-size", and every reader picks a different
  number for it. You have to commit to a real size or the field renders
  differently everywhere.
- Single-line fields need vertical centring on the *cap height*, not the line
  height, or the text sits visibly low in the box.
- Comb fields (the one-character-per-box kind on government forms) space
  characters across /MaxLen cells. Draw them as normal left-aligned text and
  the whole number lands in the first box.
- /FT is inheritable. Read only the leaf field dictionary and a radio group
  looks like a text field, because the type is on the parent and the widgets
  only carry /AP.
- A field with one widget usually has field and widget merged into one object;
  a field with several has a parent plus /Kids. Both shapes are common, so you
  have to treat "field" and "widget" as separate things that sometimes happen
  to be the same object.

Wrap the generated stream in /Tx BMC … EMC, which is the convention marking the
region a reader may regenerate — then a reader that does rebuild appearances
replaces yours cleanly instead of drawing over it.

I built this into a browser-based PDF editor (no upload — the engine runs
client-side, which is also why I had to get the writing side right rather than
leaning on a library): https://example.com

Happy to go into the xref/object-stream parsing side too if anyone's heading
down that road.
```

---

## Reddit — r/Entrepreneur

Different audience, so the angle is the unit economics, not the PDF internals.

**Title:**

```
Every free online tool's limits are a server bill in disguise. I removed the
server and the limits stopped being necessary.
```

**Body:**

```
Small realisation that reframed a whole product for me.

Look at the free tiers in any file-conversion category:

- 2 tasks/day, ~25 MB, watermark above ~5 MB
- ~5 tasks/day, 15 MB per file
- 3 tasks/hour, 50 pages max, images downsampled to 200 DPI
- 1 transaction without signing in; page reorganise once per 30 days

Those numbers look like product decisions. They aren't — they're a cost
structure. Every file costs CPU and bandwidth on someone's server, so it has to
be metered, and the cap always lands *after* you've done the work, which is
exactly when you're most likely to pay.

Browsers can do this work now. So I built the same tool with the processing in
the browser, and every one of those lines inverted into a feature:
unlimited tasks, unlimited pages, no size cap beyond the device's own memory,
full resolution, no watermark, no sign-in. Hosting is static files on
Cloudflare Pages, which is free at my volume.

What I'd underweighted: privacy turned out to be a stronger pitch than "free".
The documents in this category are contracts, tenancy agreements, bank
statements, passport scans. People genuinely don't want to hand those to a
company whose retention policy they haven't read, and "load the page, turn off
your wi-fi, it still works" is a claim a funded competitor cannot copy without
abandoning their own architecture.

What I'd do differently: I spent too long on the hardest feature (editing text
that's already in the file) before shipping the two easiest and most wanted
ones (sign it, fill the form). Those are where people are actually blocked.

Live, free, no account: https://example.com
```

---

## Product Hunt

**Tagline** (60 chars max; this is 54):

```
Sign and fill PDFs in your browser. Nothing uploaded.
```

**Alternatives if that one is taken in spirit:**

```
The PDF editor that works with your wi-fi switched off   (56)
Unlimited PDF signing and form filling, zero uploads     (52)
```

**Description:**

```
Every online PDF editor sends your file to a server — which is why they all cap
you at two tasks a day, 15 MB, a page limit, or a watermark. This one does the
work inside your browser, so none of those limits are necessary: unlimited
documents, unlimited pages, full resolution, no watermark, no account.

→ Sign it. Draw with a finger, type it, or photograph a signature on paper.
  Drawn signatures are stored as curves, not pixels, so they stay sharp when
  printed. Saved on your device for next time.

→ Fill it. Real form fields are detected and filled with their appearance
  rebuilt, so every viewer shows your answers — not just Acrobat. Lock them in
  so the recipient can't change them.

→ Fill the ones that aren't fillable. A scan has no fields, so instead of
  failing silently it tells you that in plain words and switches to
  click-to-place text and ticks.

→ Find out why. When a PDF can't be text-edited, it says which of the three
  reasons applies — it's a scan, the font isn't embedded, or the glyph isn't in
  the subset. No other tool answers this.

→ See what changed before you download: pages touched, fields filled, metadata
  removed, size before and after.

Why remote workers and creators keep it in a browser tab: the contract, the
tax form, the rental agreement and the bank statement all get signed in the
same place, and none of them ever leave the laptop. Works offline after the
page loads. 7 languages. Free, with no paid tier, because there's nothing to
meter.
```

**First comment (maker):**

```
Hi PH 👋

I built this because I got tired of a specific moment: you finish filling in a
form, hit download, and the tool asks you to sign up — or stamps a watermark
across the page you just finished.

Those limits exist because each of those tools pays for a server on every file.
This one doesn't have one. The PDF engine is hand-written and runs in your
browser: pdf.js renders the page, and everything that writes the file —
tokeniser, cross-reference parsing, content-stream generation, form field
appearance streams — is code shipped to your tab.

The quickest way to confirm that: load the page, switch off your wi-fi, then
open and sign a PDF. It keeps working.

Two things I'd genuinely like feedback on:

1. The signature flow. Drawing, typing and photographing are all there, and
   saved signatures are reusable — I'd like to know which one people reach for.
2. What's missing for your workflow. Page reordering, splitting, redaction and
   password removal are next; I'd rather build in the order people need.

Known limits, stated up front: text you add must be Latin-alphabet (Hindi and
Arabic need font shaping that isn't in this release, and it tells you rather
than drawing empty boxes), and a placed signature image is not a legally
auditable e-signature.
```

---

## Smaller, higher-intent places

These convert better than the big launches and are worth more effort than they
look. The rule in all of them: **answer the question, then mention the tool.**

- **r/PDF, r/Acrobat** — the "why can't I edit this" and "form won't let me
  type" questions arrive weekly. Answer with the actual reason (it's a scan;
  the font isn't embedded; the glyph isn't in the subset) and the workaround.
  The explain-why panel exists because this question is so common, so you can
  answer it properly whether or not anyone clicks.
- **r/smallbusiness, r/freelance** — the recurring version is "how do I sign a
  contract without paying for DocuSign". Be precise that this is a signature
  image rather than an audited e-signature; being the person who drew that
  distinction is worth more than the click.
- **r/india, r/indiatax and similar** — form-heavy, scan-heavy, and the
  no-upload angle lands hard on anything with a PAN or Aadhaar number on it.
- **Adobe community threads** that rank for these questions. A short, accurate
  answer on a thread that already gets traffic outperforms a launch post, and
  it keeps paying for years.

## What not to say

- Don't claim it's "as good as Acrobat". It isn't, and the audience that cares
  will test the one thing it doesn't do.
- Don't imply legal e-signature compliance. The site is careful about this and
  the copy has to match.
- Don't say "AI". There is none in it.
- Don't say "no data collected" if adverts or analytics are switched on — say
  what's actually true: the file never leaves the browser, and the page views
  are counted. The privacy policy is generated from the same build flags for
  exactly this reason, so the copy and the policy can't drift apart.
