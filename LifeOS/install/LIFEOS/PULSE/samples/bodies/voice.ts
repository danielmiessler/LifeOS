/**
 * The voice source's sample (Pulse ISA F67): an /api/observability/voice-events answer for an install whose assistant
 * has never spoken a notification, drawn as the Voice mark on the /agents title line. Twenty-four invented notifications
 * over the day before the anchor it is given, one of them failed, and the summary the mark reads (a delivery rate of
 * 96%), so repeated polls answer identical rows.
 */

const LINES = [
  "The notes app now works offline.",
  "Your reading summary is ready.",
  "Three tests failed in the export; fixing them now.",
  "The photo archive script is tidied up.",
  "Onboarding is down to three screens.",
  "Research on note formats is done.",
];

function voiceEvents(anchor: Date): Record<string, unknown> {
  const events = Array.from({ length: 24 }, (_, i) => {
    const failed = i === 7;
    return {
      timestamp: new Date(anchor.getTime() - (4 + i * 55) * 60_000).toISOString(),
      event: failed ? "voice_failed" : "voice_sent",
      message: LINES[i % LINES.length],
      status: failed ? "failed" : "sent",
      ...(failed ? { error: "The voice service did not answer in time." } : {}),
    };
  });
  return { events, summary: { total: events.length, sent: events.length - 1, failed: 1, successRate: 96 } };
}

export const routes = {
  "/api/observability/voice-events": voiceEvents,
};
