# Output Format

The deliverable of both intents: a verdict the session writes, followed by the transcript the tool rendered. `check` writes it twice: `council.md`, the checked record, and `council.html`, the same verdict and transcript as a designed page (the answer first, a table of who chose what, each member's final position, the transcript folded round by round). The page is what a reader is handed; the Markdown file is the record. `Council.ts check --verdict` reads the bold field labels below, so they are written exactly as shown, each on its own line.

## The verdict

```markdown
## Council: [the question, in a line]

**Call:** [Quick only: Proceed / Reconsider / Need full debate, and why in a sentence]

**Members:** [each member's letter and the model that ran, from the transcript]

**Missing:** [only when a lab did not answer: the lab, the round, the reason]

### Verdict

**Recommended path:** [one path, and why it beats the alternative a member argued for]

**Where they agree:** [what every member holds, and how firmly]

**Where they split:** [each pair the map shows apart and what they are apart on; "Nowhere" only when the map says consensus]

**Strongest objection standing:** [the best argument against the recommended path that nobody answered, in its author's terms]

**What would change it:** [the evidence or change that would flip the verdict]
```

## Output Requirements

- **Agreement comes from the map.** "They agree" and "they split" are read off the transcript's Computed map, never from an impression of the prose. A single round with no options has no measured agreement, and the verdict says so.
- **Must Include:** the members by the model that ran, and every missing lab.
- **Must Avoid:** a recommendation that averages the positions, consensus the map does not show, and an objection softened into a caveat.
- **Member Names:** the letter and model from the transcript, consistently; a member is never given another name.
- **The transcript is delivered as rendered.** `check` appends it under the verdict; it is not retyped, trimmed or summarized.
- **The verdict is written to be scanned.** The first sentence of the recommended path is the whole answer in a line, because the page shows it as its lede. A field that holds several points (the parts of the path, what every member holds, each pair that is apart) is written as one short bullet per point under its label, and the page shows them as cards. The header line is the question in under about ten words.
- **The reader gets the page.** What is shared or opened for a person is `council.html`, never `council.md`.
