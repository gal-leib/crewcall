/**
 * The files on the sample's photo-job task, one of each kind the app opens: what a worker attaches, with made-up
 * names and numbers.
 */

const design = `# The photo job

Each upload leaves a kitchen with recipes that have no photo. This job finds a photo for each and writes them
back, once per kitchen, right after the upload.

> Recommended: stop a kitchen after **3 tries** and alert, and let the next upload run anyway.

## How a run goes

1. The upload ends and queues one job for the kitchen.
2. The job reads the recipes that have no photo yet.
3. It looks a photo up by \`dish_id\`, then by name.
4. It writes every photo in one transaction, under the upload lock from #227.

| Kitchen size | Recipes | Time | Lock held |
| --- | ---: | ---: | ---: |
| small | 1,200 | 4 s | 0.2 s |
| medium | 18,000 | 41 s | 1.1 s |
| large | 240,000 | 6 min | 7.9 s |

## When it fails

A crash leaves the kitchen as it was: nothing is written until the last step.

\`\`\`ts
const retry = Schedule.exponential("30 seconds").pipe(Schedule.take(3))
\`\`\`

- The third failure stops the kitchen and alerts.
- The next upload starts over with three new tries.

### Left open

- [The retry limit](https://example.com/retries): three, or until it works?
- Whether a stopped kitchen shows on the start page.
`

const page = (title: string, head: string, body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${head}
</head>
<body>
${body}
</body>
</html>
`

const report = page(
  "Photo job: run times",
  `<style>
  body { margin: 0; padding: 28px; font: 16px/1.5 system-ui, sans-serif; color: #1d2b36; background: #fff; }
  h1 { font-size: 24px; margin: 0 0 4px; }
  p { margin: 0 0 18px; color: #5a6b78; }
  button { font: inherit; padding: 9px 16px; margin: 0 6px 18px 0; border: 1px solid #b9c6cf; border-radius: 8px; background: #fff; }
  button[aria-pressed="true"] { background: #1f6f8b; border-color: #1f6f8b; color: #fff; }
  .row { display: grid; grid-template-columns: 90px 1fr 70px; align-items: center; gap: 12px; margin: 12px 0; }
  .bar { height: 22px; border-radius: 5px; background: #1f6f8b; transition: width .3s; }
</style>`,
  `<h1>Run times by kitchen size</h1>
<p>Drawn by this page's own script. See <a href="https://example.com/runs/77">the test run</a>.</p>
<div id="picks"></div>
<div id="chart"></div>
<script>
  const runs = { "First version": [4, 41, 360], "With the index": [3, 17, 95] }
  const sizes = ["small", "medium", "large"]
  const picks = document.getElementById("picks")
  const chart = document.getElementById("chart")
  const draw = (name) => {
    chart.replaceChildren(...runs[name].map((seconds, i) => {
      const row = document.createElement("div")
      row.className = "row"
      row.innerHTML = "<span>" + sizes[i] + "</span><div class=bar></div><b>" + seconds + " s</b>"
      row.children[1].style.width = Math.max(2, seconds / 3.6) + "%"
      return row
    }))
    for (const button of picks.children) button.setAttribute("aria-pressed", button.textContent === name)
  }
  for (const name of Object.keys(runs)) {
    const button = document.createElement("button")
    button.textContent = name
    button.onclick = () => draw(name)
    picks.append(button)
  }
  draw("With the index")
</script>`
)

const lacking = page(
  "Photo job: coverage",
  `<link rel="stylesheet" href="https://fonts.example.com/css2?family=Inter">
<link rel="stylesheet" href="./style.css">
<script src="https://cdn.example.com/chart.min.js"></script>`,
  `<h1>Photo coverage</h1>
<p>94% of the recipes have a photo. The chart below needs a library this file does not carry.</p>
<img src="coverage.png" alt="Coverage by kitchen">`
)

const diff = `diff --git a/src/photos/job.ts b/src/photos/job.ts
index 3f1c2aa..9b04d1e 100644
--- a/src/photos/job.ts
+++ b/src/photos/job.ts
@@ -12,9 +12,11 @@ export const addPhotos = (kitchen: KitchenId) =>
   Effect.gen(function* () {
     const rows = yield* withoutPhoto(kitchen)
-    for (const row of rows) yield* writePhoto(row)
+    const photos = yield* findAll(rows)
+    // One transaction: a crash writes nothing.
+    yield* underUploadLock(kitchen, writePhotos(photos))
     return rows.length
   }).pipe(
-    Effect.retry({ times: 10 }),
+    Effect.retry(retry),
     Effect.withSpan("photos.kitchen")
   )
 
diff --git a/sql/photos.sql b/sql/photos.sql
index 11aa0b2..77c1f0d 100644
--- a/sql/photos.sql
+++ b/sql/photos.sql
@@ -1,3 +1,3 @@
--- one row at a time
+-- every photo of the kitchen at once
 insert into photos (kitchen_id, recipe_id, photo_id)
-values ($1, $2, $3);
+select $1, recipe_id, photo_id from unnest($2, $3) as p (recipe_id, photo_id);
`

const sequence = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="300" viewBox="0 0 720 300" font-family="system-ui, sans-serif" font-size="15">
<rect width="720" height="300" fill="#fff"/>
<g fill="#e5f2eb" stroke="#126251"><rect x="30" y="20" width="140" height="40" rx="8"/><rect x="290" y="20" width="140" height="40" rx="8"/><rect x="550" y="20" width="140" height="40" rx="8"/></g>
<g fill="#192e2b" text-anchor="middle"><text x="100" y="45">Upload</text><text x="360" y="45">Photo job</text><text x="620" y="45">Photos</text></g>
<g stroke="#bccdc4" stroke-dasharray="5 5"><path d="M100 60V280M360 60V280M620 60V280"/></g>
<g stroke="#126251" stroke-width="2" fill="none"><path d="M100 100H352M360 150H612M620 200H368M360 250H108"/></g>
<g fill="#126251"><path d="M360 100l-10-5v10zM620 150l-10-5v10zM360 200l10-5v10zM100 250l10-5v10z"/></g>
<g fill="#526561" text-anchor="middle"><text x="230" y="92">queue, once per kitchen</text><text x="490" y="142">recipes without a photo</text><text x="490" y="192">photos</text><text x="230" y="242">one write, under the lock</text></g>
</svg>
`

const runs = `kitchen,recipes,photos,seconds,note
acme-demo,1200,1187,4,
birch-demo,18044,16920,41,"two retries, then fine"
cedar-demo,240310,225891,360,"slow: no index on ""dish_id"""
`

const log = `10:02:11 INFO  photos: kitchen birch-demo, 18044 recipes
10:02:29 WARN  photos: the lock is held by upload 5521, waiting
10:02:52 INFO  photos: 16920 of 18044 recipes have one
10:02:52 INFO  photos: done in 41 s
`

const file = (id: string, name: string, type: string, text: string) => {
  const bytes = new TextEncoder().encode(text)
  return { id, name, type, size: bytes.length, bytes }
}

/** The sample's files as the Board lists and serves them. */
export const files = [
  file("att-design", "photo-job-design.md", "text/markdown", design),
  file("att-report", "run-times.html", "text/html", report),
  file("att-lacking", "coverage.html", "text/html", lacking),
  file("att-diff", "photo-job.patch", "application/octet-stream", diff),
  file("att-sequence", "sequence.svg", "image/svg+xml", sequence),
  file("att-runs", "runs.csv", "text/csv", runs),
  file("att-log", "test-run.log", "text/plain", log),
  file("att-bundle", "evidence.tgz", "application/octet-stream", "\u001f\u0000")
]

const phone = (
  title: string,
  body: string
) => `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200" font-family="system-ui, sans-serif">
<rect width="320" height="200" fill="#fff"/>
<text x="24" y="44" font-size="22" font-weight="700" fill="#192e2b">${title}</text>
${body}
</svg>
`

/** The pictures on the sample's Board app mock: before and after. */
export const mock = [
  file(
    "att-before",
    "before.svg",
    "image/svg+xml",
    phone("Today", `<text x="24" y="92" font-size="18" fill="#777">Nothing to show</text>`)
  ),
  file(
    "att-after",
    "after.svg",
    "image/svg+xml",
    phone(
      "Today",
      `<g fill="#e5f2eb"><rect x="24" y="66" width="272" height="44" rx="8"/><rect x="24" y="122" width="272" height="44" rx="8"/></g>
<g font-size="18" fill="#192e2b"><text x="38" y="94">Pick the first kitchens</text><text x="38" y="150">Review the photo job</text></g>`
    )
  )
]
