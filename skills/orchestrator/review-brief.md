# The brief every review shares

**The lead** points the review's task here (`~/work/orchestration-live/skills/orchestrator/review-brief.md`) and adds
only what is special: the PR, its head commit and, when it is stacked, its base, the task it was built for, the size
planned and the size it has, what the director accepted and so stays, and the two to four questions this change raises.
Keep the review's task open until the builder's fixes are in: the second round is a send-back.

**You review.** Change nothing: no commit on the branch, nothing posted on GitHub. Try things on throwaway copies.

1. Read the task it was built for: the director's words, the brief, what changed since, the worker's report. Then the
   whole diff, from the base to the named head.
2. **Is it what they asked for?** Name what is missing, and each change nobody asked for.
3. **Is it right?** Trace the code for faults a person or an agent would meet, and prove one with a focused test or a
   probe. With no fault to prove, probe the riskiest assumption. The worker's full test results on this commit stand:
   run only what your questions need.
4. **What can go?** Biggest first, with the lines saved and what the person would lose. For each guard, setting and
   option, name the real case it serves. The simplest version that still does what they asked wins.

**Report**, at most 500 words, on your task:

- The verdict first: merge as it is, or change first.
- Each finding: file and line, what triggers it, how likely that is in real use, and the smallest correction. A rare
  case no worse than today is one line, with no fix asked for.
- The cuts, with lines saved.
- What you ran, and what you did not check. Attach your probes.

**A second round** reads only the difference since the head you reviewed and the worker's answers: is each finding
settled, did a fix break anything, is any new code more than its case needs? At most 250 words.
