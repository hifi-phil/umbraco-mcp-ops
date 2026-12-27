# Spike: is the discussion's plan agreed? (27-12-2026)

**Question.** After an `issue-discuss-loop` round, can Jev tell whether the plan is agreed and
ready to build? If so, the hand-off from `ai-discussing` to `ai-ready` wouldn't need a person to
judge it.

```sh
node scripts/jev-spikes/plan-agreed/spike.mjs   # results.json, summary.txt (cached)
```

## Data

- 28 issues in the two repos had discussion rounds, signed `<!-- issue-discuss-loop -->`. Capped
  rounds are left out.
- **agreed** (20 rounds): an issue's last round, when `ai-ready` was added after it, or a PR
  referenced the issue after it. That is, the person moved on to a build.
- **open** (26 rounds): a round the person answered, followed by another round.
- Label noise: "agreed" means the person acted, not that the agent's message had no questions.
  Often the person accepted the agent's recommended defaults by labelling the issue, and never
  answered in words.

## What was asked

- **agreed** (a Noul): does the message leave no question to answer and no proposal still to
  accept, so the work can start?
- **asks** (a Noul): does the message ask the person a question?

It sees the agent's comment and the issue title, about 1,000–3,000 tokens a round.

## Results

- `agreed` ranks well: **AUC 0.87**. `1 − asks` gives 0.85.
- But it's badly calibrated as a gate. At P ≥ 0.5 it flags only **20% of the agreed rounds**
  (with 4% of the open ones); at P ≥ 0.7, 15% (with 0%).
- The agreed rounds it scored lowest are ones where the agent ended with questions or options,
  and the person answered by labelling `ai-ready`: #317 4/4, #328 1/1 and #498 2/2 (0.02–0.04).
  Jev read those messages correctly; the label is about what the person did.
- The open rounds it scored highest: #636 3/6 (0.55) said "Body rewritten to the agreed plan",
  and then the person raised something new.

## What it means

Jev reads "does this message still ask something?" well. But "is the plan agreed?" depends on the
person, not on the message. Agents nearly always end a round with a question or a recommended
default, so a message-only gate would hold back most hand-offs.

## Recommendation

Don't build a Jev gate for the hand-off. If the hand-off should be automatic, a deterministic
signal is simpler and more reliable: `issue-discuss-loop` already writes the agreed plan into
the issue body, so it could also print an explicit `open questions: none` marker that the Worker
reads. Jev's `asks` question could still be a cheap check that the marker is honest: flag a
"none" round whose text asks something. That isn't worth building until the marker exists.
