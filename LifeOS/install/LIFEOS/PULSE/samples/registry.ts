/**
 * The shipped sample set's metadata (Pulse ISA F67, ISC-1324..1328). Bodies live in `bodies/<source>.ts` and load only
 * when a never-set-up answer needs one (`overlay.ts`), so an install with its own data never downloads a sample.
 *
 * A source is sampled exactly while its own module answers `configured: false` (never set up) for one of its `routes`,
 * or, for a composite answer, while the composite files that part under `unavailable[part]`. Real data in one source
 * removes that source's sample and only that one (ISC-1327).
 *
 * Every `/api/…` path the dashboard source names is classified in exactly one place: a source's `routes`, `details` or
 * `creates`, `ACTIONS`, `NOT_USER_DATA` or `PENDING`, and every route the daemon answers that the dashboard does not read is
 * in `DAEMON_ONLY` (ISC-1328, tests/samples.test.ts). A route that only a page the release withholds reads is classified
 * outside the shipped tree. PENDING is empty and ships empty: a user-data route lands with its source or not at all.
 *
 * Nothing under LIFEOS/PULSE outside `samples/` and `Observability/src` imports this directory: the daemon never emits a
 * sample, so no server reader can count one (ISC-1326).
 */

/** The step that makes a source the reader's own. */
export type SampleStep = "import" | "interview" | "connect" | "set up";

/** One action on a sample surface: the step it starts, its button label, and the exact prompt it copies. */
export interface SampleAction {
  step: SampleStep;
  label: string;
  /** Shipped product text only: never a name, a path of the reader's or anything a request supplied. */
  prompt: string;
}

/** What a sampled answer carries in `sample` (or, for a composite, in `samples[part]`), and what SampleMark draws. */
export interface SampleTag extends SampleAction {
  source: string;
  /** The composite part this tag covers; absent when the whole answer is the sample. */
  part?: string;
}

/** One part of a composite answer: the fields the sample replaces while the composite says the part is unset. */
export interface SamplePart extends SampleAction {
  fields: readonly string[];
}

export interface SampleSource {
  source: string;
  /** The action for the routes sampled whole; absent only when every route is sampled by parts. */
  make?: SampleAction;
  /** Exact GET routes (no query) this source samples, whole or by parts. */
  routes: readonly string[];
  /** Composite routes: route → part key (the composite's `unavailable` key) → part. */
  parts?: Readonly<Record<string, Readonly<Record<string, SamplePart>>>>;
  /** Dynamic GETs that hang off this source. */
  details: readonly string[];
  /** Writes that make this source the reader's own. */
  creates: readonly string[];
  /**
   * True when every one of this source's actions names a step that ships with LifeOS (a public command, skill, tool or
   * path); false when some action names none and so asks the assistant to help set it up. ISC-1325 checks it against
   * the prompts (tests/samples.test.ts, the shipped-step check).
   */
  shippedStep: boolean;
}

export const SOURCES: readonly SampleSource[] = [
  {
    source: "telos",
    make: {
      step: "interview",
      label: "Begin interview",
      prompt: "/interview: I just installed LifeOS. Interview me about my mission, goals, problems, challenges and strategies, then write my answers into my TELOS files.",
    },
    routes: ["/api/telos/overview"],
    details: [],
    creates: ["/api/telos/file"],
    shippedStep: true,
  },
  {
    source: "today",
    routes: ["/api/today"],
    parts: {
      "/api/today": {
        calendar: {
          step: "connect",
          label: "Connect a calendar",
          prompt: "Help me connect my calendar to LifeOS so Pulse's Today page shows my agenda. Check which calendar integration this install supports and walk me through setting it up.",
          fields: ["agenda"],
        },
        health: {
          step: "connect",
          label: "Connect health data",
          prompt: "Help me connect my health data to LifeOS so Pulse's Today page shows my sleep and readiness. Start with bun LIFEOS/TOOLS/InstallHealthSync.ts and walk me through it.",
          fields: ["health"],
        },
        prioritize: {
          step: "set up",
          label: "Set up Prioritize",
          prompt: "Use the Prioritize skill to set me up: fill in its config for this install, then run prioritize so Pulse's Today page shows my own next move and what you would do once I say so.",
          fields: ["recommendation", "call"],
        },
        work: {
          step: "connect",
          label: "Connect a work board",
          prompt: "Help me connect a work board to LifeOS: bind a private GitHub repo as my work board, so Pulse's Today page shows my own work in motion.",
          fields: ["work", "motion"],
        },
        // Filed only while every blocker source (the board, Achilles and Vigil) is unset, so a real one is never hidden.
        blockers: {
          step: "set up",
          label: "Set up blockers",
          prompt: "Help me set up the sources behind the Blockers card on Pulse's Today page: a work board for blocked cards, Vigil for system alerts, and a first security audit for open findings.",
          fields: ["blockers"],
        },
        mood: {
          step: "set up",
          label: "Log your first check-in",
          prompt: "Help me start logging check-ins: explain the mood and energy scale, then log my first check-in (for example M4 E3) so Pulse's Today page shows my own Mind card.",
          fields: ["mood"],
        },
        deliveries: {
          step: "set up",
          label: "Track deliveries",
          prompt: "Help me set up deliveries tracking so the Deliveries card on Pulse's Today page shows what is on its way to me.",
          fields: ["deliveries"],
        },
        week: {
          step: "set up",
          label: "Track matters",
          prompt: "Help me set up matters tracking so the This week card on Pulse's Today page shows the dated steps of the things I am tracking, such as a permit or a trip.",
          fields: ["week"],
        },
        goals: {
          step: "set up",
          label: "Write your goals",
          prompt: "Help me write my goals into TELOS so Line of sight on Pulse's Today page shows what today, this week and this month ask of me toward each one.",
          fields: ["horizons"],
        },
        todos: {
          step: "set up",
          label: "Ask for a reminder",
          prompt: "Help me set a reminder or a follow-up so the To do card on Pulse's Today page lists what you are tracking for me. Ask me what I want to be reminded of.",
          fields: ["todos"],
        },
      },
    },
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "agents",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do, and hand one small step to a subagent, so Pulse's Agents page shows my first activity.",
    },
    routes: ["/api/events/recent"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "achilles",
    make: {
      step: "set up",
      label: "Run a security audit",
      prompt: "/sa Run my first security audit: run every finder, file what they find in Achilles, and tell me how exposed I am.",
    },
    routes: ["/api/achilles"],
    details: ["/api/achilles/report"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "threatmodel",
    make: {
      step: "set up",
      label: "Start a risk register",
      prompt: "Use the ThreatModel skill to start my risk register: create it, ask me what I run and what could go wrong, then add my first standing risks with their likelihood, impact, owner and review date.",
    },
    routes: ["/api/threatmodel"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "cassandra",
    make: {
      step: "interview",
      label: "Write your risks",
      prompt: "/interview Help me write my life risks into the Risks section of my TELOS: the few ways my life could go off track, each with its likelihood, impact, owner, review date, and what prevents, watches and answers it.",
    },
    routes: ["/api/cassandra"],
    details: ["/api/cassandra/show/*", "/api/cassandra/relations/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "vigil",
    make: {
      step: "set up",
      label: "Install Vigil",
      prompt: "Use the Vigil skill to install Vigil on this machine: check my Vigil policy, start the five-minute tick, and confirm the first tick shows on Pulse's Vigil page.",
    },
    // /watcher's health and running scan read this machine and stay real; only the parts a watcher fills (each check's
    // first reading, what was caught, the long-running findings) are sampled, and only before Vigil's first tick
    // (Pulse ISA F67, Decisions 2026-12-06 14:20). Every part starts the same step: the watchers are Vigil's.
    routes: ["/api/vigil", "/api/vigil/health", "/api/vigil/running"],
    parts: {
      "/api/vigil/health": {
        checks: { step: "set up", label: "Start the watchers", prompt: "Use the Vigil skill to install Vigil on this machine: check my Vigil policy, start the five-minute tick, and confirm the first tick shows on Pulse's Vigil page.", fields: ["sample_checks"] },
        caught: { step: "set up", label: "Start the watchers", prompt: "Use the Vigil skill to install Vigil on this machine: check my Vigil policy, start the five-minute tick, and confirm the first tick shows on Pulse's Vigil page.", fields: ["caught", "caught_total"] },
      },
      "/api/vigil/running": {
        findings: { step: "set up", label: "Start the watchers", prompt: "Use the Vigil skill to install Vigil on this machine: check my Vigil policy, start the five-minute tick, and confirm the first tick shows on Pulse's Vigil page.", fields: ["findings"] },
      },
    },
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "attack-surface",
    make: {
      step: "set up",
      label: "Set up scanning",
      prompt: "Help me set up attack-surface monitoring in LifeOS: list the sites and cloud workers I run, then set up a scheduled scan of them so Pulse's Security page shows real findings.",
    },
    routes: ["/api/security/attack-surface"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "work",
    make: {
      step: "set up",
      label: "Connect your work",
      prompt: "/interview setup: I just installed LifeOS. Help me connect my work tracking by binding a private GitHub repo for my work items, so Pulse's Work page shows my own board.",
    },
    routes: ["/api/work", "/api/work/board"],
    details: ["/api/work/card/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "work-projects",
    make: {
      step: "interview",
      label: "Add your projects",
      prompt: "/interview: I just installed LifeOS. Ask me about the projects I'm working on, one at a time, and add each one to my projects file so Pulse's Work page lists them.",
    },
    routes: ["/api/projects"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "apps",
    make: {
      step: "interview",
      label: "Add your apps",
      prompt: "/interview: I just installed LifeOS. Ask me about the apps I build for a Mac, an iPhone or Apple TV, and add each one's project and repo to my projects file so Pulse's Apps page shows them.",
    },
    routes: ["/api/projects/apps"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "prioritize",
    make: {
      step: "set up",
      label: "Set up Prioritize",
      prompt: "Use the Prioritize skill to set me up: fill in its config for this install, then run prioritize so Pulse's Prioritize page ranks my own work.",
    },
    routes: ["/api/prioritize"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "review",
    make: {
      step: "set up",
      label: "Start your first review",
      prompt: "Use the Workflows skill to install the workflow dispatcher so the shipped daily review runs, then run the review-daily workflow once now, so Pulse's Review page shows my own decisions and queue.",
    },
    routes: ["/api/review"],
    details: ["/api/review/detail/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "errata",
    make: {
      step: "set up",
      label: "File your first feedback",
      prompt: "Show me how /er works, then help me file my first piece of feedback about LifeOS with it, so Pulse's Errata page shows where my own complaints stand.",
    },
    routes: ["/api/review/complaints", "/api/review/complaints/story"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "assay",
    make: {
      step: "set up",
      label: "Set up Assay",
      prompt: "Use the Assay skill to set Assay up for this install: build one small eval suite and run it, then register a judgment caller, so Pulse's Assay page shows my own suites, receipts and callers.",
    },
    routes: ["/api/assay"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "lanes",
    make: {
      step: "set up",
      label: "Set up your lanes",
      prompt: "Help me set up my lanes in LifeOS: choose which of my workflows keep my current state fresh, keep my ideal state written down, close gaps and reach my phone, and write them into my lanes file, so Pulse's State page shows my own four lanes.",
    },
    routes: ["/api/ideal-state/lanes"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "velocity",
    make: {
      step: "import",
      label: "Count my commits",
      prompt: "Help me set up Velocity in LifeOS so Pulse counts my own commits: check which repos my velocity config should count, then run bun LIFEOS/TOOLS/ShippingVelocity.ts. The Recount now button on the Velocity Commits view runs the same count.",
    },
    routes: ["/api/velocity/meta", "/api/velocity/query", "/api/velocity/presets"],
    details: [],
    creates: ["/api/velocity/refresh"],
    shippedStep: true,
  },
  {
    source: "velocity-deeds",
    make: {
      step: "set up",
      label: "Track what each repo gained",
      prompt: "Help me set up Velocity's deeds and pull request counts in LifeOS: add a deeds block for my repos to my velocity config, then recount, so Pulse's Velocity page shows my caps, fixes, tends and merged pull requests.",
    },
    routes: ["/api/velocity/deeds", "/api/velocity/prs"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "velocity-workshop",
    make: {
      step: "import",
      label: "Read my sessions",
      prompt: "Help me fill the Workshop view of Velocity in LifeOS: set up the collector that reads my own session transcripts and schedule it, so Pulse shows how much agent work each of my prompts buys.",
    },
    routes: ["/api/velocity/workshop"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "router",
    make: {
      step: "set up",
      label: "Record my routes",
      prompt: "Help me set up the Router page in LifeOS: run bun LIFEOS/ROUTER/RouteLedger.ts roll --days 30 to record my recent turns from my session transcripts, then schedule that roll nightly, so Pulse's Router page shows which models do my work.",
    },
    routes: ["/api/router"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "books",
    routes: ["/api/books"],
    parts: {
      "/api/books": {
        favorites: {
          step: "interview",
          label: "Add your favorite books",
          prompt: "Use the Telos skill to add my favorite books to LifeOS: ask me which books shaped me, then write each one with its author into my TELOS/BOOKS.md under a category.",
          fields: ["count", "lastUpdated", "groups"],
        },
        library: {
          step: "connect",
          label: "Connect a reading list",
          prompt: "Help me connect a reading list to LifeOS so Pulse's Books page shows every book I have read: write a small reading-list provider module that exports readingList(), and name it as reading_list_tool under [books] in my PULSE.user.toml.",
          fields: ["library"],
        },
      },
    },
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "share",
    make: {
      step: "set up",
      label: "Set up file sharing",
      prompt: "Help me set up file sharing for LifeOS so Pulse's Share page lists my links: I need a share command from a self-hosted share service on this machine, or SHARE_CLI pointed at one. Check what this install supports and walk me through it.",
    },
    routes: ["/api/share"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "content",
    make: {
      step: "set up",
      label: "Start the content pipeline",
      prompt: "Help me start the LifeOS content pipeline so Pulse's Content page shows my recordings moving from drop to published. Start with bun LIFEOS/TOOLS/InstallConveyorWatcher.ts and bun LIFEOS/TOOLS/InstallConveyorRunner.ts, then walk me through my first drop.",
    },
    routes: ["/api/content"],
    details: ["/api/content/stream"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "corpus",
    make: {
      step: "connect",
      label: "Connect your published work",
      prompt: "Help me connect my published work to LifeOS so Pulse shows my publishing record. This install ships no service that indexes it, so check what Pulse's corpus answer expects, then help me build or connect an index of my blog, newsletter and videos and turn on corpus in my PULSE.user.toml.",
    },
    routes: ["/api/corpus"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "cortex",
    make: {
      step: "import",
      label: "Import your notes",
      prompt: "Help me bring my existing notes into my LifeOS memory as people, companies, ideas and research notes, then build my memory graph with bun LIFEOS/TOOLS/MemoryGraph.ts build --all. Use the Migrate skill, and add it first with lifeos add Migrate if it is not installed.",
    },
    routes: ["/api/memory/graph"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "memory",
    make: {
      step: "interview",
      label: "Begin interview",
      prompt: "/interview: I just installed LifeOS. Interview me about who I am and how I like to work, so my assistant starts remembering me and the memory review begins.",
    },
    routes: ["/api/memory", "/api/memory/vitals"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "wiki",
    routes: ["/api/wiki"],
    parts: {
      "/api/wiki": {
        memory: {
          step: "import",
          label: "Import your notes",
          prompt: "Help me bring my existing notes (Obsidian, Notion, Apple Notes or plain Markdown) into my LifeOS memory as people, companies, ideas and research notes. Use the Migrate skill, and add it first with lifeos add Migrate if it is not installed.",
          fields: ["memory"],
        },
      },
    },
    details: ["/api/wiki/knowledge/*/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "fleet",
    make: {
      step: "set up",
      label: "Enroll this machine",
      prompt: "Help me add this machine to my LifeOS fleet so Pulse's Fleet page can watch it: run bun LIFEOS/FLEET/Fleet.ts enroll with a short name for it, --self and --owned, then show me the roster.",
    },
    routes: ["/api/fleet"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "relay",
    make: {
      step: "set up",
      label: "Set up Relay",
      prompt: "Help me set up Relay so I can text my assistant from my phone. Walk me through the guide in LIFEOS/DOCUMENTATION/Setup/Relay.md one step at a time.",
    },
    routes: ["/api/relay/status"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "conduit",
    make: {
      step: "set up",
      label: "Start capturing",
      prompt: "Help me turn on Conduit, LifeOS's local activity capture, so Pulse's Conduit page shows my day: tell me what it captures, then run bun LIFEOS/PULSE/Conduit/InstallConduit.ts and bun LIFEOS/PULSE/Conduit/InstallConduitInsight.ts.",
    },
    routes: ["/api/conduit/today", "/api/conduit/recent", "/api/conduit/sources", "/api/conduit/insight"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "performance",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do and hand one small step to a subagent, so Pulse's Performance page starts counting my session costs and tool calls.",
    },
    routes: ["/api/performance/cost", "/api/performance/failures"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "anthropic-cost",
    make: {
      step: "set up",
      label: "Run the cost tracker",
      prompt: "Run bun LIFEOS/TOOLS/CostTracker.ts to take the first reading of my Anthropic subscription use, API spend and call sites, then help me schedule it hourly so Pulse's Anthropic tab stays current.",
    },
    routes: ["/api/performance/anthropic-cost"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "hillclimb",
    make: {
      step: "set up",
      label: "Start your first climb",
      prompt: "/hc: survey what is worth improving in my LifeOS, then start a climb on the top hill.",
    },
    routes: ["/api/hillclimb"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "evals",
    make: {
      step: "set up",
      label: "Run your first eval",
      prompt: "Use the Assay skill to build a small eval suite for one thing I care about and run it, so Pulse's Algorithm page shows its results.",
    },
    routes: ["/api/evals"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "algorithm-summary",
    routes: ["/api/algorithm-tab"],
    parts: {
      "/api/algorithm-tab": {
        summary: {
          step: "set up",
          label: "Set up explanations",
          prompt: "Help me set up the plain-language explanations on Pulse's Algorithm page: switch on the algorithm-tab-summary workflow in my workflows folder (or write one whose step runs bun LIFEOS/PULSE/modules/algorithm-tab.ts regenerate if it is missing), then run it once.",
          fields: ["summary"],
        },
      },
    },
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "workflows",
    make: {
      step: "set up",
      label: "Make your first workflow",
      prompt: "Use the Workflows skill to make my first workflow: suggest a small daily one that fits how I work, create it, and run it once so Pulse's Workflows page shows its runs.",
    },
    routes: ["/api/workflows/activity"],
    details: ["/api/workflows/run-values"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "vera",
    make: {
      step: "set up",
      label: "Add your first profile",
      prompt: "Help me add my first Vera profile: set Vera up with bun LIFEOS/VERA/Vera.ts init, record a few sourced claims about a public figure whose work I read with its add command, then run export-pulse so Pulse's Vera page shows my own profiles.",
    },
    routes: ["/api/vera"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "synapse",
    make: {
      step: "import",
      label: "Capture your first note",
      prompt: "Use the Cortex skill to save my first article or video into my Knowledge Archive (/cortex ingest <url>), so Pulse's Synapse page starts counting what I capture. Then tell me which other capture sources this install supports and help me pick one.",
    },
    routes: ["/api/synapse"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "socrates",
    make: {
      step: "set up",
      label: "Seed your first questions",
      prompt: "Help me set up Socrates: seed my first standing questions with bun LIFEOS/SOCRATES/Socrates.ts seed, change them to what I actually care about, then run the first check with bun LIFEOS/SOCRATES/Socrates.ts tick so Pulse's Socrates page shows my own answers.",
    },
    routes: ["/api/socrates"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "local",
    make: {
      step: "set up",
      label: "Set up your town",
      prompt: "Help me set up local intelligence for my town so Pulse's Local page shows my own civic digest. Check what this install needs for it (my town and the public data sources for it) and walk me through each step.",
    },
    routes: ["/api/local-intelligence", "/api/local-intelligence/history"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "gear",
    make: {
      step: "interview",
      label: "Start your inventory",
      prompt: "Help me start my gear inventory: interview me about what I own, area by area (computers, studio, network, home, health, everyday carry, software), and write it into USER/GEAR.md in place of the template's example rows, so Pulse's Gear page shows my own kit. If I already keep a list somewhere, read it and bring it in instead.",
    },
    routes: ["/api/assets"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "atlas",
    make: {
      step: "set up",
      label: "Run the first sweep",
      prompt: "Help me run the first Census sweep with bun LIFEOS/CENSUS/estate/Estate.ts sync, so Pulse's Atlas page maps the projects, services and accounts I actually run. Tell me what each collector reads before it runs.",
    },
    routes: ["/api/atlas", "/api/atlas/insights"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "ledger",
    make: {
      step: "set up",
      label: "Run the integrity check",
      prompt: "/ic: run the integrity check so Pulse's Ledger page records its first run. Then explain how system updates and deploys get recorded there as I change my system.",
    },
    routes: ["/api/ledger"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "air",
    make: {
      step: "connect",
      label: "Connect an air monitor",
      prompt: "Help me connect my AirGradient air monitors to LifeOS so Pulse's Air page shows their readings: save my AirGradient API token as AIRGRADIENT_TOKEN and schedule the shipped poller, LIFEOS/PULSE/checks/airgradient-poll.ts, to run every few minutes.",
    },
    routes: ["/api/life/air"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "business",
    make: {
      step: "set up",
      label: "Set up your company",
      prompt: "Help me set up my company in LifeOS so Pulse's Business page shows it: create my company's folder under WORK/YOUR_COMPANIES with a README profile and a REVENUE folder, and write last month's revenue report there as YYYY-MM.md with a summary, revenue by product and an accounts table.",
    },
    routes: ["/api/life/business"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "growth",
    make: {
      step: "connect",
      label: "Connect your audience",
      prompt: "Help me connect my newsletter, video channel and website numbers to LifeOS so Pulse's Growth page shows my audience: write a Growth tool in my USER CUSTOMIZATIONS/TOOLS folder whose fetchGrowth() returns them, reading each platform's API with keys kept in my LifeOS secrets.",
    },
    routes: ["/api/life/growth"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "health",
    make: {
      step: "connect",
      label: "Connect health data",
      prompt: "Help me connect my health data to LifeOS so Pulse's Health page shows my sleep, recovery and activity. Start with bun LIFEOS/TOOLS/InstallHealthSync.ts and walk me through it, then use /interview to fill in my health notes.",
    },
    routes: ["/api/life/health"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "finances",
    make: {
      step: "import",
      label: "Import your finances",
      prompt: "Help me bring my existing money notes, statements or spreadsheets into my LifeOS FINANCES files (accounts, income, expenses, investments and plan) so Pulse's Finances page shows my own numbers. Use the Migrate skill, and add it first with lifeos add Migrate if it is not installed.",
    },
    routes: ["/api/life/finances", "/api/life/finances/recurring", "/api/life/finances/signups"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "house",
    make: {
      step: "set up",
      label: "Set up your home",
      prompt: "Help me set up my home devices in LifeOS so Pulse's House page shows my lights, vacuums, thermostats, cameras and energy: find which home integrations this install supports and set up the house poller that writes the house cache.",
    },
    routes: ["/api/house", "/api/house/efficiency", "/api/homesecurity"],
    details: ["/api/homesecurity/events", "/api/homesecurity/frame", "/api/homesecurity/snapshot", "/api/homesecurity/clip"],
    creates: [],
    shippedStep: false,
  },
  {
    source: "usage",
    make: {
      step: "set up",
      label: "Start tracking usage",
      prompt: "Help me start tracking my assistant usage so Pulse's Usage page fills in: run bun LIFEOS/TOOLS/UsageAggregator.ts once, then schedule it nightly with bun LIFEOS/TOOLS/InstallUsageAggregator.ts.",
    },
    routes: ["/api/usage/summary", "/api/usage/trend", "/api/usage/models", "/api/usage/overage"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "accounts",
    make: {
      step: "connect",
      label: "Add your accounts",
      prompt: "/acct login: Add my Claude and Codex logins to the account registries in LIFEOS/USER/CONFIG (anthropic-accounts.json and openai-accounts.json), replacing the template's example address, and sign each one in, so Pulse's Usage page shows each account's limits and headroom.",
    },
    routes: ["/api/usage/accounts", "/api/usage/codex"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "life",
    make: {
      step: "interview",
      label: "Begin interview",
      prompt: "/interview: I just installed LifeOS. Interview me about where each area of my life stands now, my mission and my goals, then write my answers into my TELOS files.",
    },
    routes: ["/api/life/home", "/api/life/goals"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "projects",
    make: {
      step: "interview",
      label: "Add your projects",
      prompt: "/interview: Ask me about the projects I am working on, one at a time, and add each to my PROJECTS file with its folder and address.",
    },
    routes: ["/api/life/work"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "affirmation",
    make: {
      step: "set up",
      label: "Choose an affirmation",
      prompt: "Use the Telos skill to help me choose my first affirmation and set it as Active in my TELOS AFFIRMATIONS file; each day I do my reps I will log a bare A with the StateLog skill to keep the streak.",
    },
    routes: ["/api/life/affirmation"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "user-index",
    make: {
      step: "import",
      label: "Import your notes",
      prompt: "Help me bring my existing notes, documents and assistant instructions into my LifeOS USER files, so Pulse's System Context counts my own files. Use the Migrate skill, and add it first with lifeos add Migrate if it is not installed.",
    },
    routes: ["/api/user-index"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "capabilities",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do, using a skill and a subagent along the way, so Pulse's capability strip shows my first hour of use.",
    },
    routes: ["/api/capabilities"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "voice",
    make: {
      step: "connect",
      label: "Turn on voice",
      prompt: "Help me turn on spoken notifications in LifeOS: check which voice setup this install supports, walk me through it, and send one test notification so Pulse's Agents page shows voice delivery.",
    },
    routes: ["/api/observability/voice-events"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "tool-failures",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do and run one small task, so Pulse's Agents page shows how my sessions' tool calls are going.",
    },
    routes: ["/api/observability/tool-failures"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "replay",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Use the Replay skill to start my record: run a short first session so the LifeOS hooks write their first rows, then verify the record, so Pulse's Replay page shows my own record.",
    },
    routes: ["/api/replay", "/api/replay/moment"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "achilles-banner",
    make: {
      step: "set up",
      label: "Run a security audit",
      prompt: "/sa Run my first security audit: run every finder, file what they find in Achilles, and tell me how exposed I am.",
    },
    routes: ["/api/achilles/banner"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "wiki-graph",
    routes: ["/api/wiki/graph"],
    parts: {
      "/api/wiki/graph": {
        memory: {
          step: "import",
          label: "Import your notes",
          prompt: "Help me bring my existing notes (Obsidian, Notion, Apple Notes or plain Markdown) into my LifeOS memory as people, companies, ideas and research notes. Use the Migrate skill, and add it first with lifeos add Migrate if it is not installed.",
          fields: ["knowledge"],
        },
      },
    },
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "corpus-mentions",
    make: {
      step: "connect",
      label: "Connect your published work",
      prompt: "Help me connect my published work to LifeOS so Pulse shows my publishing record. This install ships no service that indexes it, so check what Pulse's corpus answer expects, then help me build or connect an index of my blog, newsletter and videos and turn on corpus in my PULSE.user.toml.",
    },
    routes: ["/api/corpus/mentions"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "work-sessions",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do, then run one small task of mine with the Algorithm, so Pulse's Agents page shows my first work session and its criteria.",
    },
    routes: ["/api/algorithm"],
    details: ["/api/algorithm/stream", "/api/work/links"],
    creates: [],
    shippedStep: false,
  },
  {
    source: "dev",
    make: {
      step: "set up",
      label: "Start your first session",
      prompt: "Give me a short tour of what LifeOS can do, and hand one small step to a subagent, so Pulse's Native tab shows my first session and the agent it spawned.",
    },
    routes: ["/api/dev"],
    details: [],
    creates: [],
    shippedStep: false,
  },
  {
    source: "teams",
    make: {
      step: "set up",
      label: "Start a team run",
      prompt: "/tt Build one small, useful improvement to a project of mine as a team, so Pulse's Team tab shows the lead, the members, their messages and the criteria they close.",
    },
    routes: ["/api/teams", "/api/teams/races"],
    details: ["/api/teams/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "bunker",
    make: {
      step: "set up",
      label: "Set up Bunker",
      prompt: "Help me set up Bunker in LifeOS so Pulse's Bunker page shows my own apps: check whether this install has the Bunker harness, then walk me through registering my apps and starting the Bunker monitor.",
    },
    routes: ["/api/bunker", "/api/bunker/sitehealth", "/api/bunker/security-scan", "/api/bunker/codesweep", "/api/bunker/cost"],
    details: ["/api/bunker/asset"],
    creates: [],
    shippedStep: false,
  },
  {
    source: "telos-risks",
    make: {
      step: "interview",
      label: "Write your risks",
      prompt: "/interview Help me write my life risks into the Risks section of my TELOS: the few ways my life could go off track, each with its likelihood, impact, owner, review date, and what prevents, watches and answers it.",
    },
    routes: ["/api/telos/risks"],
    details: [],
    creates: [],
    shippedStep: true,
  },
  {
    source: "wiki-workers",
    make: {
      step: "set up",
      label: "Deploy your first worker",
      prompt: "Use the Cloudflare skill to help me deploy my first Cloudflare Worker for LifeOS from the Workers folder in my Workflows customizations, so Pulse's Workflows page lists it under Workers.",
    },
    routes: ["/api/wiki/workers"],
    details: ["/api/wiki/workers/*"],
    creates: [],
    shippedStep: true,
  },
  {
    source: "memory-proposals",
    make: {
      step: "interview",
      label: "Begin interview",
      prompt: "/interview: I just installed LifeOS. Interview me about who I am and how I like to work, so my assistant starts remembering me and the memory review begins.",
    },
    routes: ["/api/memory/proposals"],
    details: [],
    creates: [],
    shippedStep: true,
  },
];

/** Routes that serve product or system data, never the reader's own, so they need no sample. Closed: each has its reason. */
export const NOT_USER_DATA: Readonly<Record<string, string>> = {
  "/api/config/modules": "Which Pulse modules this install switches on: an install setting, not the reader's data.",
  "/api/config/timezone": "The zone Pulse draws times in, followed from the location service: a display setting.",
  "/api/onboarding/state": "The first-run banner's flags and the assistant's display name; nothing on it is drawn as data.",
  "/api/pulse/health": "The daemon's own health: system state of the running service.",
  "/api/doctor": "The install's self-check results: system state, never a record of the reader's life or work.",
  "/api/tab-freshness": "How fresh each tab's sources are, computed by the daemon, which never sees a sample.",
  "/api/cosmos": "Sky and earth backdrop figures for the theme: public data, not the reader's.",
  "/api/obfuscate": "Observer mode on or off: a display switch.",
  "/api/nav/top": "The nav bar's order and pins, the reader's own UI arrangement; it is never empty in a way a sample would fill.",
  "/api/personal-pages": "The reader's own pages as nav entries: a page that exists on this install or none, never a sample that would link to a page that is not there.",
  "/api/wiki/skills": "The skills that ship with LifeOS, read from their own SKILL.md files: product documentation.",
  "/api/wiki/skills/*": "One shipped skill's documentation page.",
  "/api/wiki/hooks": "The hooks that ship with LifeOS: product documentation.",
  "/api/wiki/hooks/*": "One shipped hook's documentation page.",
  "/api/wiki/doc/*": "One page of the documentation that ships with LifeOS.",
  "/api/security": "The fixed three-layer security model and the native deny list from the shipped settings.json: install configuration that ships filled, never empty on a fresh install.",
  "/api/work/starts": "The assistant sessions this Mac has open right now, read by the shared Start button: live machine state, not a record. A sample row draws no Start button.",
  "/api/algorithm-tab/file": "One file of the thinking chain for the viewer: the shipped doctrine, hooks and rules, plus the shipped preferences template. Always on disk.",
  "/api/workflows": "The inventory of what the install runs: shipped workflow definitions, Pulse jobs, services and skills fill it on a fresh install.",
  "/api/workflows/graphs": "The typed workflow definitions on the canvas and schedule; the release ships its own definitions, so a fresh install draws them.",
  "/api/workflows/live": "Which inventory records launchd runs now and which can run: live system state.",
  "/api/workflows/pause-state": "Whether the workflow engine is globally paused: system state.",
  "/api/workflows/definition": "One definition's text for the editor, opened from a definition the canvas already lists; shipped definitions fill it on a fresh install.",
  "/api/workflows/waiting": "Runs waiting on the reader's answer. Nothing waiting is the normal state of every install, so the page draws it as quiet and never samples it.",
  "/api/workflows/app-icon/*": "One app's icon image, linked from a workflow row the inventory already lists.",
};

/** Writes and actions: no body to sample. Closed: each has its reason. */
export const ACTIONS: Readonly<Record<string, string>> = {
  "/api/algorithm-tab/summary/regenerate": "POST: rebuilds the Algorithm summary.",
  "/api/atlas/insights/regenerate": "POST: rebuilds the Atlas insights.",
  "/api/ask": "POST: a question to Ask, which reads the daemon's own answers over loopback and so never sees a sample.",
  "/api/conduit/insight/build": "POST: builds a Conduit insight.",
  "/api/content/*": "DELETE: removes one content item.",
  "/api/content/*/run": "POST: runs one content item.",
  "/api/content/*/type": "POST: sets one content item's type.",
  "/api/corpus/search": "POST: a search the reader types over their published record; on a sampled Corpus the page never sends it and says the search waits until their own work is connected.",
  "/api/homesecurity/label": "POST: labels a camera event.",
  "/api/house/action": "POST: switches a device in the house.",
  "/api/memory/proposals/*/*": "POST: accepts or rejects a memory proposal.",
  "/api/nav/hide": "POST: hides a page from the nav bar.",
  "/api/nav/order": "POST: reorders the nav bar.",
  "/api/nav/pin": "POST: pins a page to the nav bar.",
  "/api/nav/visit": "POST: counts a page visit for the nav bar.",
  "/api/prioritize/dismiss": "POST: dismisses a recommendation.",
  "/api/prioritize/run": "POST: asks Prioritize to run now.",
  "/api/review/complaints/verdict": "POST: records a verdict on a complaint.",
  "/api/review/decide": "POST: answers a Review decision.",
  "/api/review/label": "POST: labels a Review item.",
  "/api/teams/*/decide": "POST: answers a Team run's decision.",
  "/api/today/checkin": "POST: logs a mood or habit check-in, which is how the reader's own Mind card fills.",
  "/api/live": "GET: a Server-Sent Events stream naming which sources changed, so open pages refetch them (Pulse ISA F72).",
  "/api/today/todo": "POST: closes one follow-up from the To do card, as done or deleted.",
  "/api/upgrades/*/*": "POST: accepts or rejects an upgrade.",
  "/api/wiki/search": "GET on request: a search the reader types over the shipped documentation and their own notes. It answers real hits from the shipped docs on every install, and a query-shaped answer has no fixed body to sample.",
  "/api/work/create": "POST: creates a card on the work board.",
  "/api/work/move": "POST: moves a card on the work board.",
  "/api/work/refresh": "POST: refreshes the work board from its repo.",
  "/api/work/start": "POST: opens an assistant session on an item.",
  "/api/work/starts/focus": "POST: focuses an open session's tab.",
  "/api/workflows/answer": "POST: answers a workflow waiting on the reader.",
  "/api/workflows/link": "POST: links two workflows.",
  "/api/workflows/new": "POST: creates a workflow.",
  "/api/workflows/pause": "POST: pauses workflows.",
  "/api/workflows/remove": "POST: removes a workflow.",
  "/api/workflows/resume": "POST: resumes workflows.",
  "/api/workflows/run": "POST: runs a workflow now.",
  "/api/workflows/runs-on": "POST: moves a workflow to another machine.",
  "/api/workflows/schedule": "POST: changes a workflow's schedule.",
  "/api/workflows/step": "POST: edits one step of a workflow definition.",
};

/**
 * Routes the daemon answers that no dashboard page reads: the menubar app, the statusline, Siri, the assistant's own tools
 * and module health probes call them, or they are writes from those callers. The overlay lives in the dashboard's
 * `apiFetch`, so none of these can ever carry a sample. Closed: each has its reason, and the ISC-1328 daemon scan
 * (tests/samples.test.ts) fails on a daemon route that is in no table, and on an entry here the daemon no longer answers
 * or the dashboard has started to read.
 */
export const DAEMON_ONLY: Readonly<Record<string, string>> = {
  "/api/workflows/stop": "POST: stops a running workflow; the workflow CLI calls it, and no dashboard page has since /assay was retired (Pulse ISA ISC-1483).",
  "/api/*/status": "The example module's template health route, copied by anyone writing a module; never drawn by a page.",
  "/api/agents": "Subagent events from the JSONL logs, for callers outside the dashboard; the Agents page reads /api/events/recent.",
  "/api/ask/thread/*": "One Ask conversation thread by its id, for callers outside the dashboard.",
  "/api/bunker/refresh": "POST: re-reads the Bunker snapshot file now.",
  "/api/bunker/status": "The Bunker module's own health probe: system state.",
  "/api/conduit/status": "The Conduit module's own health probe: system state.",
  "/api/content/status": "The Content module's own health probe: system state.",
  "/api/corpus/status": "The Corpus module's own health probe: system state.",
  "/api/debug/profile": "The daemon's own timing profile, for debugging Pulse itself.",
  "/api/freshness": "Every TELOS section's freshness, for callers outside the dashboard such as the statusline.",
  "/api/freshness/invalidate": "POST: drops the TELOS freshness cache.",
  "/api/freshness/summary": "A short TELOS freshness summary for the statusline.",
  "/api/house/cameras": "Camera preview frames for callers outside the dashboard; the camera pages read /api/homesecurity.",
  "/api/hypotheses": "The open hypotheses list, for callers outside the dashboard; no page names it.",
  "/api/hypotheses/*": "One hypothesis's detail, for callers outside the dashboard.",
  "/api/hypotheses/*/graduate": "POST: graduates a hypothesis.",
  "/api/hypotheses/*/reject": "POST: rejects a hypothesis.",
  "/api/ideal-state/gap": "The latest ideal-state reconcile report, for callers outside the dashboard.",
  "/api/ideal-state/recommendations": "Open ideal-state recommendations, for callers outside the dashboard.",
  "/api/local-intelligence/refresh": "POST: starts a local-intelligence refresh.",
  "/api/local-intelligence/status": "The local-intelligence refresh's run state, for the caller that started it.",
  "/api/memory/health": "The last memory-health row, for callers outside the dashboard; the Memory page reads /api/memory.",
  "/api/memory/proposals/*/accept": "POST: accepts a memory proposal.",
  "/api/memory/proposals/*/applied-elsewhere": "POST: closes a memory proposal applied by hand.",
  "/api/memory/proposals/*/edit": "POST: edits a memory proposal's text.",
  "/api/memory/proposals/*/reject": "POST: rejects a memory proposal.",
  "/api/memory/runs": "The memory reviewer's recent runs, for callers outside the dashboard.",
  "/api/memory/state": "The memory reviewer's state file, for callers outside the dashboard.",
  "/api/menubar": "The menubar app's counts and feed: a separate surface that by ruling shows no samples.",
  "/api/novelty": "The Novelty skill's state, for callers outside the dashboard.",
  "/api/observability/life-card": "A legacy alias that answers what /api/life/home answers, kept for old callers.",
  "/api/prioritize/undismiss": "POST: brings back a dismissed recommendation.",
  "/api/projects/apps/*/icon": "One app's icon image, linked from the rows of /api/projects/apps rather than named by a page.",
  "/api/router/health": "The Router module's own health probe: system state.",
  "/api/security/patterns": "POST: retired; answers 410 Gone.",
  "/api/security/rules": "POST: retired; answers 410 Gone.",
  "/api/share/*": "DELETE: removes one share link.",
  "/api/share/refresh": "POST: drops the Share cache.",
  "/api/share/status": "The Share CLI's live upload state, for the caller that started an upload.",
  "/api/share/upload": "POST: uploads a file to Share.",
  "/api/siri/turn": "POST: one Siri voice turn; Siri is a separate surface that shows no samples.",
  "/api/socrates/banner": "Socrates's one-line alert for the statusline and banners outside the dashboard.",
  "/api/synapse/ack": "POST: marks a security alert reviewed.",
  "/api/syslog/status": "The syslog ingest's own health: system state.",
  "/api/syslog/tail": "The last raw syslog lines, for debugging the ingest.",
  "/api/telos/freshness": "TELOS section freshness, for callers outside the dashboard.",
  "/api/telos/freshness/stale": "The stale TELOS sections, for callers outside the dashboard.",
  "/api/telos/freshness/summary": "A short TELOS freshness summary for the statusline and the assistant's panel.",
  "/api/telos/health": "The TELOS module's own health probe: system state.",
  "/api/upgrades": "The upgrades queue, for callers outside the dashboard; no page names it.",
  "/api/upgrades/*": "One upgrade's full record, for callers outside the dashboard.",
  "/api/upgrades/*/accept": "POST: accepts an upgrade.",
  "/api/upgrades/*/reject": "POST: rejects an upgrade.",
  "/api/usage": "The Usage module's root answer, for callers outside the dashboard; the pages read its sub-routes.",
  "/api/velocity": "An alias of /api/velocity/meta for callers outside the dashboard.",
  "/api/vigil/banner": "Vigil's one-line alert for the statusline and banners outside the dashboard.",
  "/api/voicellm/live/calls": "POST, loopback only: places a phone call for the voice line.",
  "/api/wiki/backlinks/*": "One note's backlinks, for callers outside the dashboard.",
  "/api/wiki/reindex": "Rebuilds the wiki index on request.",
  "/api/work/columns": "The work board grouped by column, for callers outside the dashboard; the Work page reads /api/work/board.",
  "/api/work/status": "The Work module's own health probe: system state.",
  "/api/workflows/summary": "The workflow inventory's summary, for callers outside the dashboard.",
};

/**
 * User-data routes no wave has given a sample yet. Empty: every user-data route the dashboard reads has its source, and
 * the ISC-1328 release gate keeps it so. A route added here fails that gate until a source samples it.
 */
export const PENDING: readonly string[] = [];
