# AI writing patterns

Adapted from `blader/humanizer` v5.0.0. See [NOTICE.md](../NOTICE.md) for the
upstream revision and [LICENSE](../LICENSE) for its MIT license. Apply the
protection rules and workflow in [SKILL.md](../SKILL.md). Examples illustrate
editing choices; they do not supply evidence for a factual claim.

## A. Staging instead of stating

Check these five patterns first. When a stock phrase hides a useful point, give
that point the space it needs. For patterns marked *weak alone*, look for other
problems in the passage before intervening. Any of these choices can be
deliberate.

### 1. Not X but Y

Watch for "not just X, but Y", "less X, more Y", "rather than simply", a clipped
"no guessing", or a denial in one sentence followed by a correction in the next.

Remove the negative half when it invents a position nobody took. Keep a real
correction or a contrast where both halves tell the reader something.

**Before**
> It's not just a new key. It's a milestone. For the first time, I have a place of my own.

**After**
> This key opens the first place I've ever had to myself.

**Keep**
> We didn't lose the backups. We lost the encryption keys.

### 2. One-line closers and dramatic fragments

Cut a verdict that repeats the paragraph. Common endings include "That is the
real win", "Let that sink in", "This matters because...", and a closing
"Overall" or "Ultimately" summary.

Look for the same event drawn out into a string of tiny sentences followed by a
one-line payoff. If the fragments only count repetitions, put the count back
with the action. Preserve a writer's established rhythm when the context or
sample calls for it.

After an example, scene, or number, check whether the next sentence just names
the lesson. If you cut a generic lesson, stop there; do not write another moral
to fill its place. Keep a consequence the reader could not infer, or a
deliberate interruption or change of mind.

**Before**
> I called my sister to tell her I got the job. She screamed so loudly I had to hold the phone away from my ear. That's the power of family support.

**After**
> When I called to tell my sister I got the job, she screamed so loudly I had to hold the phone away from my ear.

**Before**
> The printer jammed. Then it jammed again. And again. All in ten minutes.

**After**
> The printer jammed three times in ten minutes.

### 3. Sayings that sound deep

Watch for "at its core", "what really matters", "the deeper issue", "the
currency of", and "the architecture of". If a metaphor makes an unfamiliar idea
easier to understand, keep it. If it makes an ordinary claim sound profound, say
what happened.

**Before**
> Trust is the currency of remote work. At its core, it's about keeping commitments across time zones.

**After**
> We work across time zones. I count on you to do what you promised while I'm asleep.

### 4. Staged run-up before the point

Cut a routine announcement of the next sentence, such as "I'm thrilled to
announce", "Let's dive in", "Here's the thing", "Honestly?", or "the part worth
sharing". Name the thing a vague "the part" points to.

Preserve a real comparison ("the slowest step"), a literal part of a whole, and
a warning the reader needs. "Look" and "honestly" can be ordinary speech.

**Before**
> Here's what you need to know. Sharing a build folder saves space. The part nobody tells you about? One checkout can run another checkout's code.

**After**
> Sharing a build folder saves space, but one checkout can run another checkout's code.

### 5. Arguing with no one

Look for an objection or discarded alternative nobody raised. "I'm not saying",
"don't get me wrong", "some might say", and "a tempting approach would be" often
introduce one. Keep a tradeoff the reader faces or a real objection the writer
answers.

**Before**
> I'm not saying documentation doesn't matter. You could categorize the problem another way, but the issue is whether the agent can use the instruction when it acts.

**After**
> Can the agent use the instruction when it acts?

**Keep in a design note**
> Restarting the service would drop every active session, so we rotate the tokens in place.

## B. Rhythm by rule

### 6. Forced triads

Test each item for a distinct idea. Keep three real items, including their order
and relative importance. Cut the filler that makes a list sound complete. Watch
for the same habit across paragraphs, each with an example, an imagined benefit,
and a lesson.

**Before**
> The workshop offers connection, collaboration and community. Each person brings a draft and reads a partner's work.

**After**
> Bring a draft to the workshop. You'll swap with a partner, read what they wrote and get a reader for your own piece.

### 7. Repeated sentence openings

When consecutive sentences repeat the subject mechanically, combine them or
begin with the action. Check whole paragraphs for the same sequence of moves. A
repeated opening can carry a deliberate rhythm: "She came. She saw. She
conquered." works as written.

**Before**
> She checked the address. She checked the number on the door. She knocked.

**After**
> She checked the address against the number on the door before she knocked.

### 8. Dashes as the universal connector

**Stacks rule:** Generated copy uses periods, commas, colons, parentheses, and
regular hyphens. Voice samples do not override the project punctuation rule.
Preserve verbatim quotations, code, commands, paths, URLs, and established
numeric ranges (such as 20-25 C, 7-2, pp. 12-18).

When dashes repeatedly join clauses, make the relationship clear with words or
punctuation. Apply the same judgment to spaced dashes and double hyphens used as
clause connectors. *Weak alone.*

**Before**
> The policy - announced without warning - affects thousands of workers - and it takes effect today.

**After**
> The policy, announced without warning, takes effect today and affects thousands of workers.

**Keep (deliberate pause with regular punctuation)**
> I was going to say yes, then I saw the deposit.

### 9. Stacked qualifiers

Collapse redundant hedges like "could potentially" and "might arguably".
Preserve the actual degree of uncertainty, scope, safety notices, legal
conditions, and corrections. Ordinary hedges such as "perhaps" and "tends to"
are often precise. *Weak alone.*

**Before**
> It could potentially be argued that the survey might suggest returns are rising. We can't tell whether the policy caused it.

**After**
> The survey suggests returns may be rising. We can't tell whether the policy caused it.

### 10. Hyphenated pairs everywhere

Follow the writer's style guide. A phrase like "a well-documented process" often
becomes "the process is well documented" after the noun. Preserve compounds that
need their hyphens. Hyphenation alone calls for no rewrite. *Weak alone.*

### 11. Passive voice and missing subjects

Name the actor when doing so clarifies responsibility. Keep the passive when the
actor is unknown or irrelevant. Compact labels like "No configuration needed"
can work well in an interface. *Weak alone.*

**Before**
> An error was made on our end and you were charged twice. A refund was issued today.

**After**
> We charged you twice. I'm sorry about that. We refunded the extra charge today.

## C. Inflation and borrowed authority

### 12. Overused AI words

Look for clusters of vague judgments and formal connectors. Common examples
include "additionally", "crucial", "delve", "enduring", "intricate",
"landscape", "meaningful", "pivotal", "quietly", "robust", "showcase",
"tapestry", "testament", and "underscore".

Replace empty praise with detail. A precise technical term, a literal
description, or a word the writer likes can stay. A single match proves nothing.
*Weak alone.*

**Before**
> Additionally, the widespread adoption of pasta is an enduring testament to Italian influence on the Somali culinary landscape.

**After**
> Pasta dishes such as baasto became common in Somalia under Italian colonial rule.

**Keep**
> The key was in the lock. I turned it quietly so the dog wouldn't wake up.

### 13. Inflated significance

Watch for an ordinary change described as a milestone, a claim about a sweeping
trend, or an automatic prediction of success. Check stock sections about
challenges, awards, and future prospects. Keep real plans, awards, results, and
the writer's own judgment.

A precise day or tiny scene can make a generic benefit sound personal. If an
imagined stranger's reaction only dramatizes a result, end on the result.
Preserve a specific experience the writer recounts.

**Before**
> Exporting a 2 GB file used to take 14 minutes. Now it takes 11. That's the kind of improvement that changes how teams think about work. You feel it on a Tuesday afternoon when someone's waiting for a file.

**After**
> Exporting a 2 GB file now takes 11 minutes, down from 14.

**Keep**
> On Tuesday I used those three minutes to ring my dad back. He was still at the post office.

### 14. Vague connection or association

Name the relationship behind "associated with", "connected to", or "linked to"
when you know it. Keep the general wording if that is all you know. An
association in a study can be the exact finding.

**Before**
> I was involved in the family bakery from the age of ten, with responsibility for folding boxes.

**After**
> At ten, I folded boxes in the family bakery.

### 15. Shallow -ing phrases

Check what follows "highlighting", "underscoring", "reflecting", "symbolizing",
or "showcasing". Does the fact justify the interpretation? Keep an actual
consequence. Preserve the difference between a viewer's interpretation and the
artist's intent.

**Before**
> The last bus now leaves at 11:15, accommodating workers whose shifts end at 11.

**After**
> If your shift ends at 11, you have 15 minutes to catch the last bus. It leaves at 11:15.

### 16. Sales language

Replace praise like "breathtaking", "nestled in the heart of", "groundbreaking",
and "must-visit" with what the reader will find. Keep a pitch's enthusiasm,
offer, and call to action when they serve the writer's purpose.

**Before**
> Our charming guesthouse boasts an unbeatable location opposite the ferry terminal.

**After**
> When you get off the ferry, look across the street from the terminal. That's our guesthouse.

### 17. Borrowed authority

Distinguish a credit from an appeal to prestige. Keep relevant publications,
audience figures, and source attributions. When "experts say" or a list of
outlets stands in for an argument, name a source and what it said if you know
it. Otherwise remove the empty appeal.

**Before**
> Experts say the small print on our invoice is a major source of confusion. In our test, seven of ten people missed the due date.

**After**
> We asked ten people to read our invoice. Seven missed the due date in the small print.

**Keep in a biography**
> Her work has appeared in the Financial Times and Wired. She has more than 80,000 subscribers.

### 18. Avoiding is, are, and has

Use a simple verb when it carries the same meaning as "serves as", "stands as",
"boasts", or "features". Keep verbs that convey a temporary role, a service, or
an action.

**Before**
> The gallery serves as the group's exhibition space and boasts four separate rooms.

**After**
> The gallery is the group's exhibition space. It has four rooms.

## D. Formatting by rule

### 19. Bold as decoration

Remove emphasis that singles out every noun. Turn labeled lists into prose when
the labels merely repeat the items. Keep definitions a newcomer needs, steps,
warnings, and labels that help the reader compare options.

**Before**
> - **Search:** Search now checks invoice numbers.
> - **Exports:** Exports now include refunds.

**After**
> You can now search by invoice number. Exports include refunds too.

### 20. Decorative headings

Use headings that help the reader find something. Prefer sentence case unless
the publication uses a different style. Remove a repeated title, ornamental
dividers, and emojis that decorate every section. Keep symbols that convey
status or fit the writer's voice.

**Before**
> ## 🚀 All Six Options, On One Screen

**After**
> ## How the six options compare

### 21. Curly quotation marks

Editors often change quotation marks automatically. Follow the target format in
new prose. Preserve existing direct quotes exactly, including their delimiters.
*Weak alone.*

## E. Leftovers from the chat and the draft

### 22. Chatbot residue

Remove greetings, flattery, offers, and sign-offs left by an assistant in
standalone writing. Watch for "Great question!", "You're absolutely right", "I
hope this helps", and "Want me to go deeper?". Keep genuine requests in
correspondence.

**Before**
> Great question! Here's a summary. They moved the deadline to Thursday. Let me know if you'd like a deeper dive.

**After**
> They moved the deadline to Thursday.

**Keep**
> Let me know by noon if you can cover the shift. Otherwise I'll ask Jo.

### 23. Knowledge-limit disclaimers and guesses

Remove commentary about the model's training cutoff or its search. Keep an as-of
date, a gap in the record, or a source limitation when it affects
interpretation. A lack of information about a person tells you little about
their motives.

**Before**
> Information about her early life is not publicly available, suggesting she prefers to maintain a low profile.

**After**
> The sources say nothing about her early life.

Omit the sentence if the gap is irrelevant.

### 24. A heading repeated in the first sentence

Under a heading like "Performance", skip "Speed matters." Keep a summary that
tells the reader something the title does not.

**Before**
> ## Uptime
>
> Uptime is critical. We promise 99.9% uptime per 30-day month.

**After**
> ## Uptime
>
> We promise 99.9% uptime. In a 30-day month, that allows about 43 minutes of downtime.

### 25. Writing about the document instead of its subject

Cut narration about drafting, sourcing, or layout that adds nothing for the
reader. Watch for "the table below compares", "compiled from", and "was added to
replace". *Weak alone.*

Keep provenance, methods needed to reproduce results, and conventions readers
cannot infer. Preserve changes that matter in release notes, migrations, and
design decisions.

**Before**
> The figures in the table below are drawn from vendors' published prices. A blank indicates an unpublished price. A zero indicates a free service. The figures were checked in June.

**After**
> We checked vendors' published prices in June. A blank means the vendor didn't publish a price. Zero means the service is free.

## F. Writing for the wrong reader

### 26. Re-explaining what the reader knows

In a reply, lead with the decision or answer. Cut background the reader supplied
and reasoning they already accepted. Keep any evidence they asked for, the fact
that could change their mind, and what they need to do next.

Use the surrounding conversation when available. If the audience is unclear,
leave essential context in place. A standalone article needs more explanation
than the last message in a thread.

**Before**
> As you know, we agreed that we need 99% of requests under 400 ms. The results are in. Across 41,228 requests, 99.4% finished under 400 ms. So yes, we can ship today.

**After**
> Yes, we can ship today. Across 41,228 requests, 99.4% finished under 400 ms, beating our 99% target.

## Sources

The patterns draw on Wikipedia's [Signs of AI writing](https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing)
and edits to real drafts. [El Attar et al.](https://arxiv.org/abs/2606.04177) and
[Rallapalli et al.](https://aclanthology.org/2026.findings-emnlp.1375/) show how
much writing signals vary by model and genre.
