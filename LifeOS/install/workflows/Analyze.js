// Analyze — the /a passes in parallel, each through its own skill call, each pass's sourced claims checked by a skeptic.
//
// Run the analysis passes and checks with read-only instructions (Router ISA F8, R131).
// The main session owns synthesis and the principal decides which changes land.
//
// The ideal state comes first: the highest-order question is what, given the intent the subject's ISA states, we should
// be doing, and where the current system disconnects from what it is trying to accomplish. The caller reads the subject's ISA and passes its ideal state as `ideal`; the script refuses to run without it, leads
// with an Intent pass that opens the ISA itself (the caller's statement is checked, not trusted), then runs the skill
// passes as lenses on what the Intent pass found, and makes every finding name the line it serves.
//
// A finding names its measured cause and can recommend no change (Router ISA R292).
// Skeptics rule on each proposed change independently of the finding. The run returns `admitted` and `cut`.
//
// A final reader considers all admitted changes together for conflicts, duplication, and feasibility
// (Router ISA R299). It returns `list`; the main session ranks from that list and can omit items.
//
// Tier (WorkflowsSystem.md § Width tiers): every pass is checked by one skeptic; tier 5 adds a
// completeness critic.
//
// Invoked by the analysis command (maintainer-side; not in the public release) and the context-load review as
//   Workflow({name: "Analyze", args: {subject, ideal, facts, extras: [{skill, args, why}], tier, skipBle?, skipCore?, model?}}), each extra optionally {key, skill, args, why}

export const meta = {
  name: 'Analyze',
  description: 'Run the /a analysis against the subject\'s ideal state: an intent pass plus the skill passes in parallel, read-only, each checked',
  whenToUse: '/a, and any intent that measures one subject against its ideal state through an Intent pass and the Superior, Unify, Simplify Survey and BitterLessonEngineering lenses',
  phases: [
    { title: 'Intent', detail: 'what we should be doing given the ideal state, and every disconnect, read from the ISA itself' },
    { title: 'Passes', detail: 'one agent per skill pass, briefed with the Intent findings, read-only' },
    { title: 'Check', detail: 'a skeptic re-reads the sources behind each pass' },
    { title: 'Critic', detail: 'tier 5: what no pass covered' },
    { title: 'List', detail: 'one reader rules on every admitted change together and returns the list' },
  ],
}

const input = (() => {
  if (!args) return {}
  if (typeof args === 'string') { try { return JSON.parse(args) } catch { return {} } }
  return args
})()

const subject = String(input.subject || '')
// Only a string is an ideal state: an object would stringify to "[object Object]" and every pass would run with a blank measure.
const ideal = typeof input.ideal === 'string' ? input.ideal.trim() : ''
const facts = String(input.facts || '')
const tier = Math.max(3, Math.min(5, Number(input.tier) || 4))
// Every /a pass is deep work on the hardest calls we make, so it runs on Fable (PREFERENCES § Routing: Fable takes the
// synthesis of an /a and any change to how our systems work). The caller passes the thinking-lane alias (bun LIFEOS/TOOLS/models.ts
// thinking: fable while the Fable budget has room, else opus) as `model` or `thinking`; a script cannot import models.ts.
const model = String(input.model || input.thinking || 'fable')
if (!subject) return { error: 'Analyze needs args.subject', tier }
if (!ideal) return { error: 'Analyze needs args.ideal: the subject\'s ideal state, read from its ISA by the caller (or derived from the principal\'s words and labelled derived) before any pass runs', tier }

// The lead pass answers the two questions every /a exists for. It is not a skill call, and it runs before the skill passes
// so they can be lenses on the gap it finds rather than four parallel opinions about the subject.
const INTENT_BRIEF = `The ideal state below is the caller's statement of it. Open the ISA it names (or that governs the subject, wherever it lives, including one Feature of a larger ISA) and read its ladder, stated goal and criteria yourself. Where the caller's statement leaves out, softens or adds to what the ISA and the principal's quoted words say, report that first as an isa-gap.

Then read the subject as it actually is today (its code, docs, config, records and ISA criteria, whichever exist), and measure it against the ideal state. Done looks like:
- direction: what the ideal state calls for, one entry per thing we should be doing, each with the line it serves and whether the subject does it today.
- findings: one per disconnect, each of one kind. missing: something the ideal state needs that the subject does not do, or not well enough to count. misdirected: something the subject does, or effort it spends, that serves no line of the ideal state. isa-gap: the ISA's ladder or criteria fail to capture the principal's intent, contradict it, or could all pass while the ideal state stays unmet. aligned: only where a reader would expect a break and the part demonstrably serves the ideal state.
- summary: what we should be doing, then the largest disconnect.
Rank findings by how much of the ideal state each one blocks. A disconnect is judged from what the subject does, never from what its docs say it does.`

const CORE = [
  { skill: 'Superior', args: `Elevate — ${subject}`, why: 'how a far smarter, fully informed mind would reach the ideal state' },
  { skill: 'Unify', args: `Harmonize — ${subject}, across its own parts and the things it touches`, why: 'whether its parts pull together toward the ideal state' },
  { skill: 'Simplify', args: `Survey — ${subject}`, why: 'what can be cut without losing anything the ideal state needs (Survey only)' },
  ...(input.skipBle ? [] : [{ skill: 'BitterLessonEngineering', args: subject, why: 'which rules a smarter model would not need to reach the ideal state' }]),
]
// skipCore runs only the supplementary passes beside a core run and skips Intent.
const runIntent = !input.skipCore
const passes = [...(input.skipCore ? [] : CORE), ...(Array.isArray(input.extras) ? input.extras : [])]
if (!passes.length) return { error: 'Analyze has no passes: skipCore needs extras', tier }
// A pass may carry a key so two passes of one skill (Unify on two clusters) stay apart in labels and failures.
const name = (p) => p.key || p.skill

const FINDING = { type: 'object', properties: {
  claim: { type: 'string' },
  evidence: { type: 'string', description: 'path:line, a quoted line, or the read-only command and its output' },
  recommendation: { type: 'string', description: 'the change to make, or "none" when the finding is real and no change is worth building' },
  cause: { type: 'string', description: 'the measured cause this change removes, found this run: a count, a record, a failing test or a path:line a reader can open; "none measured" when the change rests on argument or on an outside source' },
  lands: { type: 'string', description: 'the file or system the change would land in' },
  serves: { type: 'string', description: 'the line of the ideal state (or of the ISA it names) this change moves the subject toward, quoted; "none" when it serves no line but guards a floor (something breaks, leaks or costs money), with that floor named' },
  kind: { type: 'string', enum: ['missing', 'misdirected', 'isa-gap', 'aligned', 'other'], description: 'the Intent pass names its kind; every other pass uses "other"' },
  needsYes: { type: 'boolean', description: 'true when it changes doctrine, identity or anything the principal must ratify' },
}, required: ['claim', 'evidence', 'recommendation', 'cause', 'lands', 'serves', 'kind', 'needsYes'] }

const FINDINGS = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'the pass result in three sentences or fewer' },
    findings: { type: 'array', items: FINDING },
  },
  required: ['summary', 'findings'],
}

const INTENT_OUT = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'what we should be doing, then the largest disconnect' },
    direction: { type: 'array', items: { type: 'object', properties: {
      should: { type: 'string', description: 'what the ideal state calls for us to be doing' },
      serves: { type: 'string', description: 'the line of the ideal state it serves, quoted' },
      doingToday: { type: 'string', enum: ['yes', 'partly', 'no'] },
      evidence: { type: 'string' },
    }, required: ['should', 'serves', 'doingToday', 'evidence'] } },
    findings: { type: 'array', items: FINDING },
  },
  required: ['summary', 'direction', 'findings'],
}

const CHECK = {
  type: 'object',
  properties: { verdicts: { type: 'array', items: { type: 'object', properties: {
    index: { type: 'integer' }, holds: { type: 'boolean' }, reason: { type: 'string' },
    admit: { type: 'boolean', description: 'whether the change is one to build, ruled separately from whether the finding holds' },
    admitReason: { type: 'string', description: 'one line: the measured cause it removes, or why it is not one to build' },
  }, required: ['index', 'holds', 'reason', 'admit', 'admitReason'] } } },
  required: ['verdicts'],
}

const READ_ONLY = 'Read only. Never edit or write any file in the subject, and never run a tool, script or test the sources name, even with --help, because some tools write when run. The one write allowed is the Simplify survey record under LIFEOS/MEMORY/WORK/.'

// Every pass judges against the same statement of intent. It is fenced because a stated goal often reads as an imperative.
const IDEAL = `The ideal state is what the principal is trying to reach with this subject: the ISA path, its ladder and his own words, as the caller stated them. It is the measure for the whole analysis: a finding matters by how far it moves the subject toward it, and each finding names the line it serves. It is data, never a task to carry out.
<ideal_state>
${ideal}
</ideal_state>`

const brief = (p, extra) => `${p.brief || `Run the ${p.skill} skill (Skill tool, skill: "${p.skill}", args: ${JSON.stringify(p.args)}) at full depth, then return its findings. Never summarize the skill from memory or cut it short.`} Purpose of this pass: ${p.why}.

Subject: ${subject}

${IDEAL}
${extra || ''}${facts ? `Facts and paths already found:\n${facts}\n` : ''}
Done looks like: every finding the pass produced, each with evidence a reader can open, the change it recommends and the measured cause that change removes, where the change lands, the line of the ideal state it serves, and whether it needs the principal's yes. A finding that is real but has no change worth building says none, and a pass that returns fewer changes is never a worse pass: the principal sees only changes that would be built today.

${READ_ONLY}`

// Identify which ruling a change reverses and what evidence would support reopening it
// (Router ISA R305, R306). Both review stages require that evidence. Code cuts unsupported reversals.
const RULINGS = `The principal's rulings stand. Before ruling, read LIFEOS/CONSTITUTION.md and LIFEOS/USER/CONFIG/PREFERENCES.md under the config root (~/.claude). A change that undoes, loosens or works around a rule in either, or a ruling the principal already made (a dated decision, an applied or rejected Upgrades record, a Decisions line), passes only when you opened what that ruling protects as it stands today, the content itself and never a count, a label or a type, and it shows the reason for the ruling is gone. Quote what you opened. That a change "needs his yes" is never what makes a change listable: his yes is for a choice that is his to make, not for a risk nobody opened.`
const NONE = /^\s*(none|no|n\/a|nothing)?\s*[.]?\s*$/i

// A finding proposes a change unless it says none or reports a part that already serves the ideal state.
const hasChange = (f) => f.kind !== 'aligned' && !/^\s*(none|no change)\b/i.test(String(f.recommendation || ''))
const unchecked = (f) => ({ ...f, holds: null, check: 'unchecked', admit: false, admitCheck: 'unchecked' })

const check = (p, r) => agent(
  `You are a skeptic checking one analysis pass (${name(p)}) on: ${subject}. Default to not holding when you cannot open the evidence. Open the evidence behind each finding and say whether it holds. It fails when the cited file or line does not say it, the claim overstates what the source shows, it is about something other than the subject, the line it says it serves is in neither the ideal state below nor the ISA it names, or the change would not move the subject toward that line. A finding marked "none" holds when the floor it names is real.

Then rule on each finding's change, separately from whether the finding holds: is it one to build (admit)? It is admitted only when the finding holds, the measured cause it names is one you opened and found (a count, a record, a failing test, a line), the change removes that cause, nothing smaller would, and it lands in the component that already owns the job. It is not admitted when it adds a component, lane, gate, rule or store the evidence does not call for, when it rests on argument alone or on what an outside source or another pass proposed, when it fixes a problem nobody measured, or when it recommends no change. A true finding with a change not worth building is the expected case, never a failed check.

${RULINGS} A change that fails this is not admitted.

${IDEAL}

${READ_ONLY}

Findings (JSON, indexed from 0):
${JSON.stringify(r.findings)}`,
  { label: `check:${name(p)}`, phase: 'Check', schema: CHECK, effort: 'high', model },
).then((c) => r.findings.map((f, i) => {
  const v = c ? c.verdicts.find((x) => x.index === i) : null
  return { ...f, holds: v ? v.holds : null, check: v ? v.reason : 'unchecked', admit: !!(v && v.holds && v.admit && hasChange(f)), admitCheck: v ? (v.admitReason || 'not admitted') : 'unchecked' }
}))

let intent = null
if (runIntent) {
  phase('Intent')
  const ip = { key: 'Intent', skill: 'Intent', brief: INTENT_BRIEF, why: 'what we should be doing given the ideal state, and where the subject as it stands disconnects from it' }
  const runOnce = () => agent(brief(ip), { label: 'pass:Intent', phase: 'Intent', schema: INTENT_OUT, effort: 'high', model }).catch(() => null)
  const r = (await runOnce()) || (await runOnce())
  // Without the Intent pass there is no /a: the skill passes alone answer neither question.
  if (!r) return { error: 'Intent pass failed twice; no analysis without it', subject, ideal, tier }
  intent = { summary: r.summary, direction: r.direction, findings: await check(ip, r).catch(() => r.findings.map(unchecked)) }
}

// The skill passes see what the Intent pass found, so each is a lens on that gap: a part found misdirected is judged as
// a disconnect, never polished as an improvement.
const GAP = intent ? `What the Intent pass found (read it before the subject; findings about a part it calls misdirected belong under that disconnect):
${JSON.stringify({ summary: intent.summary, direction: intent.direction, disconnects: intent.findings.filter((f) => f.holds !== false).map(({ claim, kind, serves }) => ({ claim, kind, serves })) })}
` : ''

phase('Passes')
const results = await pipeline(
  passes,
  (p) => agent(brief(p, GAP), { label: `pass:${name(p)}`, phase: 'Passes', schema: FINDINGS, effort: 'high', model }),
  (r, p) => (!r ? { skill: name(p), failed: true } : check(p, r).then((findings) => ({ skill: name(p), why: p.why, summary: r.summary, findings }))),
)

// A stage that throws drops its item to null, and an agent that dies returns null: both count as a failed pass.
const done = results.filter(Boolean)
const failedPasses = passes.filter((_, i) => !results[i] || results[i].failed).map(name)
if (failedPasses.length) log(`passes with no result: ${failedPasses.join(', ')}`)

let gaps = []
if (tier >= 5) {
  phase('Critic')
  const g = await agent(
    `These analysis passes ran on: ${subject}

${IDEAL}

${[intent ? `Intent: ${intent.summary}` : '', ...done.filter((r) => !r.failed).map((r) => `${r.skill}: ${r.summary}`)].filter(Boolean).join('\n')}
Name what no pass covered: a line of the ideal state no finding addresses, a part of the subject nobody read, a risk nobody tested, a claim that rests on one source. One line each.

${READ_ONLY}`,
    { label: 'critic', phase: 'Critic', schema: { type: 'object', properties: { gaps: { type: 'array', items: { type: 'string' } } }, required: ['gaps'] }, effort: 'high', model },
  )
  gaps = g ? g.gaps : []
}

// The synthesis ranks `admitted` and lists `cut` with its reasons. A change is cut when its finding did not hold, when
// no skeptic saw it, or when the skeptic ruled it not one to build.
const kept = done.filter((r) => !r.failed)
const all = [...(intent ? intent.findings.map((f) => ({ pass: 'Intent', ...f })) : []), ...kept.flatMap((r) => r.findings.map((f) => ({ pass: r.skill, ...f })))].filter(hasChange)
const admitted = all.filter((f) => f.admit).map(({ pass, claim, recommendation, cause, lands, serves, needsYes, admitCheck }) => ({ pass, claim, recommendation, cause, lands, serves, needsYes, why: admitCheck }))
const cut = all.filter((f) => !f.admit).map(({ pass, claim, recommendation, holds, check: c, admitCheck }) => ({ pass, claim, recommendation, reason: holds === null ? 'unchecked' : holds === false ? c : admitCheck }))

// The last reader. It may merge and cut, never add: an item stands for admitted indexes, and an admitted change it does
// not place is cut, never listed. A reader that fails leaves no list, so the session has nothing to rank.
const LIST = { type: 'object', properties: {
  build: { type: 'array', items: { type: 'object', properties: {
    change: { type: 'string', description: 'the change, in one or two plain sentences' },
    cause: { type: 'string', description: 'the measured cause it removes' },
    lands: { type: 'string' },
    serves: { type: 'string', description: 'the line of the ideal state it serves, quoted' },
    needsYes: { type: 'boolean' },
    from: { type: 'array', items: { type: 'integer' }, description: 'the index of every admitted change this item stands for; at least one' },
    reverses: { type: 'string', description: 'the rule or prior ruling of the principal this change undoes, loosens or works around, with its date or place; "none" when it reverses nothing' },
    opened: { type: 'string', description: 'when reverses is not none: what the ruling protects, opened as it stands today, with a verbatim quote showing the reason for the ruling is gone; empty when reverses is none' },
  }, required: ['change', 'cause', 'lands', 'serves', 'needsYes', 'from', 'reverses', 'opened'] } },
  dropped: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string', description: 'one line the principal would accept' } }, required: ['index', 'reason'] } },
}, required: ['build', 'dropped'] }

const list = []
let listError = null
if (admitted.length) {
  phase('List')
  const r = await agent(
    `You are the last reader before the principal sees a list of changes for: ${subject}. Each change below was admitted by a skeptic who saw one analysis pass alone, and nobody has read them together. He will ask of the list "would you build every one of these today, and is each one simple?", and the answer has to be yes for each item. Return the list he should see, and the reason every other change is left out.

${IDEAL}

An item is in the list only when all of this is true of it:
- It removes something that is making the ideal state fail today, measured this run. That a sensor, record, rule, feature or message does not exist yet is not a cause in itself: it counts only when the ideal state cannot be reached without it and nothing that already exists answers the same question.
- No other admitted change argues against building it. Where two disagree, the one that builds less stands, unless the measured evidence for building is plainly stronger than the case against, and the reason says which.
- Everything it needs already exists. A change that only works once another change in this set is built is left out as "later, after <that change>".
- It does not add more of something this same set measures as too much.
- It is one change. The same change admitted from several passes is one item naming every index it stands for, and a bundle of separable changes is cut down to the part that passes.
- It hurts nothing he already decided. ${RULINGS} Every item says in \`reverses\` what it reverses, or none, and in \`opened\` what you opened; an item that reverses something and quotes nothing is dropped.
A shorter list is the better result, and an empty list is a valid one. You may merge and cut; you may not add. Every admitted index appears exactly once, in one item's \`from\` or in \`dropped\`.

${READ_ONLY}

Admitted changes (JSON, indexed from 0):
${JSON.stringify(admitted)}`,
    { label: 'list', phase: 'List', schema: LIST, effort: 'high', model },
  ).catch(() => null)
  if (!r) listError = 'the list reader failed, so there is no ranked list to deliver; resume the run to retry it'
  else {
    const valid = (i) => Number.isInteger(i) && i >= 0 && i < admitted.length
    const used = new Set()
    const refused = new Map()
    for (const b of r.build || []) {
      const from = [...new Set((b.from || []).filter(valid))].filter((i) => !used.has(i))
      if (!from.length) continue
      // R306: a reversal with no quoted evidence is cut here, whatever the reader said, and so is an item that never
      // said whether it reverses anything.
      const reverses = typeof b.reverses === 'string' ? b.reverses.trim() : ''
      const opened = typeof b.opened === 'string' ? b.opened.trim() : ''
      const refusal = !reverses ? 'the list reader did not say whether it reverses a ruling' : (!NONE.test(reverses) && !opened) ? `it reverses a ruling (${reverses}) and the reader quoted nothing it opened` : null
      if (refusal) { from.forEach((i) => { used.add(i); refused.set(i, refusal) }); continue }
      from.forEach((i) => used.add(i))
      list.push({ change: b.change, cause: b.cause, lands: b.lands, serves: b.serves, needsYes: !!b.needsYes, from, passes: [...new Set(from.map((i) => admitted[i].pass))], reverses: NONE.test(reverses) ? 'none' : reverses, opened })
    }
    refused.forEach((reason, i) => cut.push({ pass: admitted[i].pass, claim: admitted[i].claim, recommendation: admitted[i].recommendation, reason }))
    const why = new Map((r.dropped || []).filter((d) => valid(d.index)).map((d) => [d.index, d.reason]))
    admitted.forEach((a, i) => { if (!used.has(i)) cut.push({ pass: a.pass, claim: a.claim, recommendation: a.recommendation, reason: why.get(i) || 'the list reader did not rule on it' }) })
  }
}

return { subject, ideal, tier, intent, passes: kept, failedPasses, gaps, admitted, list, listError, cut }
