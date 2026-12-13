// Single source of truth for Pulse's page manifest (Pulse ISA F47).
// The nav (AppHeader → components/nav/GroupNav) draws these groups; the command
// palette derives its page commands from the same entries. Adding a page here
// updates both surfaces.
//
// Pages sit in groups named for what a person uses them for, never for an internal
// system. Every group and page carries an icon, and every page a plain line
// (description) saying what it does, so an internal name such as Achilles or
// Vigil never stands alone.
import {
  Activity,
  Antenna,
  BarChart3,
  BookHeart,
  BookMarked,
  BookOpen,
  Library,
  Bot,
  Boxes,
  Brain,
  BrainCircuit,
  Briefcase,
  Building2,
  CalendarClock,
  Clapperboard,
  ClipboardCheck,
  Compass,
  Container,
  Cpu,
  Crosshair,
  Fingerprint,
  FlaskConical,
  FolderKanban,
  Gauge,
  HeartPulse,
  History,
  Rewind,
  Home,
  Inbox,
  LayoutGrid,
  Leaf,
  Lightbulb,
  Link2,
  ListOrdered,
  Map as MapIcon,
  MapPin,
  Megaphone,
  MessageCircleQuestionMark,
  MessageSquare,
  MessageSquareWarning,
  Mountain,
  Orbit,
  Palette,
  Rocket,
  Route,
  ScrollText,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Ship,
  Split,
  Sun,
  Target,
  TrendingUp,
  TriangleAlert,
  Wallet,
  Webhook,
  Workflow,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { SERIES } from "@/lib/halo-series";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  /** A few plain words saying what the page is for, shown under its name wherever it is listed. */
  description: string;
  /** Palette-only match aliases; the nav bar ignores this field. */
  keywords?: string[];
  /**
   * PULSE.toml [modules] key backing this page. When that module is switched
   * off its tab disappears from the nav and the palette instead of opening a
   * page with no data behind it. Entries with no key are always shown — either
   * they are infrastructure, or Pulse cannot serve the dashboard without them.
   * ported from public PR #1749, @elhoim
   */
  module?: string;
}

export type NavGroupId = "life" | "work" | "knowledge" | "security" | "system" | "ai";

export interface NavGroup {
  id: NavGroupId;
  /** The group's name as a person would say it. */
  label: string;
  icon: LucideIcon;
  /** One plain line for what the group holds. */
  blurb: string;
  /** The group's own series colour (a theme variable), so the six groups tell apart at a glance. Lit stays hand. */
  accent: string;
  items: NavItem[];
}

// Agents is pinned in the header's right cluster on every page and is also listed
// in the AI group, so it is found both where it always sits and where it belongs.
// Its icon is an orbit: agents circling a core.
const agents: NavItem = { href: "/agents", label: "AGENTS", icon: Orbit, description: "Who is working now, and on what", keywords: ["system", "vitals", "runs", "meta", "subagents", "team", "who's working", "who is working", "working now", "working right now"] };

export const navGroups: NavGroup[] = [
  {
    id: "life",
    label: "Life",
    icon: Leaf,
    blurb: "Your day, body, money and home",
    accent: SERIES[2],
    items: [
      // /life and /books shipped as pages with no route into them from anywhere —
      // not in the nav, not in the palette, reachable only by typing the URL.
      // public issue #1708, @schmetti-dev
      { href: "/today", label: "TODAY", icon: Sun, description: "Agenda, blockers and the next move", keywords: ["today", "home", "agenda", "calendar", "blockers", "next move", "recommendation", "mood", "sleep", "readiness", "morning"], module: "today" },
      { href: "/life", label: "LIFE", icon: Compass, description: "How each part of life is going", keywords: ["overview", "today", "snapshot", "dashboard", "rings", "domains", "affirmation"] },
      { href: "/telos", label: "TELOS", icon: Target, description: "Mission, goals and problems", keywords: ["goals", "mission", "problems", "purpose", "strategies"], module: "telos" },
      { href: "/state", label: "STATE", icon: Workflow, description: "What moves you toward ideal state", keywords: ["state", "current state", "ideal state", "loop", "lanes", "gaps", "moves", "what's running", "state system", "chief of staff"] },
      { href: "/health", label: "HEALTH", icon: HeartPulse, description: "Sleep, labs, trends, supplements", keywords: ["sleep", "fitness", "labs", "blood test", "bloodwork", "supplements", "oura", "hrv", "body"], module: "health" },
      { href: "/finances", label: "FINANCES", icon: Wallet, description: "Revenue this month, spending, bills", keywords: ["money", "burn", "expenses", "revenue", "revenue this month", "this month", "monthly revenue", "income", "income this month", "earnings", "mrr", "spending", "subscriptions", "subscribers", "subscription business", "paying subscribers", "churn", "bills"], module: "finances" },
      { href: "/house", label: "HOUSE", icon: Home, description: "Cameras, heat, bed, vacuums, lights", keywords: ["home", "lights", "vacuum", "thermostat", "devices", "smart home", "cameras", "home security", "cctv", "recorder", "detections", "doorbell", "bed"], module: "house" },
      { href: "/gear", label: "GEAR", icon: Boxes, description: "Everything you own", keywords: ["assets", "inventory", "own", "stuff", "hardware"], module: "gear" },
      { href: "/local", label: "LOCAL", icon: MapPin, description: "Your city: permits, crime, news", keywords: ["civic", "crime", "city", "permits", "council", "local news"], module: "local" },
    ],
  },
  {
    id: "work",
    label: "Work",
    icon: Briefcase,
    blurb: "Projects, output and the business",
    accent: SERIES[3],
    items: [
      { href: "/work", label: "WORK", icon: FolderKanban, description: "Projects, tasks and sessions", keywords: ["kanban", "sessions", "tasks", "projects", "repos", "sites"], module: "work" },
      { href: "/apps", label: "APPS", icon: LayoutGrid, description: "Every app we built, and its page", keywords: ["apps", "app store", "my apps", "testflight", "install", "iphone", "mac", "mac apps", "iphone apps", "apple tv", "icons"], module: "projects" },
      // Bunker sits with Apps: its harnesses check the apps (moved from AI on 2026-12-09 so AI fits a 390 x 844 phone with Assay in it, ISC-858).
      { href: "/bunker", label: "Bunker", icon: Container, description: "App harnesses and their checks", keywords: ["apps", "chassis", "harness", "probes"], module: "bunker" },
      { href: "/prioritize", label: "Prioritize", icon: ListOrdered, description: "What to work on next, ranked", keywords: ["prioritize", "recommendations", "what should I work on", "next", "focus"], module: "prioritize" },
      { href: "/content", label: "CONTENT", icon: Clapperboard, description: "Videos and posts in production", keywords: ["videos", "pipeline", "conveyor", "youtube", "edit"], module: "content" },
      { href: "/business", label: "BUSINESS", icon: Building2, description: "Company: sponsors, deals, reports", keywords: ["company", "newsletter", "sponsors", "sponsorship", "monthly report", "company report", "company profile", "accounts", "customers", "deals", "industry mix"], module: "business" },
      { href: "/growth", label: "GROWTH", icon: TrendingUp, description: "Subscribers, audience and reach", keywords: ["metrics", "subscribers", "audience", "followers"], module: "growth" },
      { href: "/campaigns", label: "Campaigns", icon: Megaphone, description: "Which goals are on pace or behind", keywords: ["campaigns", "goals", "goals behind", "behind on goals", "who's behind", "behind", "pace"], module: "campaigns" },
      { href: "/velocity", label: "VELOCITY", icon: Rocket, description: "How much you ship: deeds, commits", keywords: ["shipping", "commits", "velocity", "throughput", "git", "repos", "pace", "deeds"], module: "velocity" },
      { href: "/share", label: "SHARE", icon: Link2, description: "Your share links and uploaded files", keywords: ["files", "links", "uploads", "share link", "screenshots", "recordings"], module: "share" },
    ],
  },
  {
    id: "knowledge",
    label: "Knowledge",
    icon: Lightbulb,
    blurb: "Notes, reading and writing",
    accent: SERIES[4],
    items: [
      { href: "/memory", label: "CORTEX", icon: Brain, description: "Memory and the knowledge archive", keywords: ["memory", "knowledge", "wiki", "notes", "archive", "graph"], module: "memory" },
      // Pulse ISA F59: inside Cortex, but its own row too, so a phone (where the Cortex graph hides the sidebar) reaches it.
      { href: "/memory/health", label: "Memory health", icon: BrainCircuit, description: "Is memory updating and learning", keywords: ["memory health", "relationship memory", "is memory learning", "remembering", "vitals", "cortex health"], module: "memory" },
      { href: "/synapse", label: "SYNAPSE", icon: Inbox, description: "New ideas and captures, routed", keywords: ["ideas", "capture", "router", "bookmarks", "inbox"], module: "synapse" },
      { href: "/corpus", label: "CORPUS", icon: BookMarked, description: "Everything you've published", keywords: ["published", "writing", "posts", "tweets", "newsletter", "search my content", "opinions", "archive"], module: "corpus" },
      { href: "/books", label: "BOOKS", icon: BookHeart, description: "Your favorite books", keywords: ["reading", "library", "favorites", "authors"], module: "books" }, // public issue #1708, @schmetti-dev
      { href: "/socrates", label: "Socrates", icon: MessageCircleQuestionMark, description: "Standing questions, what's unknown", keywords: ["questions", "standing questions", "question ledger", "current state", "unknowns", "unanswerable", "blind spots", "surprise", "stm", "delta"], module: "socrates" },
      { href: "/vera", label: "Vera", icon: Fingerprint, description: "People profiles: trust, credibility", keywords: ["people", "profiles", "trust", "credibility", "claims", "sources", "person ledger", "spider", "standing", "reputation"], module: "vera" },
      { href: "/docs", label: "Docs", icon: BookOpen, description: "How LifeOS works, documented", keywords: ["documentation", "wiki", "how it works"], module: "docs" },
      { href: "/system", label: "Archive", icon: Library, description: "System docs and the archive", keywords: ["archive", "system", "system docs", "knowledge archive", "recent changes", "wiki home"], module: "docs" },
      { href: "/styleguide", label: "Style", icon: Palette, description: "The Pulse style guide", keywords: ["styleguide", "design", "theme", "glass", "tokens", "material"] },
    ],
  },
  {
    id: "security",
    label: "Security",
    icon: Shield,
    blurb: "What's exposed and being tested",
    accent: SERIES[6],
    items: [
      { href: "/security", label: "Security", icon: ShieldCheck, description: "Deny rules and the attack surface", keywords: ["security", "monitoring", "deny list", "attack surface", "security model", "guards"] },
      { href: "/achilles", label: "Achilles", icon: ShieldAlert, description: "Open vulnerabilities and their fixes", keywords: ["vulnerabilities", "findings", "remediation", "registry", "weakness", "cve", "security work", "vuln management", "security problems"], module: "achilles" },
      { href: "/risk", label: "Risk", icon: TriangleAlert, description: "Risk register: life and estate", keywords: ["risk register", "risks", "cassandra", "coverage", "prevent", "detect", "respond", "exposure", "threat model", "life risks"], module: "cassandra" },
      { href: "/atlas", label: "ATLAS", icon: MapIcon, description: "Map of domains, workers and models", keywords: ["graph", "assets", "estate", "infrastructure", "blast radius", "domains", "workers", "current state", "models"], module: "atlas" },
    ],
  },
  {
    id: "system",
    label: "System",
    icon: Cpu,
    blurb: "Machines, jobs and alerts",
    accent: SERIES[5],
    items: [
      { href: "/watcher", label: "Watcher", icon: Activity, description: "Is everything healthy right now", keywords: ["alerts", "alert", "alarms", "fires", "on fire", "what's broken", "broken", "problems now", "warnings", "health", "system health", "overseer", "watchdog", "hung", "stuck", "clogged", "cpu", "load", "processes", "stray", "orphans", "long-running", "idle", "launchd", "jobs", "running", "running work", "scan", "services", "disk"], module: "vigil" },
      { href: "/vigil", label: "Vigil", icon: History, description: "The event log, and what got texted", keywords: ["event log", "events", "log", "monitor", "heartbeat", "emitters", "routing", "texted", "digest"], module: "vigil" },
      { href: "/workflows", label: "Workflows", icon: CalendarClock, description: "Scheduled jobs and what ran", keywords: ["workflows", "jobs", "scheduled", "cron", "launchd", "pipelines", "sops", "automation", "graph of algorithms", "on demand", "inventory", "cloud", "local", "workers", "cloudflare", "overnight", "what ran"], module: "workflows" },
      { href: "/fleet", label: "FLEET", icon: Ship, description: "Your machines and the VMs they run", keywords: ["fleet", "machines", "skiff", "skiffs", "vms", "lima", "hardware", "gpu", "cluster"], module: "fleet" },
      { href: "/performance", label: "Performance", icon: BarChart3, description: "Latency and response times", keywords: ["performance", "latency", "speed", "slow"], module: "performance" },
      // Router: which models did the work on each turn, on one clock with the routing changes (Pulse ISA F55). In System, not AI: an open AI group already fills a 390 x 844 phone (ISC-858).
      { href: "/router", label: "Router", icon: Split, description: "Which models did the work, by turn", keywords: ["router", "routing", "models", "model mix", "second lab", "delegation", "which model", "model share", "routing card", "fable share"], module: "router" },
      { href: "/conduit", label: "Conduit", icon: Antenna, description: "Sensor and data feeds about you", keywords: ["sensors", "feeds", "signals"], module: "conduit" },
      { href: "/relay", label: "Relay", icon: MessageSquare, description: "The iMessage bridge (macOS only)", keywords: ["texting", "imessage", "bridge", "guard", "countersign", "lock"], module: "relay" },
      // Replay: can the record be trusted, and what was going on at any moment (Pulse ISA F60).
      { href: "/replay", label: "Replay", icon: Rewind, description: "Record health and what happened when", keywords: ["replay", "the record", "what happened", "what was going on", "record health", "drill", "shipping", "sealed", "timeline", "moment"], module: "replay" },
      { href: "/ledger", label: "Ledger", icon: ScrollText, description: "What changed and shipped, by version", keywords: ["versions", "updates", "deploys", "drift", "integrity", "registry", "changelog"], module: "ledger" },
    ],
  },
  {
    id: "ai",
    label: "AI",
    icon: Bot,
    blurb: "The assistant and how it improves",
    accent: SERIES[1],
    items: [
      agents,
      // Usage is the assistant's own spend (tokens, cost, account headroom), so it sits with the assistant, not the machines.
      { href: "/usage", label: "Usage", icon: Gauge, description: "Tokens, cost and account headroom", keywords: ["tokens", "cost", "accounts", "limits", "spend", "ai tokens", "ai spend", "ai cost", "headroom", "claude usage", "subscription limits", "used", "tokens used", "how many tokens"], module: "usage" },
      // Upgrades folded into Review on 2026-10-10: Review's page holds the pending queue and the applied list,
      // and Ledger stays as the registry of what shipped.
      { href: "/review", label: "Review", icon: ClipboardCheck, description: "Proposed fixes awaiting your call", keywords: ["review", "self-review", "decisions", "scorecard", "what to improve", "weekly review", "upgrades", "queue", "hypotheses", "recommendations", "improvements", "directives", "proposals", "coach", "corrections", "coachloop", "assistant behavior", "self-improvement"], module: "review" },
      // Errata beside Review (Pulse ISA F64): every complaint, correction and requested change, and where it stands. Its
      // data is Review's (`/api/review/complaints`), so it shares Review's module switch.
      { href: "/errata", label: "Errata", icon: MessageSquareWarning, description: "Where every complaint stands", keywords: ["errata", "complaints", "complaint", "anger", "angry", "frustration", "fixes", "fixed", "not fixed", "corrections", "what happened to my complaint", "continuous improvement"], module: "review" },
      { href: "/hillclimb", label: "Hill Climb", icon: Mountain, description: "Experiments that improve the system", keywords: ["hill climb", "hillclimb", "hc", "climbs", "experiments", "hills", "ideas", "proposals", "improve by experiment", "dream", "sleep mode", "baseline"], module: "hillclimb" },
      { href: "/algorithm", label: "Algorithm", icon: Route, description: "The thinking rules and their files", keywords: ["thinking", "doctrine", "rules", "loop"], module: "algorithm" },
      { href: "/gauntlet", label: "Gauntlet", icon: FlaskConical, description: "Benchmark questions that test models", keywords: ["questions", "models", "answers", "science", "benchmark"], module: "gauntlet" },
      { href: "/skills", label: "Skills", icon: Zap, description: "Every skill the assistant can use", keywords: ["skills", "capabilities"] },
      { href: "/hooks", label: "Hooks", icon: Webhook, description: "What fires at each assistant step", keywords: ["hooks", "events", "triggers"] },
    ],
  },
];

/**
 * The most-used bar's fill (Pulse ISA F50, ISC-927): until enough visits rank eight pages, the bar fills from these,
 * in this order, so it is never empty on a fresh install or a new device.
 */
export const defaultTopHrefs: readonly string[] = ["/today", "/telos", "/work", "/finances", "/house", "/health", "/security", "/memory"];

/** The page pinned in the header's right cluster on every page. */
export const pinnedNav: NavItem = agents;

/** Every page in the nav, in group order. */
export const navItems: NavItem[] = navGroups.flatMap((g) => g.items);

const homeEntry: NavItem = { href: "/", label: "Home", icon: Home, description: "Pulse's front door, today's view", keywords: ["dashboard", "pulse", "today"] };

/** Every page the palette can jump to, in display order. */
export const paletteEntries: NavItem[] = [homeEntry, ...navItems];

/** "FINANCES" → "Finances", "Gauntlet" stays: Halo nav labels are title case, except names written in capitals. */
/** Names written in capitals everywhere: TELOS is the goals system's own name. */
const CAPITAL_NAMES: ReadonlySet<string> = new Set(["TELOS"]);
export const navLabel = (label: string): string =>
  CAPITAL_NAMES.has(label) ? label : label === label.toUpperCase() && label.length > 2 ? label.charAt(0) + label.slice(1).toLowerCase() : label;

/** Whether a nav href is the page at this path. Whole path segments only, so /workflows never lights Work. */
export function isActiveHref(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  // Today is the root page, so its tab is lit on "/" as well.
  if (href === "/today") return pathname === "/" || pathname === "/today" || pathname.startsWith("/today/");
  return pathname === href || pathname.startsWith(href + "/");
}

/**
 * Old addresses that hand over to a nav page and keep answering without a row of their own: a name only, never a module.
 * /home-security redirects into House (Pulse ISA ISC-699), so it is gated by House's module once it lands there and by no
 * module of its own; gating it by homesecurity drew "Switched off" before the redirect could run (public issue #3304).
 */
const aliasRoutes: ReadonlyArray<{ href: string; label: string }> = [
  { href: "/home-security", label: "Home security" },
];

/** The name of the old address at this path, for "You followed a link to …"; undefined for any other path. */
export function aliasLabel(pathname: string): string | undefined {
  return aliasRoutes.find((r) => isActiveHref(pathname, r.href))?.label;
}

/**
 * The module behind the page at this path: the nav manifest's own `module` field. An alias route has none.
 * Undefined for a page no module backs. The shell uses it to say a page is not part of this install.
 */
export function moduleForPath(pathname: string): { module: string; label: string } | undefined {
  const rows = navItems.filter((i): i is NavItem & { module: string } => !!i.module);
  const hit = rows.filter((i) => isActiveHref(pathname, i.href)).sort((a, b) => b.href.length - a.href.length)[0];
  return hit ? { module: hit.module, label: navLabel(hit.label) } : undefined;
}

/** The nav page this path is, the longest matching href; undefined off the map. */
export function currentNavItem(pathname: string, items: NavItem[] = navItems): NavItem | undefined {
  return items.filter((i) => isActiveHref(pathname, i.href)).sort((a, b) => b.href.length - a.href.length)[0];
}
