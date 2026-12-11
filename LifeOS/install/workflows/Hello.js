// Minimal smoke-test workflow — proves /workflows can find and run a file.
//
// The workflow runtime supplies the script globals. agent() takes the prompt first.

export const meta = {
  name: 'Hello',
  description: 'smoke-test workflow',
  phases: [{ title: 'Greet', detail: 'one agent, one sentence' }],
}

phase('Greet')
const greeting = await agent('Say hello in one short sentence.', { label: 'greet' })

return { greeting }
