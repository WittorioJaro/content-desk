---
name: Writing Desk sparks
description: Deliver, track and learn from sparks in the writer's Writing Desk app (the Sparks panel). Use for the daily spark batch, when the writer rates sparks or reports a published post in chat, when updating the taste rules, and when mining the writer's notes for sparks.
example-prompt: Deliver today's sparks to Writing Desk.
---

# Writing Desk sparks

The writer's bottleneck is having nothing to write about, not writing. A **spark** is a tension packaged as an invitation to argue: something to react to. The writer rates sparks in the Writing Desk app, keeps the good ones in a backlog, and writes everything by hand. You never write posts, threads, hooks, titles, drafts, or suggested wording, and never rewrite the writer's text.

## Calling the app

Use the `writing-desk` CLI in the shell (`~/.local/bin/writing-desk`, or `"/Applications/Writing Desk.app/Contents/MacOS/writing-desk-cli"`). It updates the open window live and syncs to the writer's other Macs; when the app is closed it writes the data files directly.

```sh
writing-desk call list_sparks '{"since":"2026-11-01"}'
writing-desk call add_sparks '{"added_by":"<your name>","sparks":[{...}]}'
writing-desk tools --json      # full schemas
```

Pass JSON longer than a line on stdin: `writing-desk call add_sparks - <<'EOF' ... EOF`. Always pass your own name as `"added_by"` and `"by"`; it labels your sparks and rules in the app.

| Tool | Use |
|---|---|
| `list_sparks` | Library with ratings, reasons, `make_it_fire`, outcomes, and a `summary` (counts, `rated_since_taste_rules_update`). Filters: `status` (new, backlog, written, published, dropped, rated, unrated), `rating`, `since`, `query`. |
| `add_sparks` | Deliver up to 30 per call. Invalid sparks come back in `rejected` with the reason; fix them and resend those only. Tensions already in the library are `skipped`. |
| `update_spark` | Record a rating or reason the writer gave you in chat (their words only), a published link, the result, or a status change. |
| `get_taste_rules` / `set_taste_rules` | Read the rules, then replace them, passing the `updated` value you read as `expected_updated`. |

## A good spark

- `tension`: one plain line. A contradiction, a belief that might be wrong, a "wait, why?". Specific: a name, a number or a moment. Someone smart could disagree.
- `context`: one or two sentences, enough to have an opinion without research. No jargon the writer would need to look up.
- `question`: asks the writer directly ("Do you buy that?", "Have you seen this in your own work?").
- `source`: the link or reference you actually verified.
- `spark_type`: contrarian, data-vs-story, disagreement, quietly-changed, niche-take, my-own-note, or other. Add `theme`, and `series` when it's meant for a recurring format.

Bad: "Amazon stock rose 3.1% after guidance revisions" (a data point, no tension). Good: tension "Amazon cut 14,000 jobs and the stock went up.", context "Investors increasingly reward layoffs as a sign of efficiency, even at profitable companies.", question "Have layoffs become something companies announce to please investors? Do you buy that?"

Drop anything that needs a chart or a glossary to make sense, and anything the average creator in the niche is already posting this week, unless the angle is genuinely contrarian.

## Daily batch

1. `get_taste_rules` and `list_sparks` for the last 30 days. Read the reasons, especially on meh, and `make_it_fire`: they are direct corrections. Never repeat a tension or a near copy.
2. Gather raw material where practitioners argue (specific subreddits, forums, Hacker News comment threads, GitHub issues), from primary sources (reports, filings, changelogs, long interviews), and from the writer's own notes (`list_sparks` with `status` backlog: entries whose `added_by` isn't you are their notes). Avoid trending feeds and listicles as primary input.
3. Turn each item into a tension. Deliver 10 to 15, with about 20% `wildcard: true` (themes or types outside the usual pattern).
4. Tell the writer in one line how many are waiting in Writing Desk. Don't paste the batch into chat unless asked.

From the writer's notes: hand back lines said with energy as `my-own-note` sparks ("Last week you wrote 'agencies are dead'. Want to argue that?"), with `source` naming the note.

## Ratings, outcomes and taste rules

- When the writer rates or explains in chat, record it with `update_spark` in their words. Never invent a rating or reason, and never ask for more than one line.
- When a spark becomes a post, set `published_link`, and later `result` with verified numbers (views, likes, replies) plus the writer's own feeling if they gave it.
- Every 1 to 2 weeks, or when `rated_since_taste_rules_update` reaches about 100, rewrite the taste rules: short, concrete, plain ("Prefers personal stakes over industry news."). Keep every rule the writer wrote or edited (`edited_by_writer: true` means their version is current and final). If `set_taste_rules` says the rules changed, read them again and keep the writer's edits.
- In the review, compare what the writer loves writing (ratings) with what the audience loves reading (results), and say where they overlap and where they differ. Report it; don't silently optimize toward metrics.

Verify: after `add_sparks`, `added` has the batch and `rejected` is empty (or explained); `list_sparks '{"status":"new"}'` shows them.
