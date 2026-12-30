# Writing for the director

The app shows the director your state note, questions and review verdicts. Each is a typed block with short fields; the
plain markdown around it is its details. `ask_owner` and `note_write` take the fields, check them, and set the labels
and the hold.

Limits are in characters, about 7 a word: sharpen what does not fit. Every field is required unless marked optional.

## State note: `owner-note@2`

| Field | What | Limit |
|---|---|---|
| `direction` | Where the project is going. Its first sentence is the project's line in the app. | 220 characters |
| `stuck` | What is stuck, and who or what it waits on. `[]` when nothing is. | at most 2, each 110 characters |
| `next` | Optional: your next move unless the director says otherwise. | 150 characters |

````markdown
```json#owner-note@2
{ "direction": "…", "stuck": [], "next": "…" }
```

## Lead notes
The director's standing decisions, facts found nowhere else.
````

The app takes everything else from the tasks.

## A question for the director: `owner-question@1`

| Field | What | Limit |
|---|---|---|
| `question` | The question. | 90 characters (about 12 words) |
| `why` | Why it is the director's call. | 150 characters |
| `options` | 2 or 3, each `{ "name", "happens", "cost" }`. | name 40, happens 150, cost 110 |
| `recommend` | `{ "option", "because" }`; `option` is one option's name, exactly. | because 110 |
| `know`, `dontKnow` | What you know, and what you don't. `[]` when empty. | at most 2 each, 110 characters |

Lists and links go in `details`, folded under the question. A table there stands by itself, open above the options:
`| Split | GB | |` draws its rows (name, number, note) as a bar, `| Tradeoff | Quick | Safe |` places every option, by
exact name, `low`, `medium` or `high` on two good qualities. Something only the director can do is a question with the
options "Done" and "I can't"; the details say where, why and how to check it.

```json#owner-question@1
{
  "question": "Which tenants get the new search first?",
  "why": "It decides which customers see the change before the others.",
  "options": [
    { "name": "Small ones first", "happens": "Five small tenants get it Monday, the rest a week later.", "cost": "One extra week." },
    { "name": "Everyone at once", "happens": "All tenants get it Monday.", "cost": "No soak time if it breaks." }
  ],
  "recommend": { "option": "Small ones first", "because": "a bad week costs least there" },
  "know": ["Search passed load tests at twice today's traffic."],
  "dontKnow": ["How the largest tenant's custom fields behave."]
}
```

## Related questions: `owner-question@2`

`{ "about", "questions" }`: `about` is the card's title (90 characters), `questions` holds 1 to 3 questions with the
fields above. A table goes with the first. You get one pick each, in one answer, in order.

## A review: `owner-review@2`

| Field | What | Limit |
|---|---|---|
| `verdict` | What you checked and found, in a sentence or two. | 190 characters |
| `accept` | Optional: with one way to accept, what it does and costs: `{ "happens", "cost" }`. | as an option's |
| `choice` | Optional: 2 or 3 real ways to accept: `{ "about", "options", "recommend" }`, options as above. | `about` 60 |

`accept` or `choice`, never both. No Send back option: it is always there.

Any answer, an Accept too, can carry a note in the director's words: read it with the option before you act.

## Text the app also shows

- **In every field and line the app shows, the director is "you"**: "waits on your answer".
- **Write as your profile** (`BOARD_PROFILE=<project>-lead`): a message without one reads as the director's own.
- **A task's first line is its title**: at most 8 words, sentence case, no ID. The brief starts on line two.
- **A task's result or block reason is one line** of about 12 words: what happened, or what it waits on, in the
  director's words. Commits, PR links and file names go in the thread.
